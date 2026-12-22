import type {
  ApplicationAuthorizationSettings, EffectiveApplicationAuthorizationSettings, GlobalPaymentBudgetSettings, SettingsService,
  LaunchAppViewInput, ApplicationOpenMode, ApplicationView, AppBootstrapPayload, ApplicationConnection, ApplicationConnections, ApplicationConnectionsSnapshot,
  ApplicationConnectionEvent, ConnectedApplication, LaunchRecord, LaunchRecordView, ProtocolCommandRecord, ProtocolMethod, ConnectStorageRepository, ApplicationAiTools, ConnectedAiTool, BsvNetwork,
} from "@keymaster/contracts";
import { parseAppManifest, verifyResourceBytes, manifestSeedHashHex, compareAppVersions, type AppManifest } from "app-manifest-protocol";
import { launchRecordKey } from "./storage/protocolStorageRepository.js";
import { bindWalletIdentity, getConnectDefaults, traceDev } from "@keymaster/contracts";
import { KeymasterAiToolReceiver } from "keymaster-connect/server";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { createConnectService, paymentPreviewHistorySummary, reconcileLinkedPaymentActivity, type ConnectServiceDeps, type ConnectServiceImpl } from "./connectService.js";
import { applicationKey, authorizationSettingsKey, defaultAuthorizationSettings, parseAuthorizationSats, permissionKeyFor, resolveEffectiveLimits } from "./applicationPermissions.js";
import { assertAppPublicKeyHex } from "@keymaster/contracts";

type HostedConnection = ApplicationConnection & { launchUrl?: string; expectedAppPublicKeyHex?: string; origin?:string; source: Window; service: ConnectServiceImpl; tools: KeymasterAiToolReceiver; off: () => void; identifyingKey?: string; sandboxInstanceId?: string };

/** Files 沙箱运行实例（宿主仲裁）：同 App 公钥至多一个有效实例。 */
interface SandboxInstance {
  id: string;
  appHex: string;
  manifestRaw: Uint8Array;
  manifest: AppManifest;
  manifestSeedHashHex: string;
  state: "preparing" | "assembling" | "running";
  owner?: string;
  sourceId?: string;
  sourceWindow?: Window;
  ready: Promise<void>;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
  entryReady: Promise<void>;
  resolveEntry: () => void;
  rejectEntry: (error: unknown) => void;
  entrySignalled: boolean;
}

