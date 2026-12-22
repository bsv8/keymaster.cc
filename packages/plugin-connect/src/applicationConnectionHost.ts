import type {
  ApplicationAuthorizationSettings, EffectiveApplicationAuthorizationSettings, GlobalPaymentBudgetSettings, SettingsService,
  LaunchAppViewInput, ApplicationOpenMode, ApplicationView, AppBootstrapPayload, ApplicationConnection, ApplicationConnections, ApplicationConnectionsSnapshot,
  ApplicationConnectionEvent, ConnectedApplication, ProtocolCommandRecord, ProtocolMethod, ConnectStorageRepository, ApplicationAiTools, ConnectedAiTool, BsvNetwork,
} from "@keymaster/contracts";
import { bindWalletIdentity, getConnectDefaults, traceDev } from "@keymaster/contracts";
import { KeymasterAiToolReceiver } from "keymaster-connect/server";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createConnectService, paymentPreviewHistorySummary, reconcileLinkedPaymentActivity, type ConnectServiceDeps, type ConnectServiceImpl } from "./connectService.js";
import { applicationKey, authorizationSettingsKey, defaultAuthorizationSettings, parseAuthorizationSats, permissionKeyFor, resolveEffectiveLimits } from "./applicationPermissions.js";
import { assertAppPublicKeyHex } from "@keymaster/contracts";

type HostedConnection = ApplicationConnection & { launchUrl?: string; expectedAppPublicKeyHex?: string; origin?:string; source: Window; service: ConnectServiceImpl; tools: KeymasterAiToolReceiver; off: () => void; identifyingKey?: string };

/** 长期应用许可与运行连接分离；断开后必须重新登录或从钱包重新打开。 */
export class ApplicationConnectionHost implements ApplicationConnections {
  private deleting = new Set<string>();
  private applications = new Map<string, ConnectedApplication>();
  private connections = new Map<string, HostedConnection>();
  private views = new Map<Window, ApplicationView>();
  private incomingSources = new Set<Window>();
  private registeredSources = new Set<Window>();
  private openMode: ApplicationOpenMode | null = null;
  private listeners = new Set<() => void>();
  private history = new Map<string, ProtocolCommandRecord>();
  private events: ApplicationConnectionEvent[] = [];
  private available = false;
  private error: string | undefined;
  private disposed = false;
  private timer: ReturnType<typeof setInterval>;
  private offWallet: () => void;
  private generation: string;
  private loading?: { generation: string; promise: Promise<void> };
  private loadedGeneration: string | undefined;
  // 激活信号基线：本运行首次被观察时的 activationSignal。激活完成信号
  // （Coordinator 发布后递增）越过基线才视为正式激活——在此之前（装配期）
  // 只读初始化，恢复写入一律推迟到激活后（SQLite 装配窗口只读门禁）。
  private activationBaseline = 0;
  private completedRecoveryGeneration: string | undefined;
  // 本轮固定遗留集合：只读初始化期捕获的开放会话 ID（绑定当前运行）。
  // 恢复（含重试）只处理该集合，绝不重扫全部开放会话——重试间隔内新建
  // 的本轮连接不在集合内，不会被误标中断。换代即废弃（随 generation 键）。
  private pendingRecoveryGeneration: string | undefined;
  private pendingRecoveryIds: string[] | undefined;
  private recoveryPromise?: { generation: string; promise: Promise<void> };

  private activityRevisions = new Map<string, number>();
  private lastActivityChange?: { applicationKey: string; sessionId: string; operationId?: string; revision: number };
  private offSettings?: () => void;
  constructor(private deps: ConnectServiceDeps, private repo: ConnectStorageRepository, private settings?: SettingsService) {
    if (this.settings) {
      this.offSettings = this.settings.subscribeMany(["connect.singleLimitSats", "connect.cumulativeLimitSats", "connect.autoApproveDataPublication"], () => this.emit());
    }
    this.generation = this.sessionIdentityKey();
    this.activationBaseline = deps.walletState.snapshot().activationSignal ?? 0;
    this.offWallet = deps.walletState.subscribe(() => {
      const generation = this.sessionIdentityKey();
      if (generation !== this.generation) {
        this.generation = generation;
        this.activationBaseline = deps.walletState.snapshot().activationSignal ?? 0;
        this.loadedGeneration = undefined;
        // 换代立即废弃旧集合及其在途捕获结果（异步返回时按代次复核丢弃）。
        this.pendingRecoveryGeneration = undefined;
        this.pendingRecoveryIds = undefined;
        this.openMode = null;
        this.available = false;
        this.error = undefined;
        for (const connection of this.connections.values()) this.endConnection(connection);
        // The storage scope survives lock/unlock. Load its owner-bound data
        // only after the new session is unlocked; old completions stay fenced.
      } else {
        for (const connection of this.connections.values()) if (!connection.closedAt) connection.service.syncWalletState();
      }
      void this.activate(generation);
      this.emit();
    });
    this.timer = setInterval(() => {
      for (const [source, view] of this.views) if (view.closed) this.closeView(source);
      for (const connection of this.connections.values()) if (connection.source.closed) this.endConnection(connection);
    }, 1000);
  }
  /**
   * 激活序列：只读初始化 → 激活后恢复写入 → 附着新连接。
   * 装配期（激活信号未越过基线）只做只读初始化；恢复严格绑定当前运行，
   * 身份变化即中止（已发出的写入再由 SQLite 运行绑定在 Leader 侧拒绝）。
   * 同一运行的重复通知不重复执行恢复（完成标记 + 在途去重）。
   */
  private async activate(generation: string): Promise<void> {
    if (this.disposed || generation !== this.sessionIdentityKey()) return;
    if (this.loadedGeneration !== generation) await this.initialize();
    if (generation !== this.sessionIdentityKey()) return;
    await this.runRecovery(generation);
    // 通知若在恢复循环进行中到达会被去重到同一 Promise；循环耗尽退出后
    // 补一次新尝试（仍受完成标记与捕获固定集合约束），避免该通知被吞。
    if (generation === this.sessionIdentityKey() && this.completedRecoveryGeneration !== generation) {
      await this.runRecovery(generation);
    }
    if (generation !== this.sessionIdentityKey()) return;
    this.tryAttachIncoming();
    this.emit();
  }

