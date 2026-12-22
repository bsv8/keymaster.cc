import { withBudgetLease } from "../applicationPermissions.js";
import { ownSqliteDatabase } from "@keymaster/runtime/storage";
import { SETTINGS_SERVICE_CAPABILITY } from "@keymaster/contracts";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "../public/worker.js";
import { bindConnectChannel, bindChainHeight } from "./channel.js";
import { openDomainDirectory } from "../storage/protocolStorageRepository.js";
import { discoverDomainService, DomainQueryError, DomainSettingsError } from "../domain.js";
import { BITFS_CONNECT_SERVICE_CAPABILITY, MSFILE_CONNECT_FILES_CAPABILITY, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, VAULT_WORKER_CRYPTO_CAPABILITY, P2PKH_WORKER_TRANSFER_CAPABILITY, MSFILE_SERVICE_CAPABILITY, CONNECT_APP_SOURCE_BATCH_CAPABILITY, traceDev, requireUnlockedWalletIdentity, type P2pkhProtocolAdapter, type PluginContext, type ApplicationView, type LaunchAppViewInput, type VaultWalletState } from "@keymaster/contracts";
import type { HandlerCallContext } from "webloom-framework";
import { CONNECT_PRIVATE_COMMAND, CONNECT_PRIVATE_EVENTS, type ConnectWorkerSnapshot, type ConnectWorkerEvent, type ConnectWorkerCommand } from "../connectWorkerContract.js";
import { ApplicationConnectionHost } from "../applicationConnectionHost.js";
import { createConnectService, type ConnectServiceDeps, type ConnectExecutionLease } from "../connectService.js";
import { configureConnectStorageRepository } from "../coordinator.js";
import { createAppDirectoryService } from "../catalog.js";
interface Source {
 id: string; owner: string; closed: boolean; origin?: string;
 window: Window; view?: ApplicationView;
}
interface Sink { push(event: ConnectWorkerEvent): void; stop(): void }
interface ConnectWorkerPorts {
 authorize(call: HandlerCallContext): string;
 runChainBroadcast: NonNullable<ConnectServiceDeps["runChainBroadcast"]>;
 closeWallet(reason: "connect-logout"): Promise<void>;
}
/** One authority per wallet Worker instance; no business state is owned by a Window relay. */
export default function createConnectWorkerPlugin(ports: ConnectWorkerPorts) {
 return assemblePlugin(contract, "shared-worker", async ctx => {
  const wallet = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
  const cryptoProvider = ctx.capability(VAULT_WORKER_CRYPTO_CAPABILITY);
  const database = await ownSqliteDatabase(ctx.consumer, ctx.scope);
   const settingsService = ctx.capability(SETTINGS_SERVICE_CAPABILITY);
  const { repository, appDirectory } = configureConnectStorageRepository(database, settingsService, () => {
    const identity = wallet.snapshot().activeKeyIdentity;
    return identity ? { bsvNetwork: identity.bsvNetwork, publicKeyHex: identity.publicKeyHex } : undefined;
  });
  const domains = openDomainDirectory(database);
  const sources = new Map<string, Source>(), peers = new Map<string, Sink>(), decisions = new Map<string, Promise<void>>();
  const appCrypto = new Map<string, Awaited<ReturnType<typeof cryptoProvider.createActiveKeyCrypto>>>();
  const vault: ConnectServiceDeps["vault"] = {
   status: () => wallet.snapshot().status,
   getCurrentKey: async () => { const key = wallet.snapshot().activeKeyIdentity; return key ? { ...key, format: "worker" } : undefined; },
   createActiveKeyCrypto: () => cryptoProvider.createActiveKeyCrypto(),
   async createAppViewSession({sessionId}) { const handle = await cryptoProvider.createActiveKeyCrypto(); appCrypto.get(sessionId)?.dispose("replaced"); appCrypto.set(sessionId, handle); return handle; },
   disposeAppViewSession(sessionId, reason) { appCrypto.get(sessionId)?.dispose(reason); appCrypto.delete(sessionId); },
   async lock() {
     await ports.closeWallet("connect-logout");
     return { status: "ok", runGeneration: wallet.snapshot().runGeneration };
   },
  };
  const getTransfer = async () => { const provider = ctx.optionalCapability(P2PKH_WORKER_TRANSFER_CAPABILITY); if (!provider) throw new Error("P2PKH Worker unavailable"); return provider.getService(); };
  const adapter: P2pkhProtocolAdapter = {
   // This local Worker provider returns the actual product preview, never a Window-supplied preview DTO.
   prepareTransfer: async input => await (await getTransfer()).prepareTransfer(input) as Awaited<ReturnType<P2pkhProtocolAdapter["prepareTransfer"]>>,
   submitTransfer: async (input, options) => (await getTransfer()).submitTransfer(input, options),
   retryPayment: async paymentId => (await getTransfer()).retryPayment!(paymentId),
   cancelTransfer: async previewId => (await getTransfer()).cancelTransfer!(previewId),
   getPaymentStatus: async input => (await getTransfer()).getPaymentStatus(input),
  };
  let executionTail: Promise<void> = Promise.resolve();
  const acquireExecution = async () => {
    let release!: () => void;
    const slot = new Promise<void>(resolve => { release = resolve; });
    const previous = executionTail; executionTail = previous.then(() => slot);
    await previous;
    try { ctx.scope.assertActive(); } catch (error) { release(); throw error; }
    return release;
  };
  const runConnectRequest = async (execute: (lease: ConnectExecutionLease) => Promise<void>) => {
    let release = await acquireExecution(), held = true;
    const lease: ConnectExecutionLease = { async waitForUser<T>(wait: () => Promise<T>): Promise<T> {
      release(); held = false;
      let result: T | undefined, failure: unknown, failed = false;
      try { result = await wait(); } catch (error) { failure = error; failed = true; }
      release = await acquireExecution(); held = true;
      if (failed) throw failure;
      return result as T;
    } };
    try { await execute(lease); } finally { if (held) release(); }
  };
  const sandboxOpenPending = new Map<string, { owner: string; resolve: (value: { sourceId: string }) => void; reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  const sandboxAckPending = new Map<string, { owner: string; resolve: () => void; reject: (error: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  const sandboxBridge: NonNullable<ConnectServiceDeps["sandboxBridge"]> = {
    ownerForSource(source) {
      for (const item of sources.values()) if (item.window === source) return item.owner;
      return undefined;
    },
    openSandbox(owner, request) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { sandboxOpenPending.delete(request.instanceId); reject(new Error("Sandbox window did not register")); }, 60_000);
        sandboxOpenPending.set(request.instanceId, { owner, resolve, reject, timer });
        try { send(owner, { type: "sandbox-open", instanceId: request.instanceId, title: request.title, aud: request.aud, cfg: request.cfg }); }
        catch (error) { clearTimeout(timer); sandboxOpenPending.delete(request.instanceId); reject(error); }
      });
    },
    startSandbox(owner, request) { send(owner, { type: "sandbox-start", sourceId: request.sourceId, instanceId: request.instanceId }); },
    sendSandboxFile(owner, request) {
      const key = `${request.instanceId}:${request.seedHashHex}`;
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { sandboxAckPending.delete(key); reject(new Error("Sandbox file delivery timed out")); }, 60_000);
        sandboxAckPending.set(key, { owner, resolve, reject, timer });
        try { send(owner, { type: "sandbox-file", sourceId: request.sourceId, instanceId: request.instanceId, seedHashHex: request.seedHashHex, mime: request.mime, bytes: request.bytes }); }
        catch (error) { clearTimeout(timer); sandboxAckPending.delete(key); reject(error); }
      });
    },
    closeSandbox(owner, request) { try { send(owner, { type: "sandbox-close", sourceId: request.sourceId, instanceId: request.instanceId }); } catch { /* 窗口已退出 */ } },
  };
  const deps: ConnectServiceDeps = { vault, walletState: wallet, storageRepository: repository, settings: settingsService, domains, walletOrigin: globalThis.location.origin, runConnectRequest, runtimeSignal: ctx.scope.signal, hostedApplication: true, runChainBroadcast: ports.runChainBroadcast, getP2pkhService: () => adapter, sandboxBridge,
    chainHeight: bindChainHeight(ctx), getChain: () => ctx.optionalCapability(WOC_CAPABILITY),
    getChainBroadcast: () => ctx.optionalCapability(WOC_WORKER_BROADCAST_CAPABILITY), getMsfileService: () => ctx.optionalCapability(MSFILE_SERVICE_CAPABILITY), getMsfileFiles: () => ctx.optionalCapability(MSFILE_CONNECT_FILES_CAPABILITY),
    getBitfsService: () => ctx.optionalCapability(BITFS_CONNECT_SERVICE_CAPABILITY), connectChannelRuntime: bindConnectChannel(ctx) };
  const host = new ApplicationConnectionHost(deps, repository, settingsService);
  await host.initialize();
  const directory = createAppDirectoryService({ repository: appDirectory, assertActive: () => ctx.scope.assertActive(), hasUsage(key) { const s = host.snapshot(); return !s.historyAvailable || !!s.error || s.applications.some(a => a.key === key) || s.events.some(e => e.applicationKey === key) || s.commands.some(c => c.applicationKey === key); }, forgetApp: (key, commit) => host.forgetApplication(key, commit) });
  // 建连结果只用于连接与使用记录，不写入发布资料。新的已验证连接可恢复管理资格。
  deps.applicationConnected = async (key) => { if (directory.getSnapshot().deletedKeys.includes(key)) await directory.restoreApp(key); };
  // 受限批次写入：仅允许声明依赖并获得授权的来源插件（Market）调用。
  const sourceBatch = bindApi(CONNECT_APP_SOURCE_BATCH_CAPABILITY, { applyChanges: (changes) => directory.applyBatch(changes) });
  let revision = 0, disposed = false;
  function snapshot(): ConnectWorkerSnapshot {
   const state = host.snapshot();
   return { revision, applications: { ...state, connections: state.connections.map(c => ({ id: c.id, applicationKey: c.applicationKey, createdAt: c.createdAt, ...(c.closedAt ? {closedAt:c.closedAt}:{}), launchUrl: (c as {launchUrl?:string}).launchUrl, expectedAppPublicKeyHex: (c as {expectedAppPublicKeyHex?:string}).expectedAppPublicKeyHex, feed: c.service.feedSnapshot(), auth: c.service.connectAuthSnapshot(), deadlines: Object.fromEntries(c.service.feedSnapshot().commands.map(command => [command.id, c.service.confirmDeadlineMs(command.id)])) })) }, directory: directory.getSnapshot(), opening: host.applicationOpenModeSnapshot(), tools: host.aiTools.list(), launchRecords: host.launchRecordViews() };
  }
  function emit() { if (disposed) return; revision++; const event: ConnectWorkerEvent = {type:"state", snapshot:snapshot()}; for (const sink of peers.values()) sink.push(event); }
  const offHost = host.subscribe(emit), offDirectory = directory.subscribe(emit);
  const send = (owner: string, event: ConnectWorkerEvent) => { const sink = peers.get(owner); if (!sink) throw new Error("App relay is disconnected"); sink.push(event); };
  const sourceKey = (owner:string,id:string) => JSON.stringify([owner,id]);
  function ownSource(owner:string,id:string): Source { const source=sources.get(sourceKey(owner,id)); if(!source||source.closed)throw new Error("App source expired"); return source; }
  function registerSource(owner:string,id:string): Source {
   if (!id || id.length > 160) throw new Error("Invalid App source");
   const key=sourceKey(owner,id); if(sources.has(key))throw new Error("App source already registered");
   const source: Source={id,owner,closed:false,window:undefined!};
   source.window={get closed(){return source.closed},postMessage(message:unknown,origin:string){if(source.closed)throw new Error("App source closed");send(owner,{type:"post",sourceId:id,origin,message})},focus(){send(owner,{type:"view",sourceId:id,action:"focus"})}} as unknown as Window;
   sources.set(key,source);return source;
  }
  function closeSource(source:Source) { if(source.closed)return; source.closed=true; host.closeView(source.window); sources.delete(sourceKey(source.owner,source.id)); }
  function closePeer(owner:string) { peers.get(owner)?.stop(); peers.delete(owner); for(const source of [...sources.values()])if(source.owner===owner)closeSource(source); for(const [id,pending] of [...sandboxOpenPending])if(pending.owner===owner){clearTimeout(pending.timer);sandboxOpenPending.delete(id);pending.reject(new Error("Sandbox window disconnected"));} for(const [key,pending] of [...sandboxAckPending])if(pending.owner===owner){clearTimeout(pending.timer);sandboxAckPending.delete(key);pending.reject(new Error("Sandbox window disconnected"));} }
  void directory.list().catch(error=>traceDev("connect.worker","directory.failed",()=>({error})));
  let controlTail:Promise<void>=Promise.resolve();
  const serial=<T>(run:()=>Promise<T>|T):Promise<T>=>{const work=controlTail.then(()=>{ctx.scope.assertActive();return run()});controlTail=work.then(()=>{},()=>{});return work;};
  async function launch(owner:string,id:string,input:LaunchAppViewInput) {
   const source=ownSource(owner,id); source.origin=input.appOrigin;
   const view:ApplicationView={id,source:source.window,origin:input.appOrigin,mode:host.applicationOpenMode(),title:new URL(input.appOrigin).host,get closed(){return source.closed},navigate:url=>send(owner,{type:"view",sourceId:id,action:"navigate",url}),focus:()=>send(owner,{type:"view",sourceId:id,action:"focus"}),close:()=>{send(owner,{type:"view",sourceId:id,action:"close"});closeSource(source)}};
   source.view=view;
   const service=createConnectService({...deps,resolveOpener:()=>null,getApplicationOpenMode:()=>host.applicationOpenMode(),reserveApplicationView:()=>view,acceptApplicationLaunch:(payload,window,v)=>host.acceptLaunch(payload,window,v),closeApplicationView:window=>host.closeView(window),sandboxLaunch:(launchInput: { manifestRaw?: Uint8Array; manifestSeedHashHex?: string; callerAppPublicKeyHex?: string; signal?: AbortSignal }) => host.prepareSandboxLaunch({ callerSource: source.window, ...launchInput })});
   try { const result=await service.launchAppView(input); if(result.reused){view.close()} return result; } finally { service.dispose(); }
  }
  interface DecisionOutcome { value: { accepted?: true; alreadyProcessed?: true }; work?: Promise<void> }
  function claimDecision(command: Extract<ConnectWorkerCommand, { type: "decide" }>): DecisionOutcome {
   const connection = host.snapshot().connections.find(c => c.id === command.connectionId && !c.closedAt);
   if (!connection) throw new Error("Connection expired");
   const record = connection.service.feedSnapshot().commands.find(c => c.id === command.recordId);
   if (!record) throw new Error("Unknown request");
   const cancellable = record.phase === "confirming" || record.phase === "waiting_unlock_manual";
   const valid = command.decision === "reject" ? cancellable : record.phase === "confirming";
   // Only pending approval accepts a decision; approved requests cannot be cancelled.
   const key = `${record.id}:${record.phase}:${record.approvalRevision ?? 0}`;
   const existing = decisions.get(key);
   if (existing || !valid || command.expectedPhase !== record.phase) return { value: { alreadyProcessed: true }, work: existing };
   // 决定绑定：批准必须携带当前轮次；付款同时绑定额度修订、计划摘要与重置资格。
   const bindingStale = command.decision === "approve" && (
     command.approvalRevision === undefined || command.approvalRevision !== (record.approvalRevision ?? 0) ||
     (record.paymentPreview !== undefined && command.planDigest !== undefined && command.planDigest !== record.paymentPreview.planDigest) ||
     ((command.approval ?? "approve") === "approve-reset-cumulative" && !record.paymentBudget?.allowReset)
   );
   const rejectStale = command.decision === "reject" && command.approvalRevision !== undefined && command.approvalRevision !== (record.approvalRevision ?? 0);
   if (bindingStale || rejectStale) return { value: { alreadyProcessed: true }, work: existing };
   if (command.decision !== "reject" && wallet.snapshot().screenMasked) throw new Error("Unlock the wallet before approving");
   const work = Promise.resolve().then(() => command.decision === "reject"
    ? connection.service.rejectByUser(record.id, command.expectedPhase, command.approvalRevision)
    : command.decision === "login" ? connection.service.confirmConnectLogin(record.id)
    : connection.service.confirmByUser(record.id, command.approval ?? "approve", { approvalRevision: command.approvalRevision, settingsRevision: command.settingsRevision, globalRevision: command.globalRevision, planDigest: command.planDigest }));
   decisions.set(key, work);
   traceDev("connect.worker", "decision.claimed", () => ({ recordId: record.id, connectionId: connection.id, decision: command.decision }));
   const release = () => { if (decisions.get(key) === work) decisions.delete(key); };
   void work.then(release, error => { release(); traceDev("connect.worker", "decision.failed", () => ({ error })); emit(); });
   return { value: { accepted: true }, work };
  }
  async function execute(owner:string,command:ConnectWorkerCommand,signal:AbortSignal=ctx.scope.signal):Promise<unknown> {
   switch(command.type) {
    case "snapshot": return;
    case "register-opener": { const source=registerSource(owner,command.sourceId);host.acceptOpener(source.window);return; }
    case "message": {const source=ownSource(owner,command.sourceId);void host.handleMessage({source:source.window,origin:command.origin,data:command.data,userActivation:command.userActivation ?? null} as unknown as MessageEvent).catch(error=>traceDev("connect.worker","message.failed",()=>({error})));return;}
    case "sandbox-launch": {
     const prepared = await host.prepareSandboxLaunch({ owner, signal, ...(command.input.manifestBytes ? { manifestRaw: command.input.manifestBytes } : {}), ...(command.input.manifestSeedHashHex ? { manifestSeedHashHex: command.input.manifestSeedHashHex } : {}) });
     const key = requireUnlockedWalletIdentity(wallet.snapshot());
     return { ...prepared, networkIdentity: { bsvNetwork: key.bsvNetwork, publicKeyHex: key.publicKeyHex }, walletPublicKeyHex: key.publicKeyHex };
    }
    case "sandbox-register": {
     const source = registerSource(owner, command.sourceId);
     const view: ApplicationView = { id: command.sourceId, source: source.window, origin: "null", mode: "iframe", title: "", get closed() { return source.closed; }, navigate: () => { throw new Error("Sandbox documents are not navigable by URL"); }, focus: () => send(owner, { type: "view", sourceId: command.sourceId, action: "focus" }), close: () => { send(owner, { type: "view", sourceId: command.sourceId, action: "close" }); closeSource(source); } };
     source.view = view;
     host.registerSandboxSource(source.window, view, command.instanceId, command.sourceId);
     const pending = sandboxOpenPending.get(command.instanceId);
     if (pending) { clearTimeout(pending.timer); sandboxOpenPending.delete(command.instanceId); pending.resolve({ sourceId: command.sourceId }); }
     return;
    }
    case "sandbox-file-ack": {
     const key = `${command.instanceId}:${command.seedHashHex}`;
     const pending = sandboxAckPending.get(key);
     if (pending) { clearTimeout(pending.timer); sandboxAckPending.delete(key); pending.resolve(); }
     return;
    }
    case "sandbox-assembled": host.markSandboxAssembled(command.instanceId); return;
    case "sandbox-business-attached": host.attachSandboxBusiness(command.instanceId); return;
    case "sandbox-entry-loaded": host.completeSandboxEntry(command.instanceId); return;
    case "sandbox-entry-error": host.failSandboxEntry(command.instanceId, command.message); return;
    case "sandbox-port-message": {
     const source = ownSource(owner, command.sourceId);
     void host.handleMessage({ source: source.window, origin: "null", data: command.data, userActivation: command.userActivation ?? null } as unknown as MessageEvent).catch(error => traceDev("connect.worker", "sandbox.port.failed", () => ({ error })));
     return;
    }
    case "sandbox-abort": host.abortSandboxInstance(command.instanceId); return;
    case "launcher-remove": return host.removeLaunchCard(command.key);
    case "close-source": {const source=sources.get(sourceKey(owner,command.sourceId));if(source)closeSource(source);return;}
    case "launch": {registerSource(owner,command.sourceId);try{return await launch(owner,command.sourceId,command.input)}catch(error){const source=sources.get(sourceKey(owner,command.sourceId));if(source)closeSource(source);throw error}}
    case "decide": return claimDecision(command);
     case "authorization-settings": return host.authorizationSettings(command.key);
     case "authorization-update": return host.updateAuthorizationSettings(command.key,command.patch);
     case "authorization-reset": return host.resetAuthorizationCumulative(command.key);
     case "global-budget": return host.globalBudget();
     case "global-budget-update": return host.updateGlobalBudget(command.patch);
     case "global-budget-reset": return host.resetGlobalBudget();
    case "disconnect": return host.disconnect(command.key);
    case "focus": return host.focus(command.connectionId);
    case "activity-sessions": return host.listActivitySessions(command.key, command.cursor, command.limit);
    case "activity-operations": return host.listActivityOperations(command.key, command.sessionId, command.cursor, command.limit);
    case "activity-operation": return host.getActivityOperation(command.key, command.operationId);
    case "opening": return host.setApplicationOpenMode(command.mode);
    case "opening-reset": return host.resetApplicationOpenMode();
    case "list": await directory.list();return;
    case "favorite": return directory.toggleFavorite(command.key);
    case "select": return directory.select(command.key,command.selection);
    case "delete-app": return directory.deleteApp(command.key);
    case "domain-list": return domains.list();
    case "domain-add":
    case "domain-edit": {
     try {
      const { bsvNetwork } = requireUnlockedWalletIdentity(wallet.snapshot());
      const service = await discoverDomainService(command.service, bsvNetwork, signal);
      signal.throwIfAborted();
      ctx.scope.assertActive();
      await withBudgetLease(settingsService, async () => {
        signal.throwIfAborted();
        ctx.scope.assertActive();
        await domains.save(service, command.type === "domain-edit");
      });
      return { services: await domains.list() };
     } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof DomainQueryError || error instanceof DomainSettingsError) return { error: error.message };
      traceDev("connect.domain", "settings.save.failed", () => ({ error }));
      return { error: "无法保存域名服务" };
     }
    }
    case "domain-remove":
     await withBudgetLease(settingsService, () => domains.remove(command.id));
     return domains.list();
    case "ai-invoke": return host.aiTools.invoke(command.id,command.args as Record<string, import("@keymaster/contracts").JSONValue>,signal);
    default: throw new Error("Unknown Connect command");
   }
  }
  ctx.handlePrivate(CONNECT_PRIVATE_COMMAND,async(command,call)=>{
   const owner=ports.authorize(call); if(!peers.has(owner))throw new Error("Connect subscription is not ready");
   // sandbox-launch 等待同队列的 register、文件 ACK 和文档 load，不能占住 controlTail。
   const result = await (["sandbox-launch", "ai-invoke", "domain-add", "domain-edit"].includes(command.type) ? execute(owner, command, call.signal) : serial(() => execute(owner, command)));
   // Keep the selected promise in the response scope even after its claim is released.
   // Waiting outside controlTail leaves cancellation and other tabs' decisions available.
   let value = result;
   if (command.type === "decide") {
    const outcome = result as DecisionOutcome;
    await outcome.work;
    value = outcome.value;
   }
   return {snapshot:snapshot(),...(value===undefined?{}:{value})};
  });
  ctx.handlePrivate(CONNECT_PRIVATE_EVENTS,(_request,call)=>{
   const owner=ports.authorize(call);closePeer(owner);
   const queue:ConnectWorkerEvent[]=[];let wake:(()=>void)|undefined,closed=false,overflow=false;
   const sink:Sink={push(event){if(closed)return;if(event.type==="state"){const i=queue.findIndex(e=>e.type==="state");if(i>=0)queue.splice(i,1)}if(queue.length>=256){overflow=true;closed=true;wake?.();return}queue.push(event);wake?.()},stop(){closed=true;wake?.()}};
   peers.set(owner,sink);sink.push({type:"state",snapshot:snapshot()});
   const stop=()=>sink.stop();call.signal.addEventListener("abort",stop,{once:true});
   return(async function*(){try{while(!closed){if(queue.length){yield queue.shift()!;continue}await new Promise<void>(resolve=>{wake=resolve});wake=undefined}if(overflow)throw new Error("Connect relay overflow")}finally{call.signal.removeEventListener("abort",stop);if(peers.get(owner)===sink)closePeer(owner)}})();
  });
  traceDev("connect.worker","authority.started",()=>({instanceId:ctx.consumer.instanceId}));
  ctx.onDispose(()=>{disposed=true;offDirectory();offHost();for(const owner of [...peers.keys()])closePeer(owner);host.dispose();for(const handle of appCrypto.values())handle.dispose("worker-released");appCrypto.clear();});
  return [sourceBatch];
 }, [CONNECT_PRIVATE_COMMAND, CONNECT_PRIVATE_EVENTS]);
}
