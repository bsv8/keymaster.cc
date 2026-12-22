import { configureDatabaseRuntime, configureSqliteRuntime, createSqliteDomainClient } from "@keymaster/runtime/storage";
import { connectPrivateCapabilities, connectPrivateSlotBindings } from "./assembly/connectPrivateCapabilities.js";
import { coordinatorClientBindings } from "./assembly/coordinatorClientBindings.js";
// src/bootstrapPlugins.ts
// 全部插件由依赖图登记和启动；阶段只描述页面可观察的启动状态。

import { marketPrivateCapabilities, marketPrivateSlotBindings } from "./assembly/marketPrivateCapabilities.js";
import { settingsPrivateCapabilities, settingsPrivateSlotBindings } from "./assembly/settingsPrivateCapabilities.js";
import { isBitfsControl, APPLICATION_BOOTSTRAP_READY_CAPABILITY, COORDINATOR_ACTIVITY_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, RESOURCE_REGISTRY_CAPABILITY, VAULT_SERVICE_CAPABILITY, type PluginManifest, type SessionCoordinatorClient, type VaultCoordinatorControl, type BackgroundCoordinatorControl, type P2pkhCoordinatorControl, type WocCoordinatorControl, type MsFileCoordinatorControl, type SatCoordinatorControl, type PluginPermission, type RuntimeIdentityTransition } from "@keymaster/contracts";
import { createPluginDatabaseRegistry } from "./assembly/pluginDatabases.js";
import { SQLITE_DOMAIN_DEFINITIONS } from "./assembly/sqliteDomains.js";
import { installSqliteLeaderHost } from "./assembly/sqliteLeaderHost.js";
import {
  type WindowApp,
} from "webloom-framework";
import { createWindowAppFromHost } from "webloom-framework/advanced";
import type { ApplicationBootstrapPhase, ApplicationBootstrapSnapshot, ApplicationBootstrapStatus, ApplicationBootstrapListener } from "@keymaster/contracts";
import { type PluginHost } from "@keymaster/runtime";
import { attachKeymasterRemoteRuntime, createKeymasterPluginHost as createPluginHost, getWebLoomHost } from "@keymaster/runtime/assembly";
import { WEB_PLUGIN_CATALOG } from "./pluginCatalog.js";
import { createWebRuntimeUnitImplementationRegistry } from "./runtimeUnitImplementations.js";
declare const __KEYMASTER_DEV_LOG_ENABLED__: boolean | undefined;
import { SHELL_RESOURCES } from "./i18n/resources.js";
import { registerApplicationBootstrapResource } from "./bootstrapResource.js";
import { formatStartupErrorSummary } from "./startupErrorSummary.js";
import {
  attachBootstrapErrorContext,
  runWithBootstrapErrorContext,
  withBootstrapErrorContext,
  type BootstrapErrorStage,
} from "./bootstrapErrorContext.js";

export {
  BootstrapContextError,
  bootstrapPhaseForContext,
  getBootstrapErrorContext,
} from "./bootstrapErrorContext.js";
export type { BootstrapErrorContext, BootstrapErrorStage, BootstrapFatalPhase } from "./bootstrapErrorContext.js";

/**
 * 页面侧插件数据库注册表：窗口单元经 Runtime 按归属
 * 插件惰性打开本库连接（同一代次复用，代次变化或页面销毁时关闭）。
 * 不提供通用读写 RPC；连接由页面装配按当前钱包代次签发。
 */
const pagePluginDatabases = createPluginDatabaseRegistry();

/**
 * 启动期每个插件注册的最长等待时间。
 *
 * 设计缘由：
 *   - 本次线上故障不是 throw，而是平台 K-V 打开永久 pending，导致
 *     `bootstrapPlugins()` 不返回、`#root` 一直为空。
 *   - 这里把"插件注册永久 pending"提升成显式启动错误；由 main.tsx 现有
 *     fatal 通道统一接管。
 *   - 不在 runtime host 内做全局超时：runtime 是通用层，不应该知道
 *     web 首屏"多久算崩溃"；装配层最适合定义这个阈值。
 */
export const BOOTSTRAP_PLUGIN_TIMEOUT_MS = 15_000;

/** Worker 发布切换或缓存重新验证时的一次性恢复等待。 */
// 需覆盖旧 Worker 的空闲宽限、Runtime 排空和资源释放。
// 失败的新 Worker 会在 25ms 后主动退出，旧 Worker 在无页面后 250ms
// 开始退场；500ms 仍保持一次有界恢复，不会长期掩盖真实的多页面冲突。
export const COORDINATOR_STARTUP_RETRY_DELAY_MS = 500;

/** owner 插件必须等待服务目录就绪的最长时间；超时交给启动 fatal/retry 面。 */
export const COORDINATOR_SERVICE_READY_TIMEOUT_MS = BOOTSTRAP_PLUGIN_TIMEOUT_MS;

function startupFailureText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * 两次 Coordinator 启动尝试都失败时保留两端错误。
 *
 * Vite dev Worker 的脚本执行错误可能只发生在第一次 SharedWorker 句柄
 * 上；WebLoom 只把它呈现为 ready snapshot 前的 disconnected，随后
 * 同名 Worker 的第二个句柄通常只能等到 call deadline，形成一条泛化的
 * timeout。首个错误因此只会是明确的“尚未发布 ready、请检查 Worker
 * console”诊断，不假装拿到了浏览器的 JS exception 文本。该错误把两次
 * 尝试的摘要带到统一 fatal 通道，但不重放任何 capability call。
 */
export class CoordinatorStartupError extends Error {
  readonly firstError: unknown;
  readonly retryError: unknown;

  constructor(firstError: unknown, retryError: unknown) {
    super([
      "Coordinator startup failed after one bounded retry.",
      `Initial attempt: ${startupFailureText(firstError)}`,
      `Retry attempt: ${startupFailureText(retryError)}`,
    ].join("\n"));
    this.name = "CoordinatorStartupError";
    this.firstError = firstError;
    this.retryError = retryError;
    const firstStack = firstError instanceof Error ? firstError.stack : undefined;
    if (firstStack && this.stack) {
      this.stack = `${this.stack}\nCaused by initial Coordinator startup attempt:\n${firstStack}`;
    }
  }
}