  /**
   * 捕获固定遗留集合（只读）。成功后冻结到本运行结束/完成，绝不重扫；
   * 失败保持未捕获（undefined）——恢复与建连门禁都以此为准，绝不把
   * 未捕获当作“扫描全部开放会话”的指令。异步返回时复核运行身份：
   * 期间换代则丢弃结果，不写入新运行的集合。
   */
  private async captureLegacySet(generation: string): Promise<string[] | undefined> {
    if (this.pendingRecoveryGeneration === generation && this.pendingRecoveryIds !== undefined) {
      return this.pendingRecoveryIds;
    }
    if (this.pendingRecoveryGeneration !== generation) {
      this.pendingRecoveryGeneration = generation;
      this.pendingRecoveryIds = undefined;
    }
    try {
      const ids = await this.repo.listOpenActivitySessionIds?.();
      if (generation !== this.sessionIdentityKey() || this.pendingRecoveryGeneration !== generation) {
        return undefined;
      }
      this.pendingRecoveryIds = ids ?? [];
      return this.pendingRecoveryIds;
    } catch (error) {
      traceDev("connect.activity", "legacy.capture.failed", () => ({ error }));
      return undefined;
    }
  }

  /**
   * 建连唯一门禁（所有入口共享）：正式激活（信号越过基线）且遗留集合已
   * 捕获（或本轮恢复已完成）才允许新建连接；未捕获/未激活一律拒绝，
   * opener 仅暂存等待。集合一旦捕获即固定，门禁打开后新建的连接不会
   * 被后续恢复重扫命中。
   */
  private canCreateConnections(generation = this.sessionIdentityKey()): boolean {
    if (this.disposed || this.deps.runtimeSignal?.aborted) return false;
    if (generation !== this.sessionIdentityKey()) return false;
    const snapshot = this.deps.walletState.snapshot();
    if (snapshot.status !== "unlocked") return false;
    if ((snapshot.activationSignal ?? 0) <= this.activationBaseline) return false;
    return this.completedRecoveryGeneration === generation
      || (this.pendingRecoveryGeneration === generation && this.pendingRecoveryIds !== undefined);
  }