const SANDBOX_MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
function sandboxError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("Aborted"), { name: "AbortError" })); }, { once: true });
  });
}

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
  private sandboxInstances = new Map<string, SandboxInstance>();
  private sandboxByApp = new Map<string, string>();
  private urlLoginClaims = new Map<string, string>();
  private launchRecordsCache = new Map<string, LaunchRecord>();
  private launchManifestCache = new Map<string, Uint8Array>();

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
        await this.loadLaunchRecords(generation);
        if (!current()) {
          traceDev("connect.applications", "storage.load.discarded");
          return;
        }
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
  private createConnection(
    source: Window,
    bootMode: "connect" | "appView" | "sandbox" = "connect",
    sandboxIdentity?: NonNullable<ConnectServiceDeps["sandboxIdentity"]>,
  ): HostedConnection {
    if (!this.canCreateConnections()) throw new Error("Connect host is not activated");
    const id = crypto.randomUUID();
    const service = createConnectService({ ...this.deps, bootMode, hostedApplication: true, resolveOpener: () => source, storageRepository: this.repo,
      ...(sandboxIdentity ? { sandboxIdentity } : {}),
      sandboxLaunch: (input: { manifestRaw?: Uint8Array; manifestSeedHashHex?: string; callerAppPublicKeyHex?: string; signal?: AbortSignal }) =>
        this.prepareSandboxLaunch({ callerSource: source, ...input }),
      onActivityChanged: (change) => { void this.noteActivityChanged(change); },
      applicationIdentified: (origin, key, url,display,publication) => this.verifyIncomingPublication(id, origin, key, publication),
      assertAppLoginAllowed: (appPublicKeyHex, sandboxInstanceId) => this.assertAppLoginAllowed(id, appPublicKeyHex, sandboxInstanceId),
      releaseAppLoginClaim: (appPublicKeyHex, sandboxInstanceId) => this.releaseAppLoginClaim(id, appPublicKeyHex, sandboxInstanceId),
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
  /**
   * 同公钥运行占用仲裁（同步原子：检查与声明之间无 await）。
   * Files 占用期间拒绝 URL 的新 Connect 认证；Files 自身实例登录放行；
   * URL 登录声明占用直至连接结束，重复 URL 认证拒绝。
   */
  private assertAppLoginAllowed(connectionId: string, appPublicKeyHexRaw: string, sandboxInstanceId?: string): void {
    const appHex = appPublicKeyHexRaw.toLowerCase();
    const conflict = (): never => { throw Object.assign(new Error("已有相同应用在运行，请先关闭后再试。"), { code: "invalid_request" }); };
    const filesId = this.sandboxByApp.get(appHex);
    if (sandboxInstanceId) {
      if (filesId && filesId !== sandboxInstanceId) conflict();
      return;
    }
    if (filesId) conflict();
    const claimedBy = this.urlLoginClaims.get(appHex);
    if (claimedBy && claimedBy !== connectionId) {
      const other = this.connections.get(claimedBy);
      if (other && !other.closedAt && !other.source.closed) conflict();
      this.urlLoginClaims.delete(appHex);
    }
    for (const connection of this.connections.values()) {
      if (connection.id === connectionId || connection.closedAt || connection.source.closed || connection.sandboxInstanceId) continue;
      if (connection.applicationKey?.toLowerCase() === appHex && connection.service.hasApplicationAuthorization()) conflict();
    }
    this.urlLoginClaims.set(appHex, connectionId);
  }

  /** 认证失败释放本次临时占用：只删除仍归本连接所有的声明，不影响已成功连接。 */
  private releaseAppLoginClaim(connectionId: string, appPublicKeyHexRaw: string, sandboxInstanceId?: string): void {
    if (sandboxInstanceId) return;
    const appHex = appPublicKeyHexRaw.toLowerCase();
    if (this.urlLoginClaims.get(appHex) === connectionId) this.urlLoginClaims.delete(appHex);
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
  /* ============== 启动器记录 ============== */

  private currentIdentityForLaunch(): { network: "main" | "test"; walletPublicKeyHex: string } | undefined {
    const snapshot = this.deps.walletState.snapshot();
    const network = snapshot.activeKeyIdentity?.bsvNetwork;
    const wallet = snapshot.activePublicKeyHex?.toLowerCase();
    if ((network !== "main" && network !== "test") || !wallet) return undefined;
    return { network, walletPublicKeyHex: wallet };
  }

  private async loadLaunchRecords(generation?: string): Promise<void> {
    const identity = this.currentIdentityForLaunch();
    if (!identity || !this.repo.listLaunchRecords) return;
    try {
      const records = await this.repo.listLaunchRecords(identity.network);
      if (generation !== undefined && generation !== this.sessionIdentityKey()) return;
      this.launchRecordsCache = new Map();
      this.launchManifestCache = new Map();
      for (const record of records) {
        if (record.walletPublicKeyHex.toLowerCase() !== identity.walletPublicKeyHex) continue;
        const key = launchRecordKey(record.network, record.walletPublicKeyHex, record.appPublicKeyHex);
        this.launchRecordsCache.set(key, record);
        if (!record.removed && record.files && this.repo.getLaunchManifest) {
          const raw = await this.repo.getLaunchManifest(key);
          if (generation !== undefined && generation !== this.sessionIdentityKey()) return;
          if (raw) this.launchManifestCache.set(record.appPublicKeyHex.toLowerCase(), raw);
        }
      }
    } catch (error) {
      traceDev("connect.launch", "records.load.failed", () => ({ error }));
    }
  }

  private async refreshLaunchRecords(): Promise<void> {
    if (this.deps.walletState.snapshot().status !== "unlocked") return;
    await this.loadLaunchRecords(this.sessionIdentityKey());
    this.emit();
  }

  launchRecordViews(): LaunchRecordView[] {
    const views: LaunchRecordView[] = [];
    for (const record of this.launchRecordsCache.values()) {
      if (record.removed || !record.currentVersion) continue;
      const channel = record.lastChannel ?? (record.url ? "url" : "files");
      const display = (channel === "url" ? record.url?.display : record.files?.display) ?? record.url?.display ?? record.files?.display;
      let icon = display?.icon ?? "";
      if (channel === "files" && !icon) {
        const raw = this.launchManifestCache.get(record.appPublicKeyHex.toLowerCase());
        if (raw) {
          try {
            const manifest = parseAppManifest(raw);
            icon = `data:${manifest.icon.mediaType};base64,${bytesToBase64(manifest.icon.data)}`;
          } catch { /* 图标解析失败不影响卡片 */ }
        }
      }
      views.push({
        appPublicKeyHex: record.appPublicKeyHex.toLowerCase(),
        appVersion: record.currentVersion,
        name: display?.name ?? "",
        description: display?.description ?? "",
        icon,
        channel,
        ...(record.url ? { url: record.url.url } : {}),
        ...(record.files ? { manifestSeedHashHex: record.files.manifestSeedHashHex } : {}),
        successCount: record.successCount,
        lastSuccessAt: record.lastSuccessAt,
      });
    }
    views.sort((a, b) => b.successCount - a.successCount || b.lastSuccessAt - a.lastSuccessAt || (a.appPublicKeyHex < b.appPublicKeyHex ? -1 : 1));
    return views;
  }

  /** 移除启动器卡片：只清展示/入口/频次，保留版本下限与许可/历史/资金。 */
  async removeLaunchCard(appPublicKeyHex: string): Promise<void> {
    if (this.disposed) throw new Error("Application host stopped");
    const identity = this.currentIdentityForLaunch();
    if (!identity || !this.repo.getLaunchRecord || !this.repo.upsertLaunchRecord) throw new Error("Launch record storage unavailable");
    const appHex = appPublicKeyHex.toLowerCase();
    const key = launchRecordKey(identity.network, identity.walletPublicKeyHex, appHex);
    if (this.repo.removeLaunchCardRecord) {
      const removed = await this.repo.removeLaunchCardRecord({ network: identity.network, walletPublicKeyHex: identity.walletPublicKeyHex, appPublicKeyHex: appHex });
      if (!removed) return;
      this.launchRecordsCache.set(key, removed);
      this.launchManifestCache.delete(appHex);
      this.emit();
      return;
    }
    const existing = await this.repo.getLaunchRecord(key);
    if (!existing) return;
    const removedRecord: LaunchRecord = {
      appPublicKeyHex: appHex,
      network: identity.network,
      walletPublicKeyHex: identity.walletPublicKeyHex,
      floorVersion: existing.floorVersion,
      successCount: 0,
      lastSuccessAt: 0,
      removed: true,
    };
    await this.repo.upsertLaunchRecord(removedRecord);
    if (this.repo.deleteLaunchManifest) await this.repo.deleteLaunchManifest(key);
    this.launchRecordsCache.set(key, removedRecord);
    this.launchManifestCache.delete(appHex);
    this.emit();
  }

  /* ============== Files 沙箱实例 ============== */

  /**
   * 读取已验证文件字节：先本地仓；缺失时复用 BitFS 买方主动发起采购
   * （命中复用、在途跟随、缺失创建），价格按钱包既有单块上限过滤。
   * 无卖家、余额不足、取消、超时与失败分别以可诊断错误区分。
   */
  private async fetchSandboxFileBytes(seedHashHex: string, signal?: AbortSignal): Promise<Uint8Array> {
    const service = this.deps.getMsfileService?.();
    const content = (service as unknown as { connectContent?: import("@keymaster/contracts").MsFileService["connectContent"] } | undefined)?.connectContent;
    const files = this.deps.getMsfileFiles?.();
    const readLocal = async (): Promise<Uint8Array | undefined> => {
      const result = content?.readLocal ? await content.readLocal(seedHashHex, signal) : await files?.readLocal(seedHashHex, signal);
      if (!result) return undefined;
      return new Uint8Array(result.content.bytes);
    };
    const local = await readLocal();
    if (local) return local;
    if (!content?.discover) {
      throw sandboxError("apps_launch_no_seller", `启动资源本地缺失且无可用卖家：${seedHashHex}`);
    }
    const network = this.currentIdentityForLaunch()?.network;
    const walletMax = network === "test" ? BigInt(100) : BigInt(1000);
    const deadline = Date.now() + 120_000;
    let purchaseRequested = false;
    let snapshot = await content.discover(seedHashHex, signal);
    for (;;) {
      signal?.throwIfAborted();
      if (snapshot.completedPurchase) {
        const followed = await readLocal();
        if (followed) return followed;
      }
      const purchase = snapshot.purchase;
      const allVerified = purchase?.totalBlockCount != null && purchase.totalBlockCount > 0 && purchase.verifiedBlockCount === purchase.totalBlockCount;
      if (snapshot.completedPurchase || purchase?.phase === "closing-pool" || purchase?.phase === "close-unknown" || allVerified) {
        const followed = await readLocal();
        if (followed) return followed;
      }
      if (snapshot.failure === "insufficient-funds") {
        throw sandboxError("apps_launch_unavailable", "钱包可用余额不足，无法购买启动资源");
      }
      if (snapshot.failure === "funding-unknown") {
        throw sandboxError("apps_launch_unavailable", "启动资源采购结果待核对，请在钱包购买历史中查看");
      }
      if (snapshot.taskEndReason === "cancelled" || purchase?.phase === "cancelled") {
        throw Object.assign(new Error("启动资源采购已取消"), { name: "AbortError" });
      }
      if (snapshot.failure === "purchase-interrupted" || snapshot.taskEndReason === "failed") {
        throw sandboxError("apps_launch_unavailable", "启动资源采购失败");
      }
      purchaseRequested ||= snapshot.downloadReadOnly === true || !!purchase;
      if (!purchaseRequested) {
        const quote = snapshot.quotes.find((offer) => {
          try { return BigInt(offer.fullBlockPriceSatoshis) <= walletMax; } catch { return false; }
        });
        if (quote) {
          snapshot = await content.purchase(seedHashHex, quote, signal);
          purchaseRequested = true;
          continue;
        }
        if (snapshot.quotes.length > 0) {
          throw sandboxError("apps_launch_unavailable", "启动资源报价超过钱包单块价格上限");
        }
        if (Date.now() >= deadline) {
          throw sandboxError("apps_launch_no_seller", `启动资源无可用卖家：${seedHashHex}`);
        }
      }
      if (Date.now() >= deadline) {
        throw sandboxError("apps_launch_unavailable", "获取启动资源超时");
      }
      await sleep(500, signal);
      const taskId = snapshot.taskId ?? snapshot.existingPurchaseSessionId ?? snapshot.completedPurchase?.taskId;
      snapshot = content.snapshot ? await content.snapshot(seedHashHex, signal, taskId) : await content.discover(seedHashHex, signal);
    }
  }

  /**
   * 准备并启动 Files 沙箱实例（钱包 UI 与 SDK apps.launch 共用）：
   * 验单 → 版本下限 → 实例原子认领 → 完整获取并校验全部启动资源 →
   * 在所属钱包窗口建立 iframe 并经端口顺序交付 → 全部齐全才允许执行。
   * 已运行/准备中实例只聚焦或共享同一次准备，不重放业务。
   */
  async prepareSandboxLaunch(input: {
    manifestRaw?: Uint8Array;
    manifestSeedHashHex?: string;
    callerSource?: unknown;
    owner?: string;
    signal?: AbortSignal;
  }): Promise<{ status: "launched" | "focused"; appPublicKeyHex: string; manifestSeedHashHex: string }> {
    if (this.disposed || this.deps.runtimeSignal?.aborted) throw sandboxError("apps_launch_unavailable", "Application host stopped");
    if (this.deps.walletState.snapshot().status !== "unlocked") throw sandboxError("apps_launch_unavailable", "Wallet is locked");
    if (!this.canCreateConnections()) throw sandboxError("apps_launch_unavailable", "Connect host is not ready");
    const signal = input.signal ?? this.deps.runtimeSignal;
    const identity = this.currentIdentityForLaunch();
    if (!identity || !this.repo.getLaunchRecord || !this.repo.upsertLaunchRecord) throw sandboxError("apps_launch_unavailable", "Launch record storage unavailable");
    let manifestRaw = input.manifestRaw;
    if (!manifestRaw && input.manifestSeedHashHex) {
      // 历史重开先核对钱包保存的应用单原文，再查本地仓（fetch 内部先本地后采购）。
      const wanted = input.manifestSeedHashHex.toLowerCase();
      const saved = await this.findSavedManifest(wanted, identity);
      if (saved) manifestRaw = saved;
    }
    if (!manifestRaw) {
      if (!input.manifestSeedHashHex) throw sandboxError("apps_launch_invalid_manifest", "manifest is required");
      manifestRaw = await this.fetchSandboxFileBytes(input.manifestSeedHashHex.toLowerCase(), signal);
    }
    let manifest: AppManifest;
    let seedHashHex: string;
    try {
      manifest = parseAppManifest(manifestRaw);
      seedHashHex = manifestSeedHashHex(manifestRaw);
    } catch {
      throw sandboxError("apps_launch_invalid_manifest", "应用单验签或格式校验失败");
    }
    if (input.manifestSeedHashHex && seedHashHex !== input.manifestSeedHashHex.toLowerCase()) {
      throw sandboxError("apps_launch_invalid_manifest", "应用单 Seed Hash 与引用不一致");
    }
    const appHex = bytesToHex(manifest.appPublicKey);
    // 版本下限（必需依赖：读不到记录时不放行）
    const floorKey = launchRecordKey(identity.network, identity.walletPublicKeyHex, appHex);
    let floorRecord: LaunchRecord | null = null;
    try {
      floorRecord = await this.repo.getLaunchRecord(floorKey);
    } catch {
      throw sandboxError("apps_launch_unavailable", "Launch record storage unavailable");
    }
    if (floorRecord?.floorVersion) {
      let below = true;
      try { below = compareAppVersions(manifest.appVersion, floorRecord.floorVersion) < 0; } catch { below = true; }
      if (below) throw sandboxError("app_version_downgrade", "应用版本低于本地已成功使用过的最低版本，已拒绝启动");
    }
    // 实例认领必须同步完成：查找与登记之间不做异步操作。
    const existingId = this.sandboxByApp.get(appHex);
    if (existingId) {
      const existing = this.sandboxInstances.get(existingId);
      if (existing) {
        await existing.ready;
        const view = existing.sourceWindow ? this.views.get(existing.sourceWindow) : undefined;
        try { view?.focus(); } catch { /* 视图已关则由其 onClose 清理实例 */ }
        return { status: "focused", appPublicKeyHex: appHex, manifestSeedHashHex: existing.manifestSeedHashHex };
      }
      this.sandboxByApp.delete(appHex);
    }
    // 同公钥占用：URL 已认证运行时拒绝 Files（验单后、取件前），不产生启动资源 GET 之外的浪费。
    {
      const claimedBy = this.urlLoginClaims.get(appHex);
      const claimConnection = claimedBy ? this.connections.get(claimedBy) : undefined;
      if (claimConnection && !claimConnection.closedAt && !claimConnection.source.closed) {
        throw sandboxError("apps_launch_conflict", "已有相同应用在运行，请先关闭后再试。");
      }
      for (const connection of this.connections.values()) {
        if (connection.closedAt || connection.source.closed || connection.sandboxInstanceId) continue;
        if (connection.applicationKey?.toLowerCase() === appHex && connection.service.hasApplicationAuthorization()) {
          throw sandboxError("apps_launch_conflict", "已有相同应用在运行，请先关闭后再试。");
        }
      }
    }
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    ready.catch(() => undefined);
    let resolveEntry!: () => void;
    let rejectEntry!: (error: unknown) => void;
    const entryReady = new Promise<void>((resolve, reject) => { resolveEntry = resolve; rejectEntry = reject; });
    entryReady.catch(() => undefined);
    const instance: SandboxInstance = {
      id: crypto.randomUUID(),
      appHex,
      manifestRaw,
      manifest,
      manifestSeedHashHex: seedHashHex,
      state: "preparing",
      ready,
      resolveReady,
      rejectReady,
      entryReady,
      resolveEntry,
      rejectEntry,
      entrySignalled: false,
    };
    this.sandboxInstances.set(instance.id, instance);
    this.sandboxByApp.set(appHex, instance.id);
    const bridge = this.deps.sandboxBridge;
    try {
      // 唯一哈希资源与总大小预算（执行前拒绝超限）；期望列表保留全部签名 MIME。
      const unique = new Map<string, { mime: string; size: number; record: AppManifest["resources"][number] }>();
      for (const record of manifest.resources) {
        const hash = bytesToHex(sha256(record.seed));
        if (!unique.has(hash)) unique.set(hash, { mime: record.mime, size: record.size, record });
      }
      let total = 0;
      for (const item of unique.values()) {
        total += item.size;
        if (total > SANDBOX_MAX_BUNDLE_BYTES) throw sandboxError("apps_launch_unavailable", "启动资源包超过 128 MiB 运行时限制");
      }
      const fetched = new Map<string, Uint8Array>();
      for (const [hash, item] of unique) {
        signal?.throwIfAborted();
        const bytes = await this.fetchSandboxFileBytes(hash, signal);
        try { verifyResourceBytes(item.record, bytes); }
        catch { throw sandboxError("apps_launch_invalid_manifest", `启动资源校验失败：${hash}`); }
        fetched.set(hash, bytes);
      }
      const owner = input.owner ?? (input.callerSource !== undefined ? bridge?.ownerForSource(input.callerSource) : undefined);
      if (!owner || !bridge) throw sandboxError("apps_launch_unavailable", "没有可用的钱包窗口承载沙箱");
      instance.owner = owner;
      // 交接前持久化候选状态；崩溃后 pending 与当前入口并存，不推进下限。
      await this.persistSandboxPending(instance, identity, floorRecord);
      // 执行前复核版本下限：取件期间更高版本成功后不得继续执行旧版本。
      let latestFloor: LaunchRecord | null = null;
      try {
        latestFloor = await this.repo.getLaunchRecord(floorKey);
      } catch {
        throw sandboxError("apps_launch_unavailable", "Launch record storage unavailable");
      }
      if (latestFloor?.floorVersion) {
        let below = true;
        try { below = compareAppVersions(manifest.appVersion, latestFloor.floorVersion) < 0; } catch { below = true; }
        if (below) throw sandboxError("app_version_downgrade", "应用版本低于本地已成功使用过的最低版本，已拒绝启动");
      }
      const entryHash = bytesToHex(manifest.entry);
      const cfg = {
        token: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
        generation: instance.id,
        entrySeedHashHex: entryHash,
        expected: manifest.resources.map((record) => ({ seedHashHex: bytesToHex(sha256(record.seed)), mime: record.mime, size: record.size })),
      };
      const opened = await bridge.openSandbox(owner, { instanceId: instance.id, title: manifest.name, aud: `keymaster-app:${appHex}`, cfg });
      instance.sourceId = opened.sourceId;
      bridge.startSandbox(owner, { sourceId: opened.sourceId, instanceId: instance.id });
      for (const [hash, item] of unique) {
        signal?.throwIfAborted();
        const bytes = fetched.get(hash)!;
        const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        await bridge.sendSandboxFile(owner, { sourceId: opened.sourceId, instanceId: instance.id, seedHashHex: hash, mime: item.mime, bytes: copy });
      }
      instance.state = "assembling";
      // 等待入口实际运行信号（垫片经业务端口发出），超时或错误即失败清理。
      await Promise.race([
        instance.entryReady,
        sleep(60_000, signal).then(() => { throw sandboxError("apps_launch_unavailable", "沙箱入口未在时限内运行"); }),
      ]);
      // 运行成功后原子提交：应用单原文、当前入口与版本下限；失败不返回成功。
      await this.commitSandboxLaunch(instance, identity);
      instance.state = "running";
      instance.resolveReady();
      this.emit();
      return { status: "launched", appPublicKeyHex: appHex, manifestSeedHashHex: seedHashHex };
    } catch (error) {
      this.abortSandboxInstance(instance.id, error);
      throw error;
    }
  }

  /** 按应用单 Seed Hash 查钱包保存的完整原文（仅当前钱包/网络）。 */
  private async findSavedManifest(seedHashHex: string, identity: { network: "main" | "test"; walletPublicKeyHex: string }): Promise<Uint8Array | undefined> {
    if (!this.repo.listLaunchRecords || !this.repo.getLaunchManifest) return undefined;
    const cached = this.launchManifestCache;
    for (const record of this.launchRecordsCache.values()) {
      if (record.network === identity.network && record.walletPublicKeyHex.toLowerCase() === identity.walletPublicKeyHex && record.files?.manifestSeedHashHex === seedHashHex) {
        const raw = cached.get(record.appPublicKeyHex.toLowerCase()) ?? await this.repo.getLaunchManifest(launchRecordKey(identity.network, identity.walletPublicKeyHex, record.appPublicKeyHex));
        if (raw) return raw;
      }
    }
    const listed = await this.repo.listLaunchRecords(identity.network).catch(() => []);
    for (const record of listed) {
      if (record.walletPublicKeyHex.toLowerCase() !== identity.walletPublicKeyHex || record.files?.manifestSeedHashHex !== seedHashHex) continue;
      const raw = await this.repo.getLaunchManifest(launchRecordKey(identity.network, identity.walletPublicKeyHex, record.appPublicKeyHex));
      if (raw) return raw;
    }
    return undefined;
  }

  /** 交接前持久化候选引用（不推进下限与频次）。 */
  private async persistSandboxPending(instance: SandboxInstance, identity: { network: "main" | "test"; walletPublicKeyHex: string }, existing: LaunchRecord | null): Promise<void> {
    if (this.repo.recordLaunchPending) {
      const record = await this.repo.recordLaunchPending({
        network: identity.network,
        walletPublicKeyHex: identity.walletPublicKeyHex,
        appPublicKeyHex: instance.appHex,
        pending: { manifestSeedHashHex: instance.manifestSeedHashHex, version: instance.manifest.appVersion, channel: "files", at: Date.now() },
      });
      const key = launchRecordKey(identity.network, identity.walletPublicKeyHex, instance.appHex);
      this.launchRecordsCache.set(key, record);
      return;
    }
    const display = { name: instance.manifest.name, description: instance.manifest.description, icon: "" };
    const record: LaunchRecord = {
      appPublicKeyHex: instance.appHex,
      network: identity.network,
      walletPublicKeyHex: identity.walletPublicKeyHex,
      ...(existing?.currentVersion ? { currentVersion: existing.currentVersion } : {}),
      floorVersion: existing?.floorVersion ?? "",
      ...(existing?.lastChannel ? { lastChannel: existing.lastChannel } : {}),
      ...(existing?.removed ? {} : existing?.url ? { url: existing.url } : {}),
      ...(existing?.removed ? {} : existing?.files ? { files: existing.files } : {}),
      successCount: existing?.removed ? 0 : (existing?.successCount ?? 0),
      lastSuccessAt: existing?.lastSuccessAt ?? 0,
      ...(existing?.lastCommitInstanceId ? { lastCommitInstanceId: existing.lastCommitInstanceId } : {}),
      pending: { manifestSeedHashHex: instance.manifestSeedHashHex, version: instance.manifest.appVersion, channel: "files", at: Date.now() },
    };
    void display;
    await this.repo.upsertLaunchRecord!(record);
    const key = launchRecordKey(identity.network, identity.walletPublicKeyHex, instance.appHex);
    this.launchRecordsCache.set(key, record);
  }

  /** 入口运行后提交：委托仓储原子事务（应用单原文 + 当前入口 + 版本下限 + 清候选）。 */
  private async commitSandboxLaunch(instance: SandboxInstance, identity: { network: "main" | "test"; walletPublicKeyHex: string }): Promise<void> {
    const display = { name: instance.manifest.name, description: instance.manifest.description, icon: "" };
    if (this.repo.commitSuccessfulLaunch) {
      await this.repo.commitSuccessfulLaunch({
        network: identity.network,
        walletPublicKeyHex: identity.walletPublicKeyHex,
        appPublicKeyHex: instance.appHex,
        version: instance.manifest.appVersion,
        channel: "files",
        files: { manifestSeedHashHex: instance.manifestSeedHashHex, display },
        manifest: instance.manifestRaw,
        instanceId: instance.id,
      });
    } else {
      // 无原子入口的仓储替身回退两步写（生产仓储恒提供原子入口）。
      const key = launchRecordKey(identity.network, identity.walletPublicKeyHex, instance.appHex);
      const existing = await this.repo.getLaunchRecord!(key);
      if (this.repo.putLaunchManifest) await this.repo.putLaunchManifest(key, instance.appHex, instance.manifestRaw);
      await this.repo.upsertLaunchRecord!({
        appPublicKeyHex: instance.appHex,
        network: identity.network,
        walletPublicKeyHex: identity.walletPublicKeyHex,
        currentVersion: instance.manifest.appVersion,
        floorVersion: existing?.floorVersion && compareAppVersions(existing.floorVersion, instance.manifest.appVersion) > 0 ? existing.floorVersion : instance.manifest.appVersion,
        lastChannel: "files",
        ...(existing?.url ? { url: existing.url } : {}),
        files: { manifestSeedHashHex: instance.manifestSeedHashHex, display },
        successCount: (existing?.lastCommitInstanceId === instance.id ? (existing?.successCount ?? 0) : ((existing?.removed ? 0 : (existing?.successCount ?? 0)) + 1)),
        lastSuccessAt: Date.now(),
        lastCommitInstanceId: instance.id,
      });
    }
    const key = launchRecordKey(identity.network, identity.walletPublicKeyHex, instance.appHex);
    const stored = await this.repo.getLaunchRecord!(key).catch(() => null);
    if (stored) this.launchRecordsCache.set(key, stored);
    this.launchManifestCache.set(instance.appHex, instance.manifestRaw);
  }

  /** 业务端口已绑定（窗口侧收到承载页转交的端口）：标记装配中，等待入口运行信号。 */
  attachSandboxBusiness(instanceId: string): void {
    const instance = this.sandboxInstances.get(instanceId);
    if (!instance) return;
    if (instance.state === "preparing") instance.state = "assembling";
    this.emit();
  }

  /** 入口实际运行信号到达（垫片经业务端口发出）。 */
  completeSandboxEntry(instanceId: string): void {
    const instance = this.sandboxInstances.get(instanceId);
    if (!instance || instance.entrySignalled) return;
    instance.entrySignalled = true;
    instance.resolveEntry();
  }

  /** 入口运行失败信号到达。 */
  failSandboxEntry(instanceId: string, message: string): void {
    const instance = this.sandboxInstances.get(instanceId);
    if (!instance || instance.entrySignalled) return;
    instance.entrySignalled = true;
    instance.rejectEntry(sandboxError("apps_launch_unavailable", message || "沙箱入口运行失败"));
  }

  /** 窗口侧沙箱 iframe 就绪登记：建立占位连接（尚未登录不授予业务权）。 */
  registerSandboxSource(source: Window, view: ApplicationView, instanceId: string, sourceId: string): void {
    const instance = this.sandboxInstances.get(instanceId);
    if (!instance || this.disposed) return;
    instance.sourceWindow = source;
    instance.sourceId = sourceId;
    this.views.set(source, view);
    this.createSandboxConnection(instance, source);
  }

  private createSandboxConnection(instance: SandboxInstance, source: Window): void {
    try {
      const connection = this.createConnection(source, "sandbox", {
        instanceId: instance.id,
        appPublicKeyHex: instance.appHex,
        appVersion: instance.manifest.appVersion,
        name: instance.manifest.name,
        description: instance.manifest.description,
        manifestSeedHashHex: instance.manifestSeedHashHex,
        manifestRaw: instance.manifestRaw,
      });
      connection.expectedAppPublicKeyHex = instance.appHex;
      connection.sandboxInstanceId = instance.id;
      connection.launchUrl = `keymaster-app:${instance.appHex}`;
    } catch (error) {
      traceDev("connect.sandbox", "register.failed", () => ({ error }));
    }
    this.emit();
  }

  markSandboxAssembled(instanceId: string): void {
    this.completeSandboxEntry(instanceId);
  }

  abortSandboxInstance(instanceId: string, cause?: unknown): void {
    const instance = this.sandboxInstances.get(instanceId);
    if (!instance) return;
    this.sandboxInstances.delete(instanceId);
    if (this.sandboxByApp.get(instance.appHex) === instanceId) this.sandboxByApp.delete(instance.appHex);
    if (!instance.entrySignalled) {
      instance.entrySignalled = true;
      instance.rejectEntry(cause instanceof Error ? cause : sandboxError("apps_launch_unavailable", "Sandbox instance aborted"));
    }
    if (instance.state !== "running") instance.rejectReady(cause instanceof Error ? cause : sandboxError("apps_launch_unavailable", "Sandbox instance aborted"));
    if (instance.owner && instance.sourceId && this.deps.sandboxBridge) {
      try { this.deps.sandboxBridge.closeSandbox(instance.owner, { sourceId: instance.sourceId, instanceId }); } catch { /* 窗口已退出 */ }
    }
    if (instance.sourceWindow) this.closeView(instance.sourceWindow);
  }

  closeView(source: Window): void {
    const sandbox = [...this.sandboxInstances.values()].find((item) => item.sourceWindow === source);
    if (sandbox) this.abortSandboxInstance(sandbox.id);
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
    const application: ConnectedApplication = { key, origin, ...(publication ? { publication } : {}), ...(verifiedUrl ? { verifiedUrl } : {}), ...(display ? { display } : {}), name: display?.name ?? (() => { try { return new URL(origin).host; } catch { return origin; } })(), updatedAt: Date.now() };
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
    // 登录成功后启动记录已由服务层写入；刷新内存投影供启动器展示。
    void this.refreshLaunchRecords();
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
      // 退出 Connect 不会卸载 Files 文档。重新登录仍使用原实例的身份和端口。
      if (view?.origin === "null") {
        const instance = [...this.sandboxInstances.values()].find(item => item.sourceWindow === sourceWindow);
        if (!instance) return;
        this.createSandboxConnection(instance, sourceWindow);
      } else {
        this.createConnection(sourceWindow, view ? "appView" : "connect");
      }
    }
    for (const connection of this.connections.values()) {
      if (connection.closedAt || connection.source !== event.source) continue;
      const application = this.applications.get(connection.applicationKey);
      // 沙箱连接的会话 origin 是逻辑 aud，浏览器来源恒为不透明 "null"，不做等值比较。
      if (!connection.sandboxInstanceId && connection.origin && connection.origin !== event.origin) return;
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
    for (const [hex, owner] of this.urlLoginClaims) if (owner === connection.id) this.urlLoginClaims.delete(hex);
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