export const WEB_STARTUP_REQUIRED_CAPABILITIES = [
  VAULT_SERVICE_CAPABILITY,
  VAULT_WALLET_STATE_CAPABILITY,
] as const;


/**
 * 计算身份切换时仍可公开的最早应用装配阶段。
 *
 * 本地存储尚未装好可写 Root 时，Coordinator 仍可能先发布一次
 * `session.state`（例如 booting -> uninitialized）。这条事件只改变 Vault
 * 身份，不能把 storageReady=false 的启动状态提前投影成 vault-selection；
 * 否则 App 会把「本地钱包还不存在」误判成启动不一致。
 *
 * 旧的第二个参数（远程连接的存储认证阶段）已随 S3 / 桶体系一起移除：
 * 正常冷启动只会是 uninitialized 或 locked，两者都走同一条创建/导入/
 * 解锁路径。
 */
export function applicationBootstrapPhaseForStorageReadiness(
  storageReadyForBootstrap: boolean,
): ApplicationBootstrapPhase {
  return storageReadyForBootstrap
    ? "vault-selection"
    : "storage-onboarding";
}

/**
 * 会话快照决定页面启动阶段：钱包生命周期状态（locked/unlocked）表示本地
 * 钱包结构可读或可恢复，允许进入 vault-selection（由 Vault 入口 itself
 * 区分解锁与损坏恢复）；uninitialized 走创建/导入；其余保持 onboarding。
 */
export function applicationBootstrapPhaseForWalletStatus(vaultStatus: string): ApplicationBootstrapPhase {
  return vaultStatus === "locked" || vaultStatus === "unlocked" ? "vault-selection" : "storage-onboarding";
}

/** 把 Coordinator 的会话快照转换成 Window Host 的作用域身份。 */
function runtimeIdentityFromSnapshot(
  snapshot: import("@keymaster/contracts").CoordinatorBootstrapSnapshot,
): RuntimeIdentityTransition {
  return {
    vaultStatus: snapshot.vaultStatus,
    ownerPublicKeyHex: snapshot.vaultStatus === "unlocked" ? snapshot.activePublicKeyHex : undefined,
    runGeneration: snapshot.runGeneration,
  };
}

type CoordinatorMethodName = keyof SessionCoordinatorClient | "sendActivity";

/**
 * Worker 在打开底层 store 之前就拒绝掉的授权失败。
 *
 * 这些失败说明「刚拿到的 grant 已经作废」，同一业务调用重绑一次是安全的：
 * 重放的仍然只是授权申请与同一条数据请求，不会重复执行已经越过提交边界的
 * 写入。final I/O 之后才出现的 stale binding 不在集合内，必须原样抛出。
 */
function bindCoordinatorMethods<T>(
  client: SessionCoordinatorClient,
  names: readonly CoordinatorMethodName[]
): T {
  const facade = Object.create(null) as Record<string, unknown>;
  const source = client as SessionCoordinatorClient & Record<string, unknown>;
  for (const name of names) {
    const value = source[name];
    if (typeof value === "function") facade[name] = value.bind(client);
  }
  return Object.freeze(facade) as T;
}

/** 公开给业务插件的 Coordinator 视图：冻结普通对象，不继承真实 client 原型。 */
export function createPublicCoordinatorClient(client: SessionCoordinatorClient): Omit<SessionCoordinatorClient, "chainFeePolicyUpdate"> {
  return bindCoordinatorMethods<Omit<SessionCoordinatorClient, "chainFeePolicyUpdate">>(client, [
    "connect", "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "getRunGeneration", "getActivePublicKeyHex", "getChainFeeSnapshots", "getChainHeightSnapshot", "subscribeTopic", "sendActivity",
    "msfileControl", "msfileGrant", "msfileData", "msfileCancel", "msfileSessionAbort",
    "windowP2pExecutorAcquire", "windowP2pExecutorRelease", "windowP2pExecutorSignNoiseStaticKey", "windowP2pExecutorSignPeerRecord",
    "satOperation", "channelOperation",
    "p2pkhProviderConfigGet", "p2pkhProviderConfigUpdate", "p2pkhUtxosGet", "p2pkhUtxosRefresh"
  ]);
}

/** Vault 插件专用 facade：只有 Vault 可以操作私钥与会话生命周期。 */
export function createVaultCoordinatorClient(client: SessionCoordinatorClient): VaultCoordinatorControl {
  const facade = bindCoordinatorMethods<VaultCoordinatorControl>(client, [
    "connect", "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "getRunGeneration", "getActivePublicKeyHex", "subscribeTopic",
    "unlock", "lock", "vaultOperation", "crypto", "walletControl", "autolockSettingsUpdate", "autolockSettingsReset", "settingsResetAll", "sendActivity"
  ]);
  return facade;
}

/**
 * 按 manifest.id 生成插件专属 Coordinator 面。这个映射只在 Host 装配时
 * 执行一次；插件 setup 通过声明的 client-binding 能力核对真实实例后取得对象，
 * 不再通过字符串 capability 取得其它插件的 RPC。
 */
