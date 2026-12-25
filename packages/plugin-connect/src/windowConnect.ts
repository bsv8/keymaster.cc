import type { DomainService, DomainServiceInput } from "./domain.js";
import { PROTOCOL_VERSION, type ProtocolClosingMessage } from "keymaster-connect/protocol";
import { PAGE_UI_RENDERER_CAPABILITY, traceDev, type PluginContext, type ApplicationConnections, type ApplicationConnectionsSnapshot, type ApplicationAiTools, type ApplicationView, type ConnectService, type LaunchAppViewInput } from "@keymaster/contracts";
import { CONNECT_PRIVATE_COMMAND, CONNECT_PRIVATE_EVENTS, shouldApplyWorkerSnapshot, type ConnectWorkerSnapshot, type ConnectWorkerCommand, type WorkerConnectionView } from "./connectWorkerContract.js";
import { sandboxLoaderDocument, sandboxCarrierInitMessage } from "keymaster-sandbox";
import { seedOfBytes } from "app-manifest-protocol";
/** A Window has browser handles and read-only projections. Decisions and mutations go to the Worker. */
export function createWindowConnect(ctx: PluginContext) {
 function waitForEndpoints(){return new Promise<{rpc:ReturnType<typeof commandClient>;events:ReturnType<typeof eventClient>}>((resolve,reject)=>{
  let settled=false,off=()=>{};
  const finish=(error?:unknown,value?:{rpc:ReturnType<typeof commandClient>;events:ReturnType<typeof eventClient>})=>{if(settled)return;settled=true;clearTimeout(timer);clearInterval(probe);off();ctx.scope.signal.removeEventListener("abort",abort);if(error)reject(error);else resolve(value!)};
  const abort=()=>finish(new Error("Connect page scope revoked"));
  const timer=setTimeout(()=>finish(new Error("Connect Worker private endpoints did not become ready")),30_000);
  const check=()=>{try{if(stopped)throw new Error("Connect page closed");ctx.scope.assertActive();finish(undefined,{rpc:commandClient(),events:eventClient()})}catch(error){if((error as {code?:string}).code!=="capability_unavailable")finish(error)}};
  ctx.scope.signal.addEventListener("abort",abort,{once:true});
  // Private endpoint publication may precede the next public consumer notification after session reopen.
  // Probe only the local catalogue, with a bounded lifetime and no transport calls.
  const probe=setInterval(check,100);
  off=ctx.consumer.subscribe(check);check();if(settled)off();
 });}
 let ready: Promise<ReturnType<typeof commandClient>> | undefined;
 let subscription:ReturnType<ReturnType<typeof eventClient>["subscribe"]>|undefined;
 function commandClient(){return ctx.privateCapability(CONNECT_PRIVATE_COMMAND)}
 function eventClient(){return ctx.privateCapability(CONNECT_PRIVATE_EVENTS)}
 const renderer=ctx.capability(PAGE_UI_RENDERER_CAPABILITY);
 const listeners=new Set<()=>void>();
 const sources=new Map<string,{source:Window;view?:ApplicationView}>();
 const sourceIds=new Map<Window,string>(), services=new Map<string,ConnectService>();
 let state:ConnectWorkerSnapshot = {revision:-1,applications:{applications:[],connections:[],commands:[],events:[],historyAvailable:false},opening:null,tools:[],launchRecords:[]};
 let current:ApplicationConnectionsSnapshot={applications:[],connections:[],commands:[],events:[],historyAvailable:false};
 let stopped=false;
 function apply(next:ConnectWorkerSnapshot) {
  if(stopped||!shouldApplyWorkerSnapshot(state.revision,next.revision))return;
  state=next;
  current={...next.applications,launchRecords:[...next.launchRecords],connections:next.applications.connections.map(c=>({...c,service:service(c.id)}))};
  listeners.forEach(listener=>listener());
 }
 const call=async(command:ConnectWorkerCommand,signal:AbortSignal=ctx.scope.signal)=>{
  const attempt=ensureReady();
  const rpc=await attempt;
  ctx.scope.assertActive();
  const response=await rpc.call(command,{signal,timeoutMs:120_000});
  ctx.scope.assertActive();
  if (ready !== attempt) throw new Error("Connect Worker connection changed");
  apply(response.snapshot);
  return response.value;
 };
 const fire=(command:ConnectWorkerCommand)=>{void call(command).catch(error=>traceDev("connect.relay","command.failed",()=>({type:command.type,error})));};
 function connection(id:string):WorkerConnectionView {const found=state?.applications.connections.find(c=>c.id===id);if(!found)throw new Error("Connection expired");return found;}
 function service(id:string):ConnectService {
  const known=services.get(id);if(known)return known;
  // This facade contains only UI operations. It never reconstructs execution authority.
  const result={
   feedSnapshot:()=>connection(id).feed,connectAuthSnapshot:()=>connection(id).auth,
   confirmDeadlineMs:(recordId?:string)=>recordId?connection(id).deadlines[recordId]??null:null,
   confirmByUser:(recordId?:string,approval: import("@keymaster/contracts").ConnectApprovalDecision="approve",binding?: import("@keymaster/contracts").ConnectApprovalBinding)=>call({type:"decide",connectionId:id,recordId:recordId??"",decision:"approve",expectedPhase:"confirming",approval,approvalRevision:binding?.approvalRevision,settingsRevision:binding?.settingsRevision,globalRevision:binding?.globalRevision,planDigest:binding?.planDigest}).then(()=>{}),
   rejectByUser:(recordId?:string,expectedPhase:import("@keymaster/contracts").ProtocolCommandPhase="confirming",approvalRevision?:number)=>call({type:"decide",connectionId:id,recordId:recordId??"",decision:"reject",expectedPhase,approvalRevision}).then(()=>{}),
   confirmConnectLogin:(recordId:string)=>call({type:"decide",connectionId:id,recordId,decision:"login",expectedPhase:"confirming"}).then(()=>{}),
   rejectConnectRequest:(recordId:string)=>call({type:"decide",connectionId:id,recordId,decision:"reject",expectedPhase:"confirming"}).then(()=>{}),
  } as Pick<ConnectService,"feedSnapshot"|"connectAuthSnapshot"|"confirmDeadlineMs"|"confirmByUser"|"rejectByUser"|"confirmConnectLogin"|"rejectConnectRequest">;
  services.set(id,result as ConnectService);return result as ConnectService;
 }
 const sandboxSessions=new Map<string,{instanceId:string;sourceId:string;view:ReturnType<typeof renderer.openSandboxApplication>;cfg:import("keymaster-sandbox").SandboxLoaderConfig;port:MessagePort|null;businessPort:MessagePort|null;listeningSeen:boolean;startRequested:boolean;startSent:boolean;portReady:boolean;fileQueue:{seedHashHex:string;mime:string;bytes:ArrayBuffer}[]}>();
 function releaseSandbox(instanceId:string){
  const session=sandboxSessions.get(instanceId);
  if(!session)return;
  sandboxSessions.delete(instanceId);
  session.port?.close();
  session.businessPort?.close();
  sources.delete(session.sourceId);
  sourceIds.delete(session.view.source);
  return session;
 }
  // 文件端口必须等内层引导页真实就绪（sandbox-listening）后才交接；register/启动请求
  // 先到时只记状态并缓冲文件，握手完整后按序冲刷，禁止定时重发。
  function flushSandboxStart(session:typeof sandboxSessions extends Map<string,infer T>?T:never){
   if(!session.listeningSeen||!session.startRequested||session.startSent)return;
   session.startSent=true;
   const channel=new MessageChannel();
   session.port=channel.port1;
   channel.port1.onmessage=(portEvent:MessageEvent)=>{
    const message=portEvent.data as {type?:unknown;seedHashHex?:unknown}|null;
    if(message?.type==="keymaster-sandbox-file-ack"&&typeof message.seedHashHex==="string"){fire({type:"sandbox-file-ack",instanceId:session.instanceId,seedHashHex:message.seedHashHex});return;}
    if(message?.type==="keymaster-sandbox-port-ready"){session.portReady=true;flushSandboxFiles(session);}
   };
   session.view.source.postMessage({type:"sandbox-start",instanceId:session.instanceId},"*",[channel.port2]);
  }
  function flushSandboxFiles(session:typeof sandboxSessions extends Map<string,infer T>?T:never){
   if(!session.portReady||!session.port)return;
   for(const f of session.fileQueue.splice(0))session.port.postMessage({type:"keymaster-sandbox-file",seedHashHex:f.seedHashHex,mime:f.mime,bytes:f.bytes});
  }
 function receive(event:import("./connectWorkerContract.js").ConnectWorkerEvent){
  if(stopped)return;
  if(event.type==="state"){apply(event.snapshot);return;}
  if(event.type==="sandbox-open"){
   const view=renderer.openSandboxApplication({id:`sandbox:${event.instanceId}`,title:event.title,aud:event.aud,onClose(){
    const session=releaseSandbox(event.instanceId);
    if(session){fire({type:"sandbox-abort",instanceId:event.instanceId});fire({type:"close-source",sourceId:session.sourceId});}
   }});
   view.deliverSandboxDocument(sandboxCarrierInitMessage(event.instanceId, event.cfg, sandboxLoaderDocument(event.cfg)));
   const sourceId=register(view.source,view);
   sandboxSessions.set(event.instanceId,{instanceId:event.instanceId,sourceId,view,cfg:event.cfg,port:null,businessPort:null,listeningSeen:false,startRequested:false,startSent:false,portReady:false,fileQueue:[]});
   fire({type:"sandbox-register",sourceId,instanceId:event.instanceId});
   return;
  }
  if(event.type==="sandbox-start"){
    const session=sandboxSessions.get(event.instanceId);if(!session)return;
    session.startRequested=true;
    flushSandboxStart(session);
    return;
   }
   if(event.type==="sandbox-file"){
    const session=sandboxSessions.get(event.instanceId);if(!session)return;
    if(session.portReady&&session.port)session.port.postMessage({type:"keymaster-sandbox-file",seedHashHex:event.seedHashHex,mime:event.mime,bytes:event.bytes});
    else session.fileQueue.push({seedHashHex:event.seedHashHex,mime:event.mime,bytes:event.bytes});
    return;
   }
   if(event.type==="sandbox-close"){
   releaseSandbox(event.instanceId)?.view.close();
   return;
  }
  const source=sources.get(event.sourceId);if(!source)return;
  if(event.type==="post"){
   const session=[...sandboxSessions.values()].find(item=>item.sourceId===event.sourceId);
   if(session?.businessPort){try{session.businessPort.postMessage(event.message);}catch{/* 端口已失效 */}return;}
   if(!source.source.closed)source.source.postMessage(event.message,event.origin);return;}
  if(event.action==="navigate")source.view?.navigate(event.url!);
  else if(event.action==="focus"){if(source.view)source.view.focus();else source.source.focus();}
  else{source.view?.close();sources.delete(event.sourceId);sourceIds.delete(source.source);}
 }
 function unavailable(error:unknown){if(stopped)return;current={...current,historyAvailable:false,error:"Connect Worker 暂不可用。"};listeners.forEach(listener=>listener());traceDev("connect.relay","stream.failed",()=>({error}))}
 // Never hold Window setup while session.open is waiting for Window setup to finish.
 function ensureReady(): Promise<ReturnType<typeof commandClient>> {
  if (ready) return ready;
  const attempt = Promise.resolve().then(async () => {
   const { rpc, events } = await waitForEndpoints();
   if (stopped) throw new Error("Connect page closed");
   state = { ...state, revision: -1 };
   const stream = events.subscribe({}, {
    signal: ctx.scope.signal,
    onNext: event => { if (ready === attempt) receive(event); },
   });
   subscription = stream;
   void stream.closed.then(() => invalidate(new Error("Connect Worker stream closed")), invalidate);
   await stream.ready;
   const response = await rpc.call({ type: "snapshot" }, { signal: ctx.scope.signal });
   if (ready !== attempt) throw new Error("Connect Worker connection changed");
   apply(response.snapshot);
   return rpc;
  });
  function invalidate(error: unknown) {
   if (ready !== attempt) return;
   ready = undefined;
   const stream = subscription;
   subscription = undefined;
   stream?.cancel("connect-worker-unavailable");
   unavailable(error);
  }
  ready = attempt;
  void attempt.catch(invalidate);
  return attempt;
 }
 void ensureReady();
 function register(source:Window,view?:ApplicationView):string {const id=crypto.randomUUID();sources.set(id,{source,view});sourceIds.set(source,id);return id;}
 const host:ApplicationConnections={
  snapshot:()=>current,subscribe(listener){listeners.add(listener);return()=>{listeners.delete(listener)}},
  applicationOpenMode(){if(!state.opening)throw new Error("Application settings unavailable");return state.opening},
  setApplicationOpenMode:mode=>call({type:"opening",mode}).then(()=>{}),
  resetApplicationOpenMode:()=>call({type:"opening-reset"}).then(()=>{}),
  acceptOpener(source){if(!source||source.closed||sourceIds.has(source))return;if(source!==window.opener)throw new Error("Untrusted wallet opener");const id=register(source);fire({type:"register-opener",sourceId:id});},
  authorizationSettings:key=>call({type:"authorization-settings",key}) as Promise<import("@keymaster/contracts").EffectiveApplicationAuthorizationSettings>,
  updateAuthorizationSettings:(key,patch)=>call({type:"authorization-update",key,patch}) as Promise<import("@keymaster/contracts").EffectiveApplicationAuthorizationSettings>,
  resetAuthorizationCumulative:key=>call({type:"authorization-reset",key}) as Promise<import("@keymaster/contracts").EffectiveApplicationAuthorizationSettings>,
  globalBudget:()=>call({type:"global-budget"}) as Promise<import("@keymaster/contracts").GlobalPaymentBudgetSettings>,
  updateGlobalBudget:(patch)=>call({type:"global-budget-update",patch}) as Promise<import("@keymaster/contracts").GlobalPaymentBudgetSettings>,
  resetGlobalBudget:()=>call({type:"global-budget-reset"}) as Promise<import("@keymaster/contracts").GlobalPaymentBudgetSettings>,
  disconnect:key=>call({type:"disconnect",key}).then(()=>{}),
  deleteApp:async id=>{await call({type:"launcher-remove",id});},
  focus:async connectionId=>{await call({type:"focus",connectionId});},
  listActivitySessions:(key,cursor,limit)=>call({type:"activity-sessions",key,...(cursor?{cursor}:{}),...(limit?{limit}:{})}) as ReturnType<ApplicationConnections["listActivitySessions"]>,
  listActivityOperations:(key,sessionId,cursor,limit)=>call({type:"activity-operations",key,sessionId,...(cursor?{cursor}:{}),...(limit?{limit}:{})}) as ReturnType<ApplicationConnections["listActivityOperations"]>,
  getActivityOperation:(key,operationId)=>call({type:"activity-operation",key,operationId}) as ReturnType<ApplicationConnections["getActivityOperation"]>,
 };
 // 按应用键单飞：同键并发共享同一次启动结果，不同应用互不阻塞；
 // 不再用全局 launching 布尔互斥所有应用。
 const launching=new Map<string,Promise<import("@keymaster/contracts").LaunchAppViewResult>>();
 async function launchAppView(input:LaunchAppViewInput) {
  const dedupKey=input.manifestSeedHashHex?`files:${input.manifestSeedHashHex.toLowerCase()}`:input.manifestBytes?`files:${seedOfBytes(input.manifestBytes).seedHashHex}`:`url:${new URL(input.appUrl).href}`;
  const inflight=launching.get(dedupKey);
  if(inflight){
   // URL 保留已启动结果：连接仍在加载（无终态启动命令）时合并；已授权、已拒绝或已关闭走新启动。
   let authorized=false,loading=false;
   if(input.appUrl){
    const href=new URL(input.appUrl).href;
    for(const c of state.applications.connections){
     if(c.launchUrl!==href||c.closedAt)continue;
     if(c.applicationKey){authorized=true;break;}
     const terminal=(c.feed?.commands??[]).some(cmd=>cmd.method==="connect.launch"&&["failed","rejected","timed_out"].includes(cmd.phase));
     if(!terminal)loading=true;
    }
   }
   if(!authorized&&loading)return inflight;
   launching.delete(dedupKey);
  }
  const task=(async()=>{
   let id:string|undefined,view:ApplicationView|undefined;
   try {
    if(input.manifestBytes||input.manifestSeedHashHex){
     const prepared=await call({type:"sandbox-launch",input:{...(input.manifestBytes?{manifestBytes:input.manifestBytes}:{}),...(input.manifestSeedHashHex?{manifestSeedHashHex:input.manifestSeedHashHex}:{})}}) as {status:"launched"|"focused";appPublicKeyHex:string;manifestSeedHashHex:string;networkIdentity:import("@keymaster/contracts").NetworkIdentity;walletPublicKeyHex:string};
     return {appViewOpened:true,reused:prepared.status==="focused",appUrl:"",networkIdentity:prepared.networkIdentity,walletPublicKeyHex:prepared.walletPublicKeyHex,manifestSeedHashHex:prepared.manifestSeedHashHex,appPublicKeyHex:prepared.appPublicKeyHex} as import("@keymaster/contracts").LaunchAppViewResult;
    }
    // URL 请求始终打开新网页（同公钥冲突在 Connect 认证阶段拒绝），不聚焦既有连接；
    // 视图 id 已被占用时使用独立 id，避免 openApplication 关掉原视图。
    const baseKey=input.expectedAppPublicKeyHex?`app:${input.expectedAppPublicKeyHex.toLowerCase()}`:`url:${new URL(input.appUrl).href}`;
    const key=[...sources.values()].some(item=>item.view?.id===baseKey)?`${baseKey}#${crypto.randomUUID()}`:baseKey;
    view=renderer.openApplication({id:key,title:new URL(input.appOrigin).host,origin:input.appOrigin,mode:host.applicationOpenMode(),onClose(){launching.delete(dedupKey);if(id){fire({type:"close-source",sourceId:id});const source=sources.get(id);if(source)sourceIds.delete(source.source);sources.delete(id)}}});
    id=register(view.source,view);
    return await call({type:"launch",sourceId:id,input}) as import("@keymaster/contracts").LaunchAppViewResult;
   }catch(error){view?.close();throw error}
  })();
  launching.set(dedupKey,task);
  // URL 已启动结果保留到视图关闭（加载中合并）；Files 每次重新 prepare（聚焦语义在后台）。
  const retain=!input.manifestBytes&&!input.manifestSeedHashHex;
  try{return await task;}catch(error){if(launching.get(dedupKey)===task)launching.delete(dedupKey);throw error;}finally{if(!retain&&launching.get(dedupKey)===task)launching.delete(dedupKey);}
 }
 const connect={launchAppView} as Pick<ConnectService,"launchAppView">;
 const aiTools:ApplicationAiTools={list:()=>state?.tools??[],subscribe:host.subscribe,invoke:(id,args,signal)=>{if(signal?.aborted)return Promise.reject(new Error("Cancelled"));return call({type:"ai-invoke",id,args},signal) as Promise<import("@keymaster/contracts").JSONValue>}};
 const onMessage=(event:MessageEvent)=>{
  if(event.source){const id=sourceIds.get(event.source as Window);if(id){
   const data=event.data as {type?:unknown;generation?:unknown;message?:unknown;instanceId?:unknown}|null;
   if(data?.type==="sandbox-carrier-ready"){return;}
    if(data?.type==="sandbox-listening"){
     const session=typeof data.instanceId==="string"?sandboxSessions.get(data.instanceId):undefined;
     if(session&&session.sourceId===id&&data.generation===session.cfg.generation&&event.origin===window.location.origin){session.listeningSeen=true;flushSandboxStart(session);}
     return;
    }
   if(data?.type==="sandbox-business-port"&&typeof data.instanceId==="string"){
    const session=sandboxSessions.get(data.instanceId);
    const port=event.ports?.[0] as MessagePort|undefined;
    if(session&&port&&!session.businessPort&&session.sourceId===id&&data.generation===session.cfg.generation&&event.origin===window.location.origin){
     session.businessPort=port;
     port.addEventListener("message",(portEvent:MessageEvent)=>{
      const msg=portEvent.data as {type?:unknown;message?:unknown}|null;
      if(msg?.type==="keymaster-sandbox-entry-loaded"){fire({type:"sandbox-entry-loaded",instanceId:data.instanceId as string});return;}
      if(msg?.type==="keymaster-sandbox-entry-error"){fire({type:"sandbox-entry-error",instanceId:data.instanceId as string,message:String(msg.message??"沙箱入口运行失败")});return;}
      if(msg?.type==="keymaster-sandbox-port-bound"){return;}
      const ua=(portEvent as MessageEvent & {userActivation?:{isActive?:unknown}|null}).userActivation;
      fire({type:"sandbox-port-message",sourceId:session.sourceId,instanceId:data.instanceId as string,data:portEvent.data,userActivation:ua&&typeof ua==="object"?{isActive:ua.isActive===true}:null});
     });
     try{port.start?.();}catch{/* 已启动端口重复 start 无害 */}
     fire({type:"sandbox-business-attached",sourceId:session.sourceId,instanceId:data.instanceId as string});
    }
    return;
   }
   if(data?.type==="sandbox-navigation-blocked"){
    const session=typeof data.instanceId==="string"?sandboxSessions.get(data.instanceId):undefined;
    if(session&&session.sourceId===id&&event.origin===window.location.origin&&data.generation===session.cfg.generation)session.view.close();
    return;
   }
   if(data?.type==="sandbox-error"){
    const session=[...sandboxSessions.entries()].find(([key,s])=>s.sourceId===id&&key===data.instanceId&&event.origin===window.location.origin);
    if(session)session[1].view.close();
    traceDev("connect.sandbox","loader.error",()=>({message:String(data.message??"")}));
    return;
   }
   const ua=(event as MessageEvent & {userActivation?:{isActive?:unknown}|null}).userActivation;
   fire({type:"message",sourceId:id,origin:event.origin,data:event.data,userActivation:ua&&typeof ua==="object"?{isActive:ua.isActive===true}:null});
  }}
  else if(event.data?.v===1&&event.data.type==="client_unloaded"&&event.data.bindingId){for(const id of sources.keys())fire({type:"message",sourceId:id,origin:event.origin,data:event.data});}
 };
 const timer=setInterval(()=>{for(const [id,s]of sources)if(s.source.closed){fire({type:"close-source",sourceId:id});sources.delete(id);sourceIds.delete(s.source)}},1000);
 const onRestore=(event:PageTransitionEvent)=>{if(event.persisted)window.location.reload()};
 function dispose(){if(stopped)return;
  // The document cannot await Worker RPC during pagehide. Notify only its own
  // browser channels synchronously; this transport frame grants no authority.
  const closing: ProtocolClosingMessage = { v: PROTOCOL_VERSION, type: "closing" };
  for (const { source } of sources.values()) { try { if (!source.closed) source.postMessage(closing, "*"); } catch { /* best effort during unload */ } }
  stopped=true;clearInterval(timer);window.removeEventListener("message",onMessage);window.removeEventListener("pagehide",dispose);window.removeEventListener("pageshow",onRestore);for(const {view}of sources.values())view?.close();sources.clear();sourceIds.clear();subscription?.cancel("wallet-page-closed");listeners.clear();}
 window.addEventListener("message",onMessage);window.addEventListener("pagehide",dispose);window.addEventListener("pageshow",onRestore);
 const domainSettings = {
  list: () => call({type:"domain-list"}) as Promise<DomainService[]>,
  async save(service: DomainServiceInput, editing: boolean) {
   const result = await call({type: editing ? "domain-edit" : "domain-add", service}) as { services: DomainService[] } | { error: string };
   if ("error" in result) throw new Error(result.error);
   return result.services;
  },
  remove: (id: string) => call({type:"domain-remove", id}) as Promise<DomainService[]>,
 };
 return {host,connect,aiTools,domainSettings,resolveAppName:async(network:"main"|"test",walletPublicKeyHex:string,appPublicKeyHex:string)=>(await call({type:"resolve-app-name",network,walletPublicKeyHex,appPublicKeyHex}) as {name?:string}).name,dispose};
}