  private async runRecovery(generation: string): Promise<void> {
    if (this.completedRecoveryGeneration === generation) return;
    if (this.recoveryPromise?.generation === generation) return this.recoveryPromise.promise;
    if (this.disposed || generation !== this.sessionIdentityKey()) return;
    const snapshot = this.deps.walletState.snapshot();
    if (snapshot.status !== "unlocked") return;
    if ((snapshot.activationSignal ?? 0) <= this.activationBaseline) return;
    let identity: ReturnType<typeof bindWalletIdentity>;
    try {
      identity = bindWalletIdentity(this.deps.walletState);
    } catch {
      return;
    }
    const current = () => !this.disposed && generation === this.sessionIdentityKey();
    const promise = (async () => {
      // 有界重试仅吸收跨通道时序（Worker 激活通知先于页面快照在 Leader
      // 落地）：每次尝试都重新核对运行绑定，代次失效立即停止；耗尽后
      // 保持未完成，留待下一次钱包通知重试，绝不假定恢复已成功。
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (!current()) return;
        try {
          identity.assertActive();
          // 未捕获时先补捕获——捕获成功才允许中断；捕获缺失绝不降级为
          // 全量扫描（那会把重试期间新建的本轮连接误标中断）。
          const captured = await this.captureLegacySet(generation);
          if (!current()) return;
          if (captured === undefined) throw new Error("Legacy session capture unavailable");
          identity.assertActive();
          const interrupted = await this.repo.interruptOpenActivitySessions?.(Date.now(), captured);
          if (interrupted) traceDev("connect.activity", "sessions.interrupted", () => ({ interrupted }));
          if (!current()) return;
          identity.assertActive();
          const synced = await reconcileLinkedPaymentActivity(this.repo);
          if (synced) traceDev("connect.activity", "payment.stats.reconciled", () => ({ synced }));
          identity.assertActive();
          this.completedRecoveryGeneration = generation;
          if (this.pendingRecoveryGeneration === generation) {
            this.pendingRecoveryGeneration = undefined;
            this.pendingRecoveryIds = undefined;
          }
          return;
        } catch (error) {
          if (!current()) return;
          traceDev("connect.activity", "recovery.attempt.failed", () => ({ attempt, error }));
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    })();
    this.recoveryPromise = { generation, promise };
    try { await promise; }
    finally { if (this.recoveryPromise?.promise === promise) this.recoveryPromise = undefined; }
  }

  private sessionIdentityKey(): string {
    if (this.disposed || this.deps.runtimeSignal?.aborted) return "released";
    const s = this.deps.walletState.snapshot();
    return JSON.stringify([s.status, s.activePublicKeyHex, s.activeKeyIdentity?.bsvNetwork, s.runGeneration]);
  }
  async initialize(): Promise<void> {
    if (this.disposed || this.deps.runtimeSignal?.aborted || this.deps.walletState.snapshot().status !== "unlocked") return;
    const generation = this.sessionIdentityKey();
    if (this.loading?.generation === generation) return this.loading.promise;
    const current = () => !this.disposed && generation === this.sessionIdentityKey();
    traceDev("connect.applications", "storage.load.start");
    const promise = (async () => {
      try {
        // 只读捕获固定遗留集合（装配期允许读）：必须在任何连接可能建立前完成；
        // 捕获失败保持未就绪，建连门禁继续关闭直至捕获成功。
        await this.captureLegacySet(generation);
        const [apps, commands, events, openMode] = await Promise.all([
          this.repo.listApplications!(), this.repo.listCommands!(), this.repo.listApplicationEvents!(), this.repo.getApplicationOpenMode(),
        ]);
        if (!current()) {
          traceDev("connect.applications", "storage.load.discarded");
          return;
        }
        this.openMode = openMode;
        this.events = events;
        for (const app of apps) if (!this.applications.has(app.key)) this.applications.set(app.key, app);
        for (const command of commands) if (!this.history.has(command.id)) this.history.set(command.id, command);
        this.available = true;
        this.error = undefined;
        this.loadedGeneration = generation;
        // 异常会话恢复与付款统计校正需要持久化写入：一律推迟到正式激活后
        // 由 activate()/runRecovery() 执行（装配期 SQLite 只读门禁）。
        // 本轮连接在本运行激活前不存在，故恢复不会误伤本轮新建连接。
        traceDev("connect.applications", "storage.load.ready", () => ({ applications: apps.length, commands: commands.length, events: events.length }));
      } catch (error) {
        if (!current()) {
          traceDev("connect.applications", "storage.load.discarded");
          return;
        }
        this.available = false;
        this.error = "应用历史读取失败，不能将未知授权当成允许。";
        traceDev("connect.applications", "storage.load.failed", () => ({
          error,
        }));
      }
      if (current()) this.emit();
    })();
    this.loading = { generation, promise };
    try { await promise; }
    finally { if (this.loading?.promise === promise) this.loading = undefined; }
  }
  applicationOpenModeSnapshot(): ApplicationOpenMode | null {
    return this.disposed ? null : this.openMode;
  }
  applicationOpenMode(): ApplicationOpenMode {
    if (this.openMode === null || this.disposed) throw new Error("Application settings unavailable");
    return this.openMode;
  }
  async setApplicationOpenMode(mode: ApplicationOpenMode): Promise<void> {
    if (this.disposed) throw new Error("Application host stopped");
    const generation = this.sessionIdentityKey();
    await this.repo.setApplicationOpenMode(mode);
    if (this.disposed || generation !== this.sessionIdentityKey()) return;
    this.openMode = mode;
    this.emit();
  }
  async resetApplicationOpenMode(): Promise<void> {
    if (this.disposed) throw new Error("Application host stopped");
    const generation = this.sessionIdentityKey();
    // 恢复即删除用户选择：缺省按当前钱包网络显式查询，不猜测网络。
    const network = this.requireWalletNetwork();
    await this.repo.resetApplicationOpenMode();
    if (this.disposed || generation !== this.sessionIdentityKey()) return;
    try {
      this.openMode = await this.repo.getApplicationOpenMode();
    } catch {
      this.openMode = getConnectDefaults(network).applicationOpenMode as ApplicationOpenMode;
    }
    this.emit();
  }
  /** 当前钱包网络；恢复缺省等场景必须显式传递，禁止默认。 */
  private requireWalletNetwork(): BsvNetwork {
    const network = this.deps.walletState.snapshot().activeKeyIdentity?.bsvNetwork;
    if (network !== "main" && network !== "test") throw new Error("Connect settings network is unavailable");
    return network;
  }
  acceptOpener(source: Window | null): void {
    if (this.disposed || !source || source.closed) return;
    this.incomingSources.add(source);
    this.tryAttachIncoming();
  }
  private tryAttachIncoming(): void {
    if (this.disposed || this.deps.walletState.snapshot().status !== "unlocked") return;
    if (!this.canCreateConnections()) return;
    for (const source of this.incomingSources) {
      if (source.closed || this.registeredSources.has(source)) continue;
      this.registeredSources.add(source);
      this.createConnection(source);
      this.emit();
    }
  }
  publicationOrigins(key: string): readonly string[] | undefined {
    const publication = this.applications.get(assertAppPublicKeyHex(key))?.publication;
    if (!publication?.urls?.length) return undefined;
    return publication.urls.map(entry => entry.origin);
  }
  private createConnection(source: Window, bootMode: "connect" | "appView" = "connect"): HostedConnection {
    if (!this.canCreateConnections()) throw new Error("Connect host is not activated");
    const id = crypto.randomUUID();
    const service = createConnectService({ ...this.deps, bootMode, hostedApplication: true, resolveOpener: () => source, storageRepository: this.repo,
      onActivityChanged: (change) => { void this.noteActivityChanged(change); },
      applicationIdentified: (origin, key, url,display,publication) => this.verifyIncomingPublication(id, origin, key, publication),
      getApplicationPublicationOrigins: async (key) => this.publicationOrigins(key),
      applicationSessionEstablished: (origin, key, url, display, publication) => {
        void this.registerIncomingSession(id, origin, key, url, display, publication).catch(error =>
          console.error("Connect application registration failed", error)
        );
      },
      applicationLoggedOut: () => { const connection = this.connections.get(id); if (connection) { this.endConnection(connection); connection.closedAt = Date.now(); this.emit(); } } });
    const tools = new KeymasterAiToolReceiver({
      isCurrent: bindingId => {
        const connection = this.connections.get(id);
        const app = connection && this.applications.get(connection.applicationKey);
        return !!connection && !!app && !this.disposed && !connection.closedAt && !source.closed && this.deps.walletState.snapshot().status === "unlocked" && service.matchesBinding(source, connection.origin??app.origin, bindingId);
      },
      send: message => {
        const connection = this.connections.get(id);
        const app = connection && this.applications.get(connection.applicationKey);
        if (!app || source.closed) throw new Error("Application unavailable");
        source.postMessage(message, connection!.origin??app.origin);
      },
      names: definitions => {
        const connection = this.connections.get(id);
        if (!connection?.applicationKey) throw new Error("Application not identified");
        if (definitions.length && [...this.connections.values()].some(other => other.id !== id && other.applicationKey === connection.applicationKey && other.tools.list().length)) throw new Error("Another connection already owns this application's tools");
        return definitions.map(tool => this.toolId(connection.applicationKey, tool.name));
      },
      changed: () => this.emit(),
    });
    const connection: HostedConnection = { id, applicationKey: "", createdAt: Date.now(), source, service, tools, off: () => {} };
    this.connections.set(id, connection);
    connection.off = service.subscribeFeed(() => { tools.sync(); this.emit(); });
    service.startSession();
    return connection;
  }
  /** 只匹配本次运行仍有效的连接；旧历史和同源不同 App 不能用于复用。无钱包内视图的命中为外部打开，调用方据此提示。 */
  focusExistingApplication(input: LaunchAppViewInput): { appUrl: string; external?: boolean } | undefined {
    if (this.disposed || this.deps.runtimeSignal?.aborted || this.deps.walletState.snapshot().status !== "unlocked" || this.sessionIdentityKey() !== this.generation) return;
    for (const connection of this.connections.values()) {
      const view = this.views.get(connection.source);
      if (view?.closed) continue;
      const expected = input.expectedAppPublicKeyHex?.toLowerCase();
      const matches = expected
        ? connection.applicationKey ? connection.applicationKey.toLowerCase() === expected : connection.expectedAppPublicKeyHex?.toLowerCase() === expected
        : connection.launchUrl === new URL(input.appUrl).href;
      if (!matches) continue;
      if (connection.closedAt || connection.source.closed || (connection.applicationKey && !connection.service.hasApplicationAuthorization())) {
        view?.close();
        continue;
      }
      const launch = connection.service.feedSnapshot().commands.find(command => command.method === "connect.launch");
      if (launch && ["failed", "rejected", "timed_out"].includes(launch.phase)) continue;
      if (view) view.focus(); else connection.source.focus();
      traceDev("connect.applications", "launch.reused", () => ({ applicationKey: connection.applicationKey, connectionId: connection.id, mode: view?.mode ?? "external" }));
      return { appUrl: connection.launchUrl ?? input.appUrl, ...(view ? {} : { external: true }) };
    }
  }

  async acceptLaunch(payload: AppBootstrapPayload, source: Window, view: ApplicationView): Promise<void> {
    if (this.disposed) throw new Error("Application host stopped");
    const generation = this.sessionIdentityKey();
    if (!this.canCreateConnections(generation)) throw new Error("Connect host is not ready");
    if (view.closed) throw new Error("Application closed during launch");
    this.views.set(source, view);
    const connection = this.createConnection(source, "appView");
    connection.launchUrl = new URL(payload.app.directoryUrl ?? payload.app.appUrl).href;
    connection.expectedAppPublicKeyHex = payload.app.expectedAppPublicKeyHex;
    try {
      await connection.service.acceptLaunchedApplication(payload, source);
      if (this.disposed || this.sessionIdentityKey() !== generation) throw new Error("Application host stopped or wallet changed");

      if (this.disposed || this.sessionIdentityKey() !== generation) throw new Error("Wallet changed while recording connection");
    } catch (error) { this.endConnection(connection); throw error; }
    this.emit();
  }
  closeView(source: Window): void {
    this.views.delete(source);
    this.incomingSources.delete(source);
    this.registeredSources.delete(source);
    for (const connection of this.connections.values()) {
      if (connection.source !== source) continue;
      this.endConnection(connection);
      connection.closedAt ??= Date.now();
      connection.off();
    }
    this.emit();
  }
  /** 建连前只做发布验证与目录归并：低版本或目录写入失败在此拦下，不登记连接。
   * 已登记同公钥的连接也逐次复核发布版本，重试不能跳过版本检查。 */
  private async verifyIncomingPublication(id: string, origin: string, appPublicKeyHex: string, publication?: import("@keymaster/contracts").AppSourceEntry): Promise<void> {
    const connection = this.connections.get(id);
    if (!connection || connection.closedAt || this.disposed) throw new Error("Connection expired");
    const key = applicationKey(appPublicKeyHex);
    if (this.deleting.has(key)) throw new Error("Application is being deleted");
    if ((connection.applicationKey && connection.applicationKey !== key) || (connection.identifyingKey && connection.identifyingKey !== key)) throw new Error("Application identity changed");
    connection.origin = origin;
    connection.identifyingKey = key;
    try { await this.deps.applicationConnected?.(key, publication); }
    finally { connection.identifyingKey = undefined; }
  }
  private async registerIncomingSession(id: string, origin: string, key: string, verifiedUrl?: string, display?: { name: string; description: string; icon: string }, publication?: import("@keymaster/contracts").AppSourceEntry): Promise<void> {
    const connection = this.connections.get(id);
    if (!connection || connection.closedAt || this.disposed || this.deleting.has(key) || connection.applicationKey === key) return;
    const application: ConnectedApplication = { key, origin, ...(publication ? { publication } : {}), ...(verifiedUrl ? { verifiedUrl } : {}), ...(display ? { display } : {}), name: display?.name ?? new URL(origin).host, updatedAt: Date.now() };
    const event: ApplicationConnectionEvent = { id: crypto.randomUUID(), applicationKey: key, at: connection.createdAt, kind: "connected", connectionId: id };
    this.applications.set(key, application);
    connection.applicationKey = key;
    connection.origin = origin;
    void this.repo.putApplication!(application).catch(error =>
      console.error("Connect application registration write failed", error)
    );
    void this.recordEvent(event).catch(error =>
      console.error("Connect connection history write failed", error)
    );
  }
  async handleMessage(event: MessageEvent): Promise<void> {
    if (this.disposed) return;
    const message = event.data;
    // Chromium may deliver pagehide messages with a null source after destroying
    // the sender document. Only this revocation-only control accepts that case:
    // exact browser origin + the current Receiver's unpredictable binding must
    // still match. It cannot create authority or revoke a replacement binding.
    if (message?.v === 1 && message.type === "client_unloaded") {
      if (typeof message.bindingId !== "string" || !message.bindingId) return;
      for (const connection of this.connections.values()) {
        if ((!event.source || connection.source === event.source) && !connection.closedAt
          && connection.service.matchesBinding(connection.source, event.origin, message.bindingId)) this.endConnection(connection);
      }
      return;
    }
    if (!event.source) return;
    // 三条通道只接受已登记的 frame、钱包打开的 App 窗口或真实 opener。
    const sourceWindow = event.source as Window;
    const view = this.views.get(sourceWindow);
    const incoming = this.registeredSources.has(sourceWindow) && !sourceWindow.closed;
    if (view ? view.closed || event.origin !== view.origin : !incoming) return;
    // 只允许新登录或新 launch 创建运行连接，旧业务帧不能复活已断开的实例。
    // A fresh client document announces ready again. Its old runtime binding cannot
    // survive navigation, even though the WindowProxy is unchanged.
    if (message?.v === 1 && message.type === "ready") {
      for (const connection of this.connections.values()) {
        if (connection.source === sourceWindow && !connection.closedAt && connection.service.hasApplicationAuthorization()) this.endConnection(connection);
      }
    }

    const packetHead = message?.message as { v?: unknown; type?: unknown; method?: unknown } | undefined;
    if (packetHead?.v === 1 && packetHead.type === "request" && (packetHead.method === "connect.login" || packetHead.method === "connect.launch")
      && this.canCreateConnections()
      && ![...this.connections.values()].some(connection => connection.source === sourceWindow && !connection.closedAt)) {
      this.createConnection(sourceWindow, view ? "appView" : "connect");
    }
    for (const connection of this.connections.values()) {
      if (connection.closedAt || connection.source !== event.source) continue;
      const application = this.applications.get(connection.applicationKey);
      if (connection.origin && connection.origin !== event.origin) return;
      if (connection.tools.handle(event.data)) return;
      await connection.service.handleMessage(event);
      return;
    }
  }
  private toolId(applicationKey: string, name: string): string {
    const digest = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([applicationKey, name])))).slice(0, 40);
    return `app_${name.slice(0, 18)}_${digest}`;
  }
  readonly aiTools: ApplicationAiTools = {
    list: () => {
      const result: ConnectedAiTool[] = [];
      if (this.disposed) return result;
      for (const connection of this.connections.values()) {
        const app = this.applications.get(connection.applicationKey);
        if (!app || connection.closedAt) continue;
        for (const definition of connection.tools.list()) result.push({ id: this.toolId(app.key, definition.name), applicationKey: app.key, applicationName: app.name, connectionId: connection.id, definition });
      }
      return result;
    },
    subscribe: listener => this.subscribe(listener),
    invoke: (id, args, signal) => {
      const tool = this.aiTools.list().find(tool => tool.id === id);
      if (!tool) return Promise.reject(new Error("App tool unavailable; refresh tools"));
      const connection = this.connections.get(tool.connectionId)!;
      return connection.tools.invoke(tool.definition.name, args, signal);
    },
  };
  snapshot(): ApplicationConnectionsSnapshot {
    const commands = new Map(this.history);
    for (const connection of this.connections.values()) {
      for (const command of connection.service.feedSnapshot().commands) {
        // 首次登录已经验过 proof，但授权尚待用户批准；此时连接还没有正式身份。
        // 仅展示该 Receiver 自己的登录待办，不提前认领应用或发放数据权限。
        if (command.applicationKey === connection.applicationKey || (!connection.applicationKey && command.method === "connect.login")) commands.set(command.id, command);
      }
    }
    return {
      applications: [...this.applications.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      connections: [...this.connections.values()],
      commands: [...commands.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      events: this.events,
      historyAvailable: this.available && [...this.connections.values()].every(c => c.service.feedSnapshot().historyAvailable),
      ...(this.error ? { error: this.error } : {}),
      ...(this.activityRevisions.size ? { activityRevisions: Object.fromEntries(this.activityRevisions) } : {}),
      ...(this.lastActivityChange ? { lastActivityChange: this.lastActivityChange } : {}),
    };
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** 活动修订通知：仅递增每 App 修订号并记录最近变更标识（不含报文），详情页据此增量刷新。 */
  private async noteActivityChanged(change: { applicationKey?: string; sessionId: string; operationId?: string }): Promise<void> {
    if (this.disposed) return;
    let appKey = change.applicationKey;
    if (!appKey) {
      try { appKey = (await this.repo.getActivitySession?.(change.sessionId))?.appPublicKeyHex; } catch { appKey = undefined; }
    }
    if (!appKey || this.disposed) return;
    const revision = (this.activityRevisions.get(appKey) ?? 0) + 1;
    this.activityRevisions.set(appKey, revision);
    this.lastActivityChange = { applicationKey: appKey, sessionId: change.sessionId, operationId: change.operationId, revision };
    this.emit();
  }
  private emit(): void { if (!this.disposed) for (const listener of this.listeners) listener(); }
  /**
   * 许可主键解析：已验证发布身份的连接按 App 公钥归属；为兼容未验证传输，
   * 同时读取来源键与该来源各会话快照中的 App 公钥（过渡行为，见 permissionKeyFor）。
   * 展示取并集，撤销扇出到实际持有该方法的键，避免静默漏撤。
   */
  private authorizationParts(key: string): { network: "main" | "test"; walletPublicKeyHex: string; appPublicKeyHex: string } {
    if (this.disposed) throw new Error("Application host stopped");
    const identity = this.deps.walletState.snapshot().activeKeyIdentity;
    if (!identity) throw new Error("Application settings unavailable");
    return { network: identity.bsvNetwork, walletPublicKeyHex: identity.publicKeyHex, appPublicKeyHex: assertAppPublicKeyHex(key) };
  }
  private async loadStoredAuthorization(key: string): Promise<ApplicationAuthorizationSettings> {
    const parts = this.authorizationParts(key);
    if (!this.repo.getApplicationAuthorizationSettings || !this.repo.putApplicationAuthorizationSettings) throw new Error("Application settings unavailable");
    const settingsKey = authorizationSettingsKey(parts.network, parts.walletPublicKeyHex, parts.appPublicKeyHex);
    const existing = await this.repo.getApplicationAuthorizationSettings(settingsKey);
    if (existing) {
      // 损坏值不得放行：覆盖与累计必须可解析（null 跟随除外）。
      for (const value of [existing.singleLimitOverrideSats, existing.cumulativeLimitOverrideSats]) {
        if (value !== null && value !== undefined && parseAuthorizationSats(value) === null) throw new Error("Application settings unavailable");
      }
      if (parseAuthorizationSats(existing.cumulativeUsedSats) === null) throw new Error("Application settings unavailable");
      if (existing.autoApproveDataPublicationOverride !== null && existing.autoApproveDataPublicationOverride !== undefined &&
        typeof existing.autoApproveDataPublicationOverride !== "boolean") throw new Error("Application settings unavailable");
      return {
        ...existing,
        singleLimitOverrideSats: existing.singleLimitOverrideSats ?? null,
        cumulativeLimitOverrideSats: existing.cumulativeLimitOverrideSats ?? null,
        autoApproveDataPublicationOverride: existing.autoApproveDataPublicationOverride ?? null,
      };
    }
    const created = { ...defaultAuthorizationSettings(parts.network, parts.walletPublicKeyHex, parts.appPublicKeyHex), updatedAt: Date.now() };
    try {
      await this.repo.putApplicationAuthorizationSettings(created, 0);
      return { ...created, revision: 1 };
    } catch {
      const raced = await this.repo.getApplicationAuthorizationSettings(settingsKey);
      if (raced) return raced;
      throw new Error("Application settings unavailable");
    }
  }
  private async effectiveOf(stored: ApplicationAuthorizationSettings): Promise<EffectiveApplicationAuthorizationSettings> {
    const global = await this.readGlobalBudget();
    return resolveEffectiveLimits(stored, global, global.revision);
  }
  private async readGlobalBudget(): Promise<GlobalPaymentBudgetSettings> {
    if (!this.settings) throw new Error("Application settings unavailable");
    const [single, cumulative, dataPublication] = await Promise.all([
      this.settings.inspect("connect.singleLimitSats"),
      this.settings.inspect("connect.cumulativeLimitSats"),
      this.settings.inspect("connect.autoApproveDataPublication"),
    ]);
    if (typeof dataPublication.value !== "boolean") throw new Error("Application settings unavailable");
    return {
      singleLimitSats: single.value,
      cumulativeLimitSats: cumulative.value,
      singleHasOverride: single.hasOverride,
      cumulativeHasOverride: cumulative.hasOverride,
      autoApproveDataPublication: dataPublication.value,
      dataPublicationHasOverride: dataPublication.hasOverride,
      revision: single.revision,
    };
  }
  async globalBudget(): Promise<GlobalPaymentBudgetSettings> {
    if (this.disposed) throw new Error("Application host stopped");
    return this.readGlobalBudget();
  }
  async updateGlobalBudget(patch: { singleLimitSats?: string; cumulativeLimitSats?: string; autoApproveDataPublication?: boolean }): Promise<GlobalPaymentBudgetSettings> {
    if (this.disposed || !this.settings) throw new Error("Application settings unavailable");
    const normalize = (value: string | undefined) => {
      if (value === undefined) return undefined;
      const parsed = parseAuthorizationSats(value);
      if (parsed === null) throw new Error("Invalid amount");
      return parsed.toString();
    };
    const changes: Record<string, string | boolean> = {};
    const single = normalize(patch.singleLimitSats);
    const cumulative = normalize(patch.cumulativeLimitSats);
    if (single !== undefined) changes["connect.singleLimitSats"] = single;
    if (cumulative !== undefined) changes["connect.cumulativeLimitSats"] = cumulative;
    if (patch.autoApproveDataPublication !== undefined) {
      if (typeof patch.autoApproveDataPublication !== "boolean") throw new Error("Invalid amount");
      changes["connect.autoApproveDataPublication"] = patch.autoApproveDataPublication;
    }
    if (Object.keys(changes).length) await this.settings.patch(changes as never);
    const result = await this.readGlobalBudget();
    this.emit();
    return result;
  }
  async resetGlobalBudget(): Promise<GlobalPaymentBudgetSettings> {
    if (this.disposed || !this.settings) throw new Error("Application settings unavailable");
    await this.settings.clear(["connect.singleLimitSats", "connect.cumulativeLimitSats", "connect.autoApproveDataPublication"]);
    const result = await this.readGlobalBudget();
    this.emit();
    return result;
  }
  async authorizationSettings(key: string): Promise<EffectiveApplicationAuthorizationSettings> {
    return this.effectiveOf(await this.loadStoredAuthorization(key));
  }
  /** 第一层查询：仅返回会话摘要；钱包隔离由存储域承担，App 归属以已验证公钥为准。 */
  async listActivitySessions(key: string, cursor?: string, limit?: number) {
    assertAppPublicKeyHex(key);
    if (this.disposed || !this.repo.listActivitySessions) throw new Error("Activity history unavailable");
    return this.repo.listActivitySessions(key, cursor, limit ?? 20);
  }
  /** 第二/三层查询必须校验会话属于当前 App 后才可读取操作与完整报文。 */
  private async requireActivitySession(key: string, sessionId: string) {
    assertAppPublicKeyHex(key);
    if (this.disposed || !this.repo.getActivitySession) throw new Error("Activity history unavailable");
    const session = await this.repo.getActivitySession(sessionId);
    if (!session || session.appPublicKeyHex !== key) throw new Error("Activity session not found");
    return session;
  }
  async listActivityOperations(key: string, sessionId: string, cursor?: string, limit?: number) {
    await this.requireActivitySession(key, sessionId);
    if (!this.repo.listActivityOperations) throw new Error("Activity history unavailable");
    return this.repo.listActivityOperations(sessionId, cursor, limit ?? 20);
  }
  async getActivityOperation(key: string, operationId: string) {
    if (this.disposed || !this.repo.getActivityOperation) throw new Error("Activity history unavailable");
    const operation = await this.repo.getActivityOperation(operationId);
    if (!operation) return null;
    await this.requireActivitySession(key, operation.sessionId);
    return operation;
  }
  async updateAuthorizationSettings(key: string, patch: { singleLimitSats?: string | null; cumulativeLimitSats?: string | null; autoApproveDataPublication?: boolean | null; permanentIntentSignEnabled?: boolean }): Promise<EffectiveApplicationAuthorizationSettings> {
    const normalize = (value: string | null | undefined) => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      const parsed = parseAuthorizationSats(value);
      if (parsed === null) throw new Error("Invalid amount");
      return parsed.toString();
    };
    const single = normalize(patch.singleLimitSats);
    const cumulative = normalize(patch.cumulativeLimitSats);
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.loadStoredAuthorization(key);
      const next: ApplicationAuthorizationSettings = {
        ...current,
        ...(single !== undefined ? { singleLimitOverrideSats: single } : {}),
        ...(cumulative !== undefined ? { cumulativeLimitOverrideSats: cumulative } : {}),
        ...(patch.autoApproveDataPublication !== undefined ? { autoApproveDataPublicationOverride: patch.autoApproveDataPublication } : {}),
        ...(patch.permanentIntentSignEnabled !== undefined ? { permanentIntentSignEnabled: patch.permanentIntentSignEnabled } : {}),
        updatedAt: Date.now(),
      };
      const unchanged = next.singleLimitOverrideSats === current.singleLimitOverrideSats
        && next.cumulativeLimitOverrideSats === current.cumulativeLimitOverrideSats
        && next.autoApproveDataPublicationOverride === current.autoApproveDataPublicationOverride
        && next.permanentIntentSignEnabled === current.permanentIntentSignEnabled;
      if (unchanged) return this.effectiveOf(current);
      try {
        await this.repo.putApplicationAuthorizationSettings!(next, current.revision);
        const saved = { ...next, revision: current.revision + 1 };
        this.emit();
        return this.effectiveOf(saved);
      } catch {
        continue;
      }
    }
    throw new Error("Application settings conflict");
  }
  async resetAuthorizationCumulative(key: string): Promise<EffectiveApplicationAuthorizationSettings> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const current = await this.loadStoredAuthorization(key);
      const next: ApplicationAuthorizationSettings = { ...current, cumulativeUsedSats: "0", updatedAt: Date.now() };
      try {
        await this.repo.putApplicationAuthorizationSettings!(next, current.revision);
        const saved = { ...next, revision: current.revision + 1 };
        this.emit();
        return this.effectiveOf(saved);
      } catch {
        continue;
      }
    }
    throw new Error("Application settings conflict");
  }

  /** Connect settings only: revoke live authority before removing application management material. */
  async forgetApplication(key: string, commit: () => Promise<void>): Promise<void> {
    assertAppPublicKeyHex(key);
    if (this.disposed || this.deleting.has(key)) throw new Error("Application unavailable");
    const generation = this.sessionIdentityKey();
    this.deleting.add(key);
    try {
      for (const connection of this.connections.values()) {
        if (connection.applicationKey === key || connection.identifyingKey === key) this.endConnection(connection);
      }
      if (this.applications.has(key)) await this.disconnect(key);
      if (generation !== this.sessionIdentityKey()) throw new Error("Wallet changed");
      await commit();
      if (generation !== this.sessionIdentityKey()) throw new Error("Wallet changed");
      this.applications.delete(key);
      this.emit();
    } finally { this.deleting.delete(key); }
  }
  /** 唯一的显式断开入口：先持久撤销，再撤回所有关联窗口的瞬时权限。 */
  async disconnect(key: string): Promise<void> {
    const app = this.applications.get(key);
    if (!app) throw new Error("Application is not registered");
    const grants = await this.repo.listConnectSessions();
    for (const grant of grants.filter(value => value.appPublicKeyHex === key && value.revokedAt === null)) {
      await this.repo.putConnectSession({ ...grant, revokedAt: Date.now() });
      for (const connection of this.connections.values()) {
        if (connection.applicationKey !== key) continue;
        this.endConnection(connection);
        connection.closedAt = Date.now();
        try { connection.source.postMessage({ v: 1, type: "revoked", authorizationId: grant.authorizationId }, grant.origin); } catch { /* 撤销只通知当前来源，不等待回复。 */ }
      }
    }
    await this.recordEvent({ id: crypto.randomUUID(), applicationKey: key, at: Date.now(), kind: "disconnected" });
    this.emit();
  }
  /** 只结束旧运行权，不撤销持久授权；在途资金责任仍由原业务执行链收尾。 */
  private endConnection(connection: HostedConnection): void {
    if (connection.closedAt) return;
    connection.closedAt = Date.now();
    connection.tools.dispose();
    connection.service.pageUnloading();
    for (const command of connection.service.feedSnapshot().commands) {
      const terminal = ["approved", "rejected", "failed", "timed_out"].includes(command.phase);
      // 归档落盘统一脱敏：活动卡中的完整付款预览只留摘要，脚本正文不入普通历史。
      const { paymentPreview, ...withoutPreview } = command;
      const previewFields = paymentPreview
        ? { paymentPreviewSummary: paymentPreviewHistorySummary(paymentPreview) }
        : (command.paymentPreviewSummary ? { paymentPreviewSummary: command.paymentPreviewSummary } : {});
      const archived: ProtocolCommandRecord = terminal ? { ...withoutPreview, ...previewFields } : { ...withoutPreview, ...previewFields, phase: "failed", decision: "failed", status: "connection_expired", errorCode: "connection_expired", errorMessage: "Connection closed", finishedAt: connection.closedAt, updatedAt: connection.closedAt,
        ...(command.method === "payment.pay" ? { paymentStatus: command.phase === "executing" ? "unknown" : "not_signed" } : {}) };
      this.history.set(archived.id, archived);
      const generation = this.sessionIdentityKey();
      if (!terminal) void this.repo.putCommand(archived).catch(() => {
        if (this.disposed || generation !== this.sessionIdentityKey()) return;
        this.available = false; this.error = "断开事件写入失败，未丢弃内存中的业务责任。"; this.emit();
      });
    }
    connection.service.dispose();
    this.emit();
  }
  async focus(id: string): Promise<void> {
    const connection = this.connections.get(id);
    const view = connection && this.views.get(connection.source);
    if (!connection || connection.closedAt || (view ? view.closed : connection.source.closed)) throw new Error("Application view is unavailable");
    if (view) view.focus();
    else connection.source.focus();
  }
  private async refreshEvents(): Promise<void> {
    const generation = this.sessionIdentityKey();
    const events = await this.repo.listApplicationEvents!();
    if (this.disposed || generation !== this.sessionIdentityKey()) return;
    this.events = events;
    this.emit();
  }
  private async recordEvent(event: ApplicationConnectionEvent): Promise<void> { await this.repo.putApplicationEvent!(event); this.events = [...this.events, event]; this.emit(); }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.timer);
    this.offSettings?.();
    this.offWallet();
    for (const connection of this.connections.values()) { this.endConnection(connection); connection.off(); }
    for (const view of [...this.views.values()]) view.close();
    this.views.clear();
    this.listeners.clear();
  }
}