export function createPluginCoordinatorFacade(client: SessionCoordinatorClient, pluginId: string): unknown {
  const networkMethods = [
    "connect", "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "getRunGeneration", "getActivePublicKeyHex", "getChainFeeSnapshots", "getChainHeightSnapshot", "subscribeTopic", "sendActivity",
    "windowP2pExecutorAcquire", "windowP2pExecutorRelease",
    "windowP2pExecutorSignNoiseStaticKey", "windowP2pExecutorSignPeerRecord"
  ] as const;
  switch (pluginId) {
    case "vault": return createVaultCoordinatorClient(client);
    case "background": return bindCoordinatorMethods<BackgroundCoordinatorControl>(client, [
      "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "subscribeTopic", "backgroundRunNow", "backgroundTrigger",
      "backgroundCancel", "backgroundCancelByKey", "backgroundSettingsUpdate", "backgroundSettingsReset", "settingsResetAll", "reportRecoverableCoordinatorFailure"
    ]);
    case "p2pkh": return bindCoordinatorMethods<P2pkhCoordinatorControl & Pick<SessionCoordinatorClient, "p2pkhBroadcast">>(client, [
      "connect", "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "getRunGeneration", "getActivePublicKeyHex", "getChainFeeSnapshots", "getChainHeightSnapshot", "subscribeTopic", "sendActivity",
      "p2pkhProviderConfigGet", "p2pkhProviderConfigUpdate", "p2pkhProviderConfigReset",
      "p2pkhUtxosGet", "p2pkhUtxosRefresh", "p2pkhBroadcast",
      "p2pkhTransferExecute", "p2pkhTransferPrepare", "p2pkhTransferSubmit", "p2pkhPaymentStatus", "p2pkhProtocolCommand"
    ]);
    case "woc": return bindCoordinatorMethods<WocCoordinatorControl>(client, [
      "connect", "getIsConnected", "getConnectionState", "getBootstrapSnapshot", "getRunGeneration", "getActivePublicKeyHex", "getChainFeeSnapshots", "getChainHeightSnapshot", "subscribeTopic", "sendActivity",
      "chainFeePolicyUpdate", "chainFeePolicyReset", "settingsResetAll", "p2pkhProviderConfigGet", "p2pkhProviderConfigUpdate", "p2pkhProviderConfigReset", "p2pkhUtxosGet", "p2pkhUtxosRefresh"
    ]);
    case "bitfs":
    case "msfile": {
      const trade = pluginId === "bitfs";
      const methods = trade
        ? networkMethods
        : [...networkMethods, "msfileGrant", "msfileData", "msfileCancel", "msfileSessionAbort"] as const;
      return Object.freeze({
        ...bindCoordinatorMethods<Omit<MsFileCoordinatorControl, "msfileControl">>(client, methods),
        // BitFS 单元按自身网络域获取 executor lease；MSFile 单元已无 window lane，
        // 其 facade 保留通用 acquire（不注入网络域）。
        ...(trade ? { windowP2pExecutorAcquire: (owner: string, executorPort?: MessagePort) =>
          client.windowP2pExecutorAcquire(owner, executorPort, "bitfs") } : {}),
        msfileControl: (control: Parameters<SessionCoordinatorClient["msfileControl"]>[0], signal?: AbortSignal) => {
          if (isBitfsControl(control) !== trade) throw new Error(`Control command does not belong to ${pluginId}`);
          return client.msfileControl(control, signal);
        },
      });
    }
    case "sat-subscription": return bindCoordinatorMethods<SatCoordinatorControl>(client, [
      ...networkMethods,
      "satOperation", "channelOperation"
    ]);
    default: return undefined;
  }
}

export function assertWebStartupContract(host: PluginHost): void {
  host.assertCapabilities(WEB_STARTUP_REQUIRED_CAPABILITIES, { phase: "web-bootstrap" });
}

function createApplicationBootstrapStatus(initial: ApplicationBootstrapSnapshot): {
  service: ApplicationBootstrapStatus;
  set(snapshot: ApplicationBootstrapSnapshot): void;
  setRetry(retry: () => Promise<void>): void;
} {
  let current = { ...initial };
  let retryHandler: () => Promise<void> = async () => undefined;
  const listeners = new Set<ApplicationBootstrapListener>();
  return {
    service: {
      snapshot: () => ({ ...current }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      retry: () => retryHandler()
    },
    set(snapshot) {
      current = { ...snapshot };
      for (const listener of listeners) listener({ ...current });
    },
    setRetry(retry) {
      retryHandler = retry;
    }
  };
}

/** protocol 插件当前已知的高风险启动步骤提示。 */
function bootstrapStepHint(pluginId: string): string | undefined {
  if (pluginId === "protocol") {
    return 'opening platform K-V "protocol"';
  }
  return undefined;
}

/** 生成启动步骤的人类可读描述，用于 fatal 提示。 */
export function describeBootstrapStep(pluginId: string): string {
  const hint = bootstrapStepHint(pluginId);
  if (!hint) return `plugin "${pluginId}"`;
  return `plugin "${pluginId}" (${hint})`;
}

/**
 * 按装配层语义注册单个插件：若注册 Promise 长时间不返回，则视为启动挂死。
 *
 * 注意：
 *   - 这里只解决"永久 pending"这类系统故障；
 *   - host.register() 自身若同步/异步失败，仍保持 runtime 既有语义。
 */
export async function registerPluginWithTimeout(
  host: PluginHost,
  plugin: PluginManifest,
  timeoutMs = BOOTSTRAP_PLUGIN_TIMEOUT_MS,
  stage: BootstrapErrorStage = "bootstrap"
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      host.register(plugin),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Bootstrap timed out while registering ${describeBootstrapStep(plugin.id)} after ${timeoutMs}ms`
            )
          );
        }, timeoutMs);
      })
    ]);
  } catch (error) {
    throw attachBootstrapErrorContext(error, {
      stage: stage ?? "bootstrap",
      pluginId: plugin.id,
      operation: "register-plugin",
      context: { timeoutMs }
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Coordinator 启动连接的一次性有界恢复。
 *
 * 仅重试初始连接；业务期断线仍由 client 自身的 reconnect 机制负责。
 */
export async function connectCoordinatorWithStartupRetry(
  coordinatorClient: {
    connect(): Promise<void>;
    disconnect(): void;
  },
  retryDelayMs = COORDINATOR_STARTUP_RETRY_DELAY_MS
): Promise<void> {
  try {
    await coordinatorClient.connect();
  } catch (firstError) {
    // 首次模块 Worker 加载可能恰逢静态资源发布/缓存重新验证。先彻底
    // 关闭失败端口与其自动重连 timer，再进行一次有界重试；第二次仍
    // 失败则保留两次错误，由 main fatal 页面展示首个 pre-ready Worker
    // 诊断，而不是只展示第二次可能泛化的 call timeout。
    try {
      coordinatorClient.disconnect();
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      await coordinatorClient.connect();
    } catch (retryError) {
      throw attachBootstrapErrorContext(
        new CoordinatorStartupError(firstError, retryError),
        {
          stage: "coordinator",
          operation: "connect-coordinator",
          context: { retryAttempt: 2, retryDelayMs }
        }
      );
    }
  }
}

export async function bootstrapPlugins(onRuntimeReset?: (failed: boolean) => void): Promise<PluginHost> {
  // 装配层把缺 key warning 打开：开发期方便排查未翻译文案。
  // import.meta.env 是 Vite 注入的；通过 typeof 守卫避免 TS 在 node 环境下报错。
  const meta = import.meta as ImportMeta & { env?: { MODE?: string; DEV?: boolean } };
  const isProd = meta.env
    ? (typeof meta.env.MODE === "string" ? meta.env.MODE === "production" : meta.env.DEV === false)
    : false;
  // 施工单 002：注入 Coordinator client
  // 在 bootstrap 阶段创建 Coordinator client 并注入到 PluginHost
  const { getCoordinatorClient, retireCoordinatorClient } = await withBootstrapErrorContext({
    stage: "coordinator",
    operation: "load-coordinator-client"
  }, () => import("./keymasterSessionCoordinatorClient.js"));
  // Spike hooks and plugin capabilities must share the same physical port;
  // creating a second client here would bypass the real SharedWorker session.
  const coordinatorClient = runWithBootstrapErrorContext({
    stage: "coordinator",
    operation: "create-coordinator-client"
  }, () => getCoordinatorClient());
  const releaseDatabaseRuntime = configureDatabaseRuntime(async pluginId => {
    const publicKeyHex = coordinatorClient.getBootstrapSnapshot().activePublicKeyHex;
    if (!publicKeyHex) throw new Error("Wallet storage public key is not ready");
    if (pagePluginDatabases.publicKeyHex !== publicKeyHex) pagePluginDatabases.setPublicKey(publicKeyHex);
    return pagePluginDatabases.open(pluginId);
  });
  // 本标签页若当选 Leader，则独占持有专用 DB Worker 并应答全 Origin 的语句请求；
  // 未当选时保持静默客户端。与页面生命周期同启停（页面销毁即释放选举）。
  const pageSqliteClient = createSqliteDomainClient({
    publicKeyHex: () => coordinatorClient.getBootstrapSnapshot().activePublicKeyHex,
    runGeneration: () => coordinatorClient.getBootstrapSnapshot().runGeneration,
  });
  const releaseSqliteRuntime = configureSqliteRuntime(() => pageSqliteClient);
  const disposeSqliteLeaderHost = installSqliteLeaderHost({
    domains: SQLITE_DOMAIN_DEFINITIONS,
    publicKeyHex: () => coordinatorClient.getBootstrapSnapshot().activePublicKeyHex,
    runGeneration: () => coordinatorClient.getBootstrapSnapshot().runGeneration,
    vaultStatus: () => coordinatorClient.getBootstrapSnapshot().vaultStatus,
    subscribeIdentity: (handler) => coordinatorClient.subscribeTopic("session.state", () => handler()),
  });
  // 当前运行代次的只读可见性（非秘密：同一值已随 session.state 推给每个窗口）：
  // 供同源验收/诊断直读通道在发请求时携带同一绑定代次，页面销毁时清除。
  const runGenerationHolder = window as unknown as { __keymasterRunGeneration?: string; __keymasterAuthorityInstanceId?: string; __keymasterNetwork?: string };
  runGenerationHolder.__keymasterRunGeneration = coordinatorClient.getBootstrapSnapshot().runGeneration;
  runGenerationHolder.__keymasterAuthorityInstanceId = coordinatorClient.getBootstrapSnapshot().authorityInstanceId;
  runGenerationHolder.__keymasterNetwork = coordinatorClient.getBootstrapSnapshot().activeKeyIdentity?.bsvNetwork;
  let pageHost: PluginHost | undefined;
  let pageWindowApp: WindowApp | undefined;
  let pageLifecycleClosed = false;
  let runtimeReadyOff: (() => void) | undefined;
  let resetOff: (() => void) | undefined;
  let removePageListeners: (() => void) | undefined;
  const disposePageLifecycle = (): void => {
    if (pageLifecycleClosed) return;
    pageLifecycleClosed = true;
    // 页面销毁不是一次可重用的业务断线；撤权同步完成后必须立即通知
    // Coordinator。若等 Host 的异步 teardown（配置/远端连接）结束，
    // 浏览器可能先销毁文档而不再执行 Promise；连接必须尽快撤销，避免
    // 页面继续使用旧代理。Worker 资源由 SharedWorker Host 的 dispose 收口。
    // shutdown 本身只撤销当前页面连接并发送 disconnect；Host cleanup
    // 仍在后台尽力执行，不能反过来阻塞新 Worker 的接管判定。
    delete runGenerationHolder.__keymasterRunGeneration;
    delete runGenerationHolder.__keymasterAuthorityInstanceId;
    delete runGenerationHolder.__keymasterNetwork;
    runtimeReadyOff?.();
    runtimeReadyOff = undefined;
    resetOff?.();
    removePageListeners?.();
    releaseDatabaseRuntime();
    releaseSqliteRuntime();
    disposeSqliteLeaderHost();
    pagePluginDatabases.closeAll();
    pageHost?.rootScope.revoke("Page runtime retired");
    retireCoordinatorClient(coordinatorClient);
    const cleanup = pageHost?.dispose("pagehide");
    if (cleanup) {
      void cleanup.catch(() => undefined);
    }
  };
  const restartPageRuntime = (failed: boolean): void => {
    if (pageLifecycleClosed || !onRuntimeReset) return;
    disposePageLifecycle();
    onRuntimeReset(failed);
  };
  // 不进入旧身份的异步 transition 队列；直接废弃整个 Window Host。
  resetOff = coordinatorClient.subscribeTopic("session.state", event => {
    if (event.type !== "session.state.changed") return;
    runGenerationHolder.__keymasterRunGeneration = event.runGeneration;
    runGenerationHolder.__keymasterAuthorityInstanceId = coordinatorClient.getBootstrapSnapshot().authorityInstanceId;
    runGenerationHolder.__keymasterNetwork = event.activeKeyIdentity?.bsvNetwork;
    // 重置与退出都不进入旧身份的异步 transition 队列：直接废弃整个 Window
    // Host 并重载页面（退出不终止 Worker：其他标签页保持连接时同一 Worker
    // 继续服务，重载页以新运行代次重新加入）。
    if (event.cause === "reset-wallet") restartPageRuntime(event.vaultStatus !== "uninitialized");
    else if (event.cause === "exit-wallet") restartPageRuntime(false);
  });
  if (typeof window !== "undefined") {
    // beforeunload 比 pagehide 更早，给 SharedWorker 的 disconnect 控制
    // 消息更大的投递窗口；pagehide 仍作为不触发 beforeunload 的宿主兜底。
    // 不使用 once：BFCache 的 pagehide(persisted=true) 不应关闭会恢复的
    // 页面，恢复后仍必须保留下一次真正销毁的清理监听。
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.persisted) return;
      disposePageLifecycle();
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
    const onBeforeUnload = (): void => {
      disposePageLifecycle();
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", onPageHide);
    removePageListeners = () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", onPageHide);
    };
  }
  try {
    const runtimeUnitImplementationRegistry = runWithBootstrapErrorContext({
      stage: "bootstrap",
      operation: "create-runtime-unit-registry"
    }, () => createWebRuntimeUnitImplementationRegistry(WEB_PLUGIN_CATALOG));
    const initialRuntimeIdentity = runWithBootstrapErrorContext({
      stage: "coordinator",
      operation: "read-initial-runtime-identity"
    }, () => runtimeIdentityFromSnapshot(coordinatorClient.getBootstrapSnapshot()));
  const host: PluginHost = runWithBootstrapErrorContext({
    stage: "bootstrap",
    operation: "create-plugin-host"
  }, () => createPluginHost({
    initialI18nResources: [SHELL_RESOURCES],
    i18nDebug: !isProd,
    privateCapabilities: [...connectPrivateCapabilities(), ...marketPrivateCapabilities(), ...settingsPrivateCapabilities()],
    runtimeSlotBindings: { ...connectPrivateSlotBindings("default"), ...marketPrivateSlotBindings("default"), ...settingsPrivateSlotBindings("default") },
    capabilities: [...coordinatorClientBindings(pluginId => createPluginCoordinatorFacade(coordinatorClient, pluginId))],
    // 真实 RuntimeHandle 在 WindowApp 建立后再 attach；Host 创建阶段不读取
    // Worker、不会把尚未完成的远端目录当成本地 capability。
    // 生产 Window Host 只从当前环境实现注册表取得 setup；静态 manifest
    // 不携带可执行函数，缺少实现时直接保持 fail-closed。
    runtimeUnitImplementationRegistry,
    // 本页面 Host 明确是 Window 执行环境。未来多单元产品没有 Window
    // 单元时会 fail closed，不会把 Worker capability 当作本地能力。
    runtime: "window-main",
    initialRuntimeIdentity,
    approvedPermissionsForPlugin: (pluginId, requested) => {
      const approvedByPlugin: Readonly<Record<string, readonly PluginPermission[]>> = {
        vault: ["identity.read", "crypto.signIntent", "crypto.signTransaction", "vault.exportBackup", "vault.manage"],
        protocol: ["identity.read", "crypto.signIntent", "crypto.channel"],
      };
      const approved = new Set(approvedByPlugin[pluginId] ?? []);
      return requested.filter((permission) => approved.has(permission));
    },
    sessionPermissionsForPlugin: (_pluginId, requested) => {
      // 锁定时不向新实例发放 owner/session 权限；Vault 自身只使用
      // Coordinator facade，业务插件会等到解锁后再进入 owner 阶段。
      return coordinatorClient.getBootstrapSnapshot().vaultStatus === "unlocked"
        ? requested
        : [];
    },
    permissionBindingForPlugin: () => ({ policyRevision: 1 }),
    lifecycleIdentityForPlugin: () => {
      const snapshot = coordinatorClient.getBootstrapSnapshot();
      return {
        runGeneration: snapshot.runGeneration,
        ownerPublicKeyHex: snapshot.vaultStatus === "unlocked" ? snapshot.activePublicKeyHex : undefined,
      };
    },
    // 页面销毁时给插件一个有限的异步收尾窗口；撤权本身仍同步发生。
    lifecycleCleanupTimeoutMs: 5_000,
  }));
  pageHost = host;
  // Keymaster 的四阶段门禁仍由本装配层控制；createWindowApp 负责把同一
  // WebLoom Window Host 纳入唯一 window-main Runtime，并投影真实 Worker
  // RuntimeHandle。这样不会为了绕过 staged registration 再创建第二个 Host。
  pageWindowApp = await withBootstrapErrorContext({
    stage: "window-app",
    operation: "create-window-app",
    context: { runtime: "window-main" }
  }, () => createWindowAppFromHost({
    id: "keymaster-window",
    host: getWebLoomHost(host),
  }));
  runWithBootstrapErrorContext({
    stage: "window-app",
    operation: "bind-window-app",
    context: { appId: "keymaster-window" }
  }, () => coordinatorClient.setWindowApp(pageWindowApp!));
  if (typeof __KEYMASTER_DEV_LOG_ENABLED__ !== "undefined" && __KEYMASTER_DEV_LOG_ENABLED__) {
    void import("./devlog/install.js").then(({ installDevLogDebugExecutor, capabilityObjectResolver }) => {
      installDevLogDebugExecutor({
        realmRuntime: "window-main",
        resolveCapabilityObject: capabilityObjectResolver(host.capabilities),
      });
    }).catch(() => undefined);
  }
  await connectCoordinatorWithStartupRetry(coordinatorClient);
  // `sendHello()` 把 Coordinator 的权威身份快照同步写入 client，但首次
  // `session.state` topic baseline 可能稍后才到达。若此时直接进入 owner
  // 阶段，Adapter 仍会拿创建 Host 时的 `booting` 身份检查 owner-session
  // unit，导致真实第二个 tab 被错误地标成 unavailable。这里把已确认的
  // hello 快照作为启动 barrier 立即投影到 Window Host；后续 topic 事件
  // 仍负责处理真正的世代变化。
  await withBootstrapErrorContext({
    stage: "coordinator",
    operation: "synchronize-runtime-identity",
  }, () => host.transitionRuntimeIdentity(runtimeIdentityFromSnapshot(coordinatorClient.getBootstrapSnapshot())));
  let coordinatorRuntime = runWithBootstrapErrorContext({
    stage: "transport",
    operation: "get-coordinator-runtime-handle"
  }, () => {
    const runtime = coordinatorClient.getRuntimeHandle();
    if (!runtime) throw new Error("Coordinator WebLoom RuntimeHandle is unavailable after connect");
    return runtime;
  });
  runWithBootstrapErrorContext({
    stage: "transport",
    operation: "attach-coordinator-runtime"
  }, () => attachKeymasterRemoteRuntime(host, coordinatorRuntime));
  const initialRunGeneration = coordinatorClient.getBootstrapSnapshot().runGeneration;
  runtimeReadyOff = coordinatorClient.subscribeRuntimeReady(runtime => {
    if (pageLifecycleClosed) return;
    if (runtime === coordinatorRuntime) return;
    // 冻结页面可能错过 reset 通知。新物理运行也必须换掉整个 Window Host，
    // 不能让旧 root consumer 和尚未使用过的代理继续工作。
    if (coordinatorClient.getBootstrapSnapshot().runGeneration !== initialRunGeneration) {
      restartPageRuntime(false);
      return;
    }
    attachKeymasterRemoteRuntime(host, runtime);
    coordinatorRuntime = runtime;
  });
  // 启动门禁直接使用钱包生命周期快照（细则 §四.1）：不再等待 Storage
  // 控制器就绪。locked/unlocked 表示本地钱包结构可读或可恢复（损坏恢复
  // 由 Vault 入口界面呈现），允许进入 vault-selection；uninitialized 与
  // booting 保持 onboarding，等待 session.state 推进。
  const initialSnapshot = coordinatorClient.getBootstrapSnapshot();
  const storagePhase = applicationBootstrapPhaseForWalletStatus(initialSnapshot.vaultStatus);
  const storageReady = initialSnapshot.vaultStatus === "locked" || initialSnapshot.vaultStatus === "unlocked";
  runWithBootstrapErrorContext({
    stage: "transport",
    operation: "publish-coordinator-activity"
  }, () => host.provide(COORDINATOR_ACTIVITY_CAPABILITY, Object.freeze({
    getIsConnected: () => coordinatorClient.getIsConnected(),
    sendActivity: () => coordinatorClient.sendActivity()
  })));
  const bootstrapStatus = runWithBootstrapErrorContext({
    stage: "storage-status",
    operation: "create-bootstrap-status"
  }, () => createApplicationBootstrapStatus({
    phase: storagePhase,
    storageReady,
    vaultCapabilityReady: false,
    hasUnlockedActiveKey: false,
    vaultSelectionReady: false,
    ownerAppsReady: false,
    connectAppsReady: false
  }));
  runWithBootstrapErrorContext({
    stage: "storage-status",
    operation: "publish-bootstrap-status"
  }, () => host.provide(APPLICATION_BOOTSTRAP_READY_CAPABILITY, bootstrapStatus.service));
  runWithBootstrapErrorContext({
    stage: "storage-status",
    operation: "register-shell-resources"
  }, () => registerApplicationBootstrapResource(host.capabilities.get(RESOURCE_REGISTRY_CAPABILITY), bootstrapStatus.service));

  const fullCatalog = [...WEB_PLUGIN_CATALOG];

  let vaultSelectionPromise: Promise<void> | undefined;
  let ownerAppsPromise: Promise<void> | undefined;
  let vaultSelectionReady = false;
  let ownerAppsReady = false;
  let connectAppsReady = false;
  let storageReadyForBootstrap = storageReady;
  let sessionStateOff: (() => void) | undefined;
  let ownerAssemblyGeneration = 0;
  // connect() 已经完成 hello 和 topic baseline；以此刻 Coordinator 的
  // 权威快照作为 observed baseline。否则首次 session.state baseline 会把
  // 启动阶段刚同步过的同一身份误判为一次 owner 切换，重入
  // runOwnerAndConnectStages，并在旧实例仍 starting 时触发 StartupCapabilityError。
  let observedRuntimeIdentity = runtimeIdentityFromSnapshot(coordinatorClient.getBootstrapSnapshot());
  let observedRuntimeIdentityKey = runtimeIdentityKeyFor(observedRuntimeIdentity);

  function runtimeIdentityKeyFor(identity: RuntimeIdentityTransition): string {
    return `${identity.vaultStatus}|${identity.ownerPublicKeyHex ?? ""}|${identity.runGeneration}`;
  }

  /**
   * Owner 阶段可能由 storage-ready 回调先于 `session.state` baseline 触发。
   * 在装配 owner 插件前，把当前 Coordinator 快照先提交给 Host，并立即
   * 更新 observed baseline；这样随后到达的同一身份事件只会刷新目录，
   * 不会把正在启动的 owner 阶段误判为第二次身份切换并停掉。
   */
  let runtimeIdentitySyncPromise: Promise<void> | undefined;
  const synchronizeRuntimeIdentityBeforeOwnerStage = (): Promise<void> => {
    if (runtimeIdentitySyncPromise) return runtimeIdentitySyncPromise;
    const task = (async () => {
      const next = runtimeIdentityFromSnapshot(coordinatorClient.getBootstrapSnapshot());
      const nextKey = runtimeIdentityKeyFor(next);
      if (nextKey === observedRuntimeIdentityKey) return;
      observedRuntimeIdentity = next;
      observedRuntimeIdentityKey = nextKey;
      await withBootstrapErrorContext({
        stage: "coordinator",
        operation: "synchronize-runtime-identity-before-owner-stage",
      }, () => host.transitionRuntimeIdentity(next));
    })().finally(() => {
      if (runtimeIdentitySyncPromise === task) runtimeIdentitySyncPromise = undefined;
    });
    runtimeIdentitySyncPromise = task;
    return task;
  };

  const currentActiveKey = (stage: BootstrapErrorStage = "coordinator"): { unlocked: boolean; activePublicKeyHex?: string } =>
    runWithBootstrapErrorContext({
      stage,
      operation: "read-active-key-state"
    }, () => {
      const snapshot = coordinatorClient.getBootstrapSnapshot();
      const unlocked = snapshot.vaultStatus === "unlocked" && typeof snapshot.activePublicKeyHex === "string";
      return { unlocked, activePublicKeyHex: unlocked ? snapshot.activePublicKeyHex : undefined };
    });

  const updateBootstrapStatus = (
    patch: Partial<ApplicationBootstrapSnapshot>,
    stage: BootstrapErrorStage = "bootstrap"
  ): void => {
    runWithBootstrapErrorContext({ stage, operation: "update-bootstrap-status" }, () => {
      bootstrapStatus.set({ ...bootstrapStatus.service.snapshot(), ...patch });
    });
  };

  // Phases below are UI projections; registration and startup belong to the dependency graph.
  const refreshRuntime = async (stage: BootstrapErrorStage, retryFailed = false): Promise<void> => {
    if (retryFailed) {
      for (const plugin of fullCatalog) {
        if (host.state(plugin.id).kind === "failed") {
          await withBootstrapErrorContext({ stage, pluginId: plugin.id, operation: "retry-plugin" }, () => host.retry(plugin.id));
        }
      }
    }
    await getWebLoomHost(host).reconcile();
  };

  const runOwnerAndConnectStages = async (retryFailed = false): Promise<void> => {
    await synchronizeRuntimeIdentityBeforeOwnerStage();
    const active = currentActiveKey("owner-apps-ready");
    if (!active.unlocked) return;
    if (ownerAppsPromise) return ownerAppsPromise;
    const generation = ownerAssemblyGeneration;
    const isCurrentOwnerGeneration = (): boolean =>
      generation === ownerAssemblyGeneration && currentActiveKey("owner-apps-ready").unlocked;
    const stagePromise = (async () => {
      updateBootstrapStatus({ phase: "vault-selection", hasUnlockedActiveKey: true }, "owner-apps-ready");
      if (!isCurrentOwnerGeneration()) return;
      await refreshRuntime("owner-apps-ready", retryFailed);
      if (!isCurrentOwnerGeneration()) return;
      ownerAppsReady = true;
      updateBootstrapStatus({ phase: "owner-apps-ready", hasUnlockedActiveKey: true, ownerAppsReady: true }, "owner-apps-ready");
      await refreshRuntime("connect-apps-ready", retryFailed);
      if (!isCurrentOwnerGeneration()) return;
      connectAppsReady = true;
      runWithBootstrapErrorContext({
        stage: "connect-apps-ready",
        operation: "assert-startup-capabilities"
      }, () => assertWebStartupContract(host));
      updateBootstrapStatus({
        phase: "connect-apps-ready",
        hasUnlockedActiveKey: true,
        ownerAppsReady,
        connectAppsReady
      }, "connect-apps-ready");
    })();
    ownerAppsPromise = stagePromise;
    try {
      await stagePromise;
    } catch (error) {
      if (ownerAppsPromise === stagePromise) {
        ownerAppsPromise = undefined;
        updateBootstrapStatus({
          phase: "error",
          storageReady: true,
          vaultCapabilityReady: host.capabilities.has(VAULT_SERVICE_CAPABILITY) && host.capabilities.has(VAULT_WALLET_STATE_CAPABILITY),
          hasUnlockedActiveKey: currentActiveKey("owner-apps-ready").unlocked,
          vaultSelectionReady,
          ownerAppsReady,
          connectAppsReady,
          error: formatStartupErrorSummary(error)
        }, "owner-apps-ready");
      }
      throw error;
    }
  };

  const enterVaultSelectionStage = async (retryFailed = false): Promise<void> => {
    if (!storageReadyForBootstrap) return;
    if (vaultSelectionPromise) return vaultSelectionPromise;
    vaultSelectionPromise = (async () => {
      updateBootstrapStatus({ phase: "vault-selection", storageReady: true }, "vault-selection");

      runWithBootstrapErrorContext({
        stage: "vault-selection",
        operation: "validate-plugin-catalog"
      }, () => host.validateManifestSet(fullCatalog));
      await refreshRuntime("vault-selection", retryFailed);
      runWithBootstrapErrorContext({
        stage: "vault-selection",
        operation: "assert-vault-capabilities"
      }, () => host.assertCapabilities(WEB_STARTUP_REQUIRED_CAPABILITIES, { phase: "vault-selection" }));
      vaultSelectionReady = true;
      const active = currentActiveKey("vault-selection");
      updateBootstrapStatus({
        phase: "vault-selection",
        storageReady: true,
        vaultCapabilityReady: true,
        hasUnlockedActiveKey: active.unlocked,
        vaultSelectionReady: true
      }, "vault-selection");
      if (active.unlocked) await runOwnerAndConnectStages(retryFailed);
    })();
    try {
      await vaultSelectionPromise;
    } catch (error) {
      vaultSelectionPromise = undefined;
      updateBootstrapStatus({
        phase: "error",
        storageReady: true,
        vaultCapabilityReady: host.capabilities.has(VAULT_SERVICE_CAPABILITY) && host.capabilities.has(VAULT_WALLET_STATE_CAPABILITY),
        hasUnlockedActiveKey: currentActiveKey("vault-selection").unlocked,
        vaultSelectionReady,
        ownerAppsReady,
        connectAppsReady,
        error: formatStartupErrorSummary(error)
      }, "vault-selection");
      throw error;
    }
  };

  const retryApplicationBootstrap = async (): Promise<void> => {
    if (!storageReadyForBootstrap) return;
    await enterVaultSelectionStage(true);
    if (currentActiveKey("vault-selection").unlocked) await runOwnerAndConnectStages(true);
  };
  runWithBootstrapErrorContext({
    stage: "vault-selection",
    operation: "publish-bootstrap-retry"
  }, () => bootstrapStatus.setRetry(retryApplicationBootstrap));


  runWithBootstrapErrorContext({
    stage: "storage-onboarding",
    operation: "validate-plugin-catalog"
  }, () => host.validateManifestSet(fullCatalog));
  await withBootstrapErrorContext({ stage: "bootstrap", operation: "register-all-plugins" },
    () => host.registerAll(fullCatalog));
  if (storageReadyForBootstrap) {
    await enterVaultSelectionStage();
  }
  // 尚未就绪时由 session.state 处理器在钱包进入 locked/unlocked 后推进。

  let sessionTransitionTail = Promise.resolve();
  const handleSessionStateChanged = async (): Promise<void> => {
    // session.state 可能已经排队，而页面在这段时间内主动 disconnect
    // 并建立了新的 Runtime。旧事件不能继续让 Host enable storage；否则
    // 正常的 late result 会被误报成启动错误并污染浏览器 console。
    const runtimeAtStart = coordinatorClient.getRuntimeHandle();
    const isCurrentConnection = (): boolean => Boolean(
      !pageLifecycleClosed
      && runtimeAtStart
      && coordinatorClient.getIsConnected()
      && coordinatorClient.getRuntimeHandle() === runtimeAtStart,
    );
    if (!isCurrentConnection()) return;
    // Reconnect creates a new RuntimeHandle even when the owner is unchanged.
    // The adapter must follow that connection: refreshing its old, disconnected
    // handle leaves restored Worker services invisible to Window consumers.
    if (runtimeAtStart !== coordinatorRuntime) {
      attachKeymasterRemoteRuntime(host, runtimeAtStart!);
      coordinatorRuntime = runtimeAtStart!;
    }
    try {
      await withBootstrapErrorContext({
        stage: "coordinator",
        operation: "handle-session-state"
      }, async () => {
        if (!isCurrentConnection()) return;
    const nextIdentity = runWithBootstrapErrorContext({
      stage: "coordinator",
      operation: "read-runtime-identity"
    }, () => runtimeIdentityFromSnapshot(coordinatorClient.getBootstrapSnapshot()));
    const nextKey = runtimeIdentityKeyFor(nextIdentity);
    const identityChanged = nextKey !== observedRuntimeIdentityKey;
    const ownerIdentityChanged = observedRuntimeIdentity.vaultStatus !== nextIdentity.vaultStatus
      || (observedRuntimeIdentity.ownerPublicKeyHex ?? "") !== (nextIdentity.ownerPublicKeyHex ?? "")
      || observedRuntimeIdentity.runGeneration !== nextIdentity.runGeneration
      || observedRuntimeIdentity.runGeneration !== nextIdentity.runGeneration;

    // Worker 运行单元属于 session 世代；Coordinator client 在世代切换时
    // 会先清空旧后台快照，Host 必须立即重新投影，不能等下一条 unit 事件。
    runWithBootstrapErrorContext({
      stage: "coordinator",
      operation: "refresh-runtime-unit-snapshots"
    }, () => host.refreshRuntimeUnitSnapshots());
    if (!isCurrentConnection()) return;
    if (!identityChanged) {
      const active = currentActiveKey("coordinator");
      if (vaultSelectionReady) {
        updateBootstrapStatus({ hasUnlockedActiveKey: active.unlocked }, "coordinator");
        if (active.unlocked && !connectAppsReady) await runOwnerAndConnectStages();
      }
      return;
    }

    observedRuntimeIdentityKey = nextKey;
    observedRuntimeIdentity = nextIdentity;
    const staleOwnerAssembly = ownerIdentityChanged ? ownerAppsPromise : undefined;
    if (ownerIdentityChanged) {
      // 这不是用户 disable：意图保持不变，但当前 Window owner 实例和
      // 资产工作区必须立刻从所有入口消失，不能等待网络 teardown。
      ownerAssemblyGeneration += 1;
      ownerAppsPromise = undefined;
      ownerAppsReady = false;
      connectAppsReady = false;
        updateBootstrapStatus({
          hasUnlockedActiveKey: nextIdentity.vaultStatus === "unlocked",
          ownerAppsReady: false,
          connectAppsReady: false,
          phase: applicationBootstrapPhaseForStorageReadiness(storageReadyForBootstrap)
        }, "coordinator");
    }

    // transitionRuntimeIdentity 的同步前半段会在此调用返回前撤销旧
    // owner Scope；await 部分只等待有界异步清理，再按新身份重建实例。
    await withBootstrapErrorContext({
      stage: "coordinator",
      operation: "transition-runtime-identity",
      context: { identityChanged, ownerIdentityChanged }
    }, () => host.transitionRuntimeIdentity(nextIdentity));
    if (!isCurrentConnection()) return;
    await staleOwnerAssembly?.catch(() => undefined);

    if (!storageReadyForBootstrap && (nextIdentity.vaultStatus === "locked" || nextIdentity.vaultStatus === "unlocked")) {
      storageReadyForBootstrap = true;
      updateBootstrapStatus({ phase: "vault-selection", storageReady: true }, "coordinator");
      await enterVaultSelectionStage();
      if (!isCurrentConnection()) return;
    }
    if (!vaultSelectionReady) return;
    const active = currentActiveKey("coordinator");
    updateBootstrapStatus({ hasUnlockedActiveKey: active.unlocked }, "coordinator");
    if (active.unlocked && !connectAppsReady) await runOwnerAndConnectStages();
      });
    } catch (error) {
      // disconnect/reconnect 是合法的生命周期路径；若错误来自已失效的
      // Runtime，仅丢弃该旧事件。当前 Runtime 仍有效时继续上抛，让统一
      // bootstrap error 通道暴露真实故障。
      if (!isCurrentConnection()) return;
      throw error;
    }
  };

  sessionStateOff = runWithBootstrapErrorContext({
    stage: "coordinator",
    operation: "subscribe-session-state"
  }, () => coordinatorClient.subscribeTopic("session.state", (event) => {
    if (event.type !== "session.state.changed") return;
    if (pageLifecycleClosed) return;
    // session.state 事件顺序就是身份世代顺序；串行处理可避免 A -> B
    // 的旧异步阶段在 B -> A 时覆盖新阶段状态。
    sessionTransitionTail = sessionTransitionTail.catch(() => undefined)
      .then(handleSessionStateChanged)
      .catch((error) => {
        if (coordinatorClient.getBootstrapSnapshot().vaultStatus !== "locked") updateBootstrapStatus({
          phase: "error", error: formatStartupErrorSummary(error)
        }, "coordinator");
        console.error("[bootstrap] session identity transition failed", error);
        throw error;
      });
    void sessionTransitionTail.catch(() => undefined);
  }));
  host.rootScope.onRevoke(sessionStateOff);

    return host;
  } catch (error) {
    disposePageLifecycle();
    throw attachBootstrapErrorContext(error, {
      stage: "bootstrap",
      operation: "bootstrap"
    });
  }
}
