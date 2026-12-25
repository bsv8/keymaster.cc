import { PaymentPreviews } from "./paymentPreviews.js";
import type { BitfsConnectService, MsFileConnectFiles, MsFileFileService } from "@keymaster/contracts";
import { planApplicationPayment } from "./applicationPayment.js";
import { Transaction } from "@bsv/sdk";
import { applicationPublicKey, applicationMessageDigest } from "keymaster-connect/signing";
import { DomainQueryError, builtInDomainServer, queryDomain, resolveTrustedPublisherPublicKey, type DomainDirectory, type DomainQuery, type DomainService } from "./domain.js";
import { withBudgetLease, applicationKey, permissionKeyFor, authorizationSettingsKey, defaultAuthorizationSettings, evaluatePaymentBudget, parseAuthorizationSats, relevantBudgetFacts, resolveEffectiveLimits, sameRelevantBudgetFacts, shouldAutoApprove } from "./applicationPermissions.js";
import { classifyDomainIntent, DOMAIN_INTENT_CONTENT_TYPE, parseDomainIntent } from "./domainIntent.js";
import { buildPaymentPlan, interpretFrozenPayment } from "./paymentInterpreters/index.js";
import { paymentFailureReason } from "./paymentFailure.js";
import { signBmapTemplateDigest, type BmapPlan } from "./paymentInterpreters/bmap.js";
import { requireQuoteHeight, type DomainQuotePlan } from "./paymentInterpreters/domainQuote.js";
import type { BuiltPayment } from "./paymentInterpreters/types.js";
import { verifyLoginPublicationProof, PublicationProofValidationError } from "./publicationProof.js";
import { builtinApps, projectNetworkIdentity, sameNetworkIdentity, usedRecordId, type NetworkIdentity } from "@keymaster/contracts";
import { requireUnlockedWalletIdentity, traceDev, assertMsFileFileName, MsFileVolumeError } from "@keymaster/contracts";
import { compareAppVersions } from "app-manifest-protocol";
import { launchRecordKey } from "./storage/protocolStorageRepository.js";
import { createProviderDispatch } from "./providerDispatch.js";
import { KeymasterConnectReceiver, type ReceiverRequest } from "keymaster-connect/server";
import type * as ConnectPublic from "keymaster-connect/protocol";
import type { ProtocolResultMessage } from "keymaster-connect/protocol";
import { msfileReadCancelled, msfileReadError, msfileReadInterrupted, toPublicMsFileReadStatus } from "./msfileReadStatus.js";
// packages/plugin-connect/src/connectService.ts
// 钱包 Connect 宿主：解锁/授权 UI 调度、串行执行、Vault 与实际业务、持久责任。
// Client/Receiver 的协议校验、来源/绑定、在途去重与封包统一由独立 KeymasterConnect 实现。
// 历史费用池执行代码保留责任处理用途，不代表公开 Connect v1 开放费用池。
//
// 设计缘由（施工单 2026-06-27 001 硬切换 + 施工单 2026-06-28 002 硬切换 +
// Connect Storage 施工单）：
//   - 会话锁状态 (`ProtocolPopupLockState`) 与请求状态 (`ProtocolCommandPhase`)
//     分层；不再共享一个中心 phase。
//   - 内部数据：
//       * `requestsByRecordId: Map<recordId, RequestRecord>`：所有活
//         请求 + 终态历史；唯一真相源。
//       * `executionQueue: recordId[]`：按入队顺序 FIFO 的已确认队列。
//       * `executingRecordId`：当前唯一正在执行的 recordId（null = 空）。
//       * `timersByRecordId: Map<recordId, ConfirmTimeoutState>`：每条
//         confirming request 独立的 timeout 信息。
//       * `lockState: "locked" | "unlocked"`：会话级状态，UI 用此决定
//         渲染锁屏页还是主 popup 页面。
//   - 新 request 到达 → 立即建独立 record，按 lockState + auto-approve
//     决定初始 phase：
//       * locked + manual → `waiting_unlock_manual`
//       * locked + auto → `waiting_unlock_auto`
//       * unlocked + manual → `confirming`（启动 timeout）
//       * unlocked + auto → `queued`
//   - 本类消费 Receiver 已验证的请求，internalExecutionParams 再附加内部钱包上下文。
//     `walletPublicKeyHex` 只属于内部执行 DTO，外部 wire 不接受钱包或网络选择字段。
//     accept 阶段同步预校验 session 真值（fail-fast）：
//       - session 不存在 / 已 revoke / origin 不匹配 / owner key 不 ready
//         → 直接 phase=failed，对外回 user_rejected / invalid_origin；
//       - 不进 waiting_unlock / confirming / 解锁 UI。
//   - **owner 唯一真值 = `ownerPublicKeyHex`**：`ownerKeyId` **不**出现
//     在 record / result payload / 内部 pendingOp 字段里。执行时按
//     `session.ownerPublicKeyHex` 查 walletState.getKey() 拿当前 vault 内
//   - record 在创建时立即绑定 `walletPublicKeyHex` + `ownerPublicKeyHex`；
//     record 生命周期内**不**可漂移。执行阶段再次校验 session 仍有效
//     （logout 后同 session 下旧 request 后续执行必须失败）。
//   - `feepool` 持久化 key 维度补 `ownerPublicKeyHex`：
//     `${origin}::${ownerPublicKeyHex}::${counterpartyPublicKeyHex}`，
//     同 origin 不同 owner 不再串池。
//   - `cancel(id)` 按 `source + origin + transportRequestId` 命中具体
//     request；命中后转 rejected，并写本地 `failureReason=client_canceled`；
//     对外仍回原 request 的 user_rejected。
//   - 在途 `requestId` 去重由 Receiver 唯一持有，业务卡不再维护第二套协议判定。
//   - 解锁后批量推进：所有 `waiting_unlock_*` 一次性扫描，manual →
//     `confirming`（启动 timeout），auto → `queued`。
//   - 全局串行执行：每条确认 / auto 的 request 进 `executionQueue`；
//     `drainExecutionQueue` 单独调度，同一时刻只允许一条 `executing`。
//   - relock 硬收口：`confirming` 全部回到 `waiting_unlock_manual` 并清
//     timeout；queued 保持；executing 当前这一条允许跑完；执行器暂停
//     取新任务，直到再次 unlocked。
//   - 不做按资源加锁；不做无条件完全并发。
//   - popup 卸载 / 刷新 → 所有 pending feepool operation 立即失效；
//     endSession 把所有未终态 request 强制收尾为 rejected。
//
// 隐私边界：余额不足 / 费用池缺失 / 业务文档 不可用 / 未知 op / 跨 origin
// operationId，**全部**对外回 `user_rejected`；本地原因只写
// `ProtocolCommandRecord.failureReason`。
//
// Payment 缺少持久幂等账本时必须拒绝；协议运行态清理不能抹除已签责任。
//
// 不依赖 React；可单测。

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { canonicalOrigin } from "@keymaster/contracts";
import {
  PROTOCOL_VERSION,
  LaunchAppViewError,
  type AppBootstrapPayload,
  type ConnectChannelRuntime,
  type ChannelMessageReceivedEvent,
  type ChannelMessageReceivedEventData,
  type ChannelSubscriptionSetParams,
  type ChannelSubscriptionSetResult,
  type ChannelPublishParams,
  type ChannelPublishResult,
  type AppViewContext,
  type BinaryField,
  type CipherDecryptParams,
  type CipherDecryptResult,
  type CipherEncryptParams,
  type CipherEncryptResult,
  type ConnectLoginParams,
  type ConnectLoginResult,
  type ConnectLogoutParams,
  type ConnectLogoutResult,
  type ConnectSessionRecord,
  type FeepoolCommitParams,
  type FeepoolCommitResult,
  type FeepoolPrepareParams,
  type FeepoolPrepareResult,
  type IdentityGetParams,
  type IdentityGetResult,
  type IntentSignParams,
  type IntentSignResult,
  type KeyIdentity,
  type VaultWalletState,
  type LaunchAppViewInput,
  type LaunchAppViewResult,
  type MethodParams,
  type MethodResult,
  type OwnerExecutionRuntime,
  type SessionRuntimeBootstrap,
  type P2pkhProtocolAdapter,
  type P2pkhTransferAssetId,
  type PaymentPayParams,
  type PaymentPayResult,
  type PaymentStatusParams,
  type PaymentStatusResult,
  type ProtocolConnectPaymentRecord,
  type ProtocolClosingMessage,
  type ConnectCommandFeedState,
  type ProtocolCommandRecord,
  type ConnectAuthSnapshot,
  type ProtocolError,
  type ProtocolErrorCode,
  type ProtocolFailureReason,
  type ProtocolFeePoolAction,
  type ProtocolFeePoolDeliveryRecord,
  type ProtocolFeePoolRecord,
  type ProtocolLockSummary,
  PROTOCOL_METHODS,
  type ProtocolMethod,
  type ProtocolOriginSettings,
  type ProtocolOriginSettingsRecord,
  type ProtocolPopupLockState,
  type ProtocolReadyMessage,
  type ConnectService,
  type ProtocolSessionPhase,
  type ConnectSessionSnapshot,
  type ConnectStorageRepository,
  type ConnectMsFileReadRecord,
  type ApplicationActivityOperationRecord,
  type ApplicationActivitySessionRecord,
  type MsFileService,
  type MsFileConnectAppContext,
  type MsFileStatResult,
  type MsFileReadResult,
  type VaultService
} from "@keymaster/contracts";
import { buildConnectEnvelope, decodeConnectEnvelope } from "@keymaster/contracts";
import type { ApplicationAuthorizationSettings, ConnectApprovalBinding, ConnectApprovalDecision, ConnectAuthorizationAudit, ConnectPaymentBudgetFacts, EffectiveApplicationAuthorizationSettings, SettingsService, P2pkhConnectPaymentPreview, P2pkhConnectPaymentPreviewSummary } from "@keymaster/contracts";
import { ProtocolValidationError, internalExecutionParams, validateExactChannel } from "./protocolValidation.js";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  getCompressedPubHexFromPrivHex,
  sha256Bytes,
  signCompactSecp256k1
} from "./protocolCrypto.js";
import { cborDecode, cborEncode, type CborValue } from "./protocolCbor.js";
import { buildAppBootstrapPayload } from "./applicationLaunch.js";
import { bindWalletIdentity } from "@keymaster/contracts";
import type { FeepoolPendingOpsMap } from "./feepoolOperations.js";
import {
  calcTxidFromRawTxHex,
  feePoolInputOutpoints,
  feePoolInputTxids,
  feePoolOutputFacts,
  type FeePoolTransactionSigner,
  sdkBuildInitialDraftSpendTx,
  sdkClientSignInitialSpendTx,
  sdkClientSignUpdatedSpendTx,
  sdkLoadDraftSpendTx,
  sdkVerifyServerInitialSpendSig,
  sdkVerifyServerUpdateSig,
  FINAL_LOCKTIME
} from "./feepoolSdk.js";

/** 公开资产标识 -> p2pkh 内部 assetId（施工单 2026-09-18 001）。 */
function toInternalP2pkhAssetId(
  assetId: P2pkhTransferAssetId
): "bsv" | "bsvtest" {
  return assetId === "bsv-testnet" ? "bsvtest" : "bsv";
}

/**
 * 费用池 poolKey。
 *
 * 设计缘由（施工单 2026-09-18 001）：mainnet 保持旧 3 段 key 形状，
 * 不迁移历史池；testnet 追加 `::bsv-testnet` 后缀，主网与 testnet 不串池。
 */
function feePoolKeyFor(
  origin: string,
  ownerPublicKeyHex: string,
  counterpartyPublicKeyHex: string,
  assetId: P2pkhTransferAssetId
): string {
  const base = `${origin}::${ownerPublicKeyHex}::${counterpartyPublicKeyHex}`;
  return assetId === "bsv-testnet" ? `${base}::bsv-testnet` : base;
}

/**
 * 确认超时缺省秒数（施工单 003 硬切换：per-origin 确认超时）。
 *
 * 设计缘由：
 *   - 缺省 30 秒是 per-origin 策略的保守默认值；业务文档 / 缓存 / UI 都按
 *     "空 / 非整数 / <= 0 → 30" 规范化。
 *   - 不引入"关闭 timeout"语义：用户明确要 timeout，0 / 负数 / 空 都
 *     不视为"关闭"，而是回退到缺省 30。
 */
const DEFAULT_CONFIRM_TIMEOUT_SECONDS = 30;

/**
 * 把 业务文档 读到的 origin 记录补齐新字段默认值。**纯函数**；不改入参，不读 业务文档。
 */
function normalizeOriginSettings(
  rec: ProtocolOriginSettingsRecord | null | undefined,
  origin: string
): ProtocolOriginSettingsRecord {
  return {
    ...rec,
    origin,
    identityAutoApproveEnabled: rec?.identityAutoApproveEnabled ?? false,
    cipherAutoApproveEnabled: rec?.cipherAutoApproveEnabled ?? false,
    confirmTimeoutSeconds:
      rec?.confirmTimeoutSeconds && rec.confirmTimeoutSeconds > 0
        ? rec.confirmTimeoutSeconds
        : DEFAULT_CONFIRM_TIMEOUT_SECONDS,
    updatedAt: rec?.updatedAt ?? 0
  };
}

export interface ConnectExecutionLease {
  /** Pending user decisions release the global execution slot, then rejoin its FIFO before continuing. */
  waitForUser<T>(wait: () => Promise<T>): Promise<T>;
}
/** ConnectService 构造依赖。 */
function isFileMethod(method: string): boolean {
  return method.startsWith("msfile.") || method.startsWith("bitfs.");
}

export interface ConnectServiceDeps {
  /** 提供实例撤销时立即失效，早于异步 dispose。 */
  runtimeSignal?: AbortSignal;
  walletOrigin?: string;
  getChain?: () => import("@keymaster/contracts").WocService | undefined;
  chainHeight?: Pick<import("@keymaster/contracts").ChainHeightReader, "subscribe" | "readFreshTip"> & {
    get(): import("@keymaster/contracts").ChainHeightSnapshot | undefined;
  };
  getChainBroadcast?: () => import("@keymaster/contracts").WocWorkerBroadcastService | undefined;
  runChainBroadcast?: <T>(signal: AbortSignal | undefined, submit: (signal: AbortSignal) => Promise<T>) => Promise<T>;
  runConnectRequest?: (execute: (lease: ConnectExecutionLease) => Promise<void>) => Promise<void>;
  vault: Pick<VaultService, "status" | "getCurrentKey" | "createActiveKeyCrypto" | "createAppViewSession" | "disposeAppViewSession" | "lock">;
  walletState: VaultWalletState;
  /**
   * 协议存储 业务文档（command-history / durable-policy / sessions）。生产 manifest
   * 必须注入；测试可传内存 fake。独立构造时缺失绑定只允许读路径安全降级，
   * 必要写入会抛错。
   */
  paymentPreviews?: PaymentPreviews;
  storageRepository?: ConnectStorageRepository;
  domains?: DomainDirectory;
  /**
   * 可选 P2PKH 业务适配。manifest 从 plugin-p2pkh 暴露的 `p2pkh.service`
   * capability 取值注入；缺时 `p2pkh.transfer` 走 internal_error。
   */
  p2pkhService?: P2pkhProtocolAdapter;
  /** 延迟解析 P2PKH capability；允许 Protocol 先于 owner-apps 装配。 */
  getP2pkhService?: () => P2pkhProtocolAdapter | undefined;
  /** Session Window 使用的已验证 Connect Channel facade。 */
  connectChannelRuntime?: ConnectChannelRuntime;
  /**
   * Optional MSFile platform capability（可选 MSFile 平台能力）。
   * 缺失时只让 `msfile.*` fail closed；不得影响其他方法族。
   */
  msfileService?: MsFileService;
  getMsfileService?: () => MsFileFileService | undefined;
  getMsfileFiles?: () => import("@keymaster/contracts").MsFileConnectFiles | undefined;
  getBitfsService?: () => BitfsConnectService | undefined;
  /** Keymaster 本地 catalog resolver；不得反向依赖 plugin-market。 */
  /** 延迟读取 resolver，避免 protocol -> apps capability 初始化循环。 */
  /** 自定义 source window（默认取 `window.opener`）。 */
  resolveOpener?: () => Window | null;
  /** 自定义 ready 发送目标（默认 `target.postMessage(msg, "*")`）。 */
  postReady?: (target: Window, msg: ProtocolReadyMessage) => void;
  /** 自定义 result 发送（默认 `target.postMessage(msg, origin)`）。 */
  postResult?: (target: Window, origin: string, msg: unknown) => void;
  /**
   * 自定义 closing 发送（默认 `target.postMessage(msg, "*")`）。依赖中暴露
   * 这条通道是为了让 ProtocolPopupPage 在页面卸载路径上复用同一幂等门禁。
   */
  postClosing?: (target: Window, msg: ProtocolClosingMessage) => void;
  /**
   * vault 锁状态变化时由 vault 调用，service 用此同步 lockState。
   * 缺省依赖 vault.status() 同步查询。
   */
  notifyLockChanged?: () => void;
  /**
   * 自定义 ID 生成器。默认用 `crypto.randomUUID()`；测试可注入稳定 id。
   */
  generateId?: () => string;
  /* ============== Session Window（施工单 2026-06-29 001） ============== */
  /**
   * 当前 Session Window 启动模式。`undefined` 时按 `connect` 走。
   * 设计缘由：mode 在启动期由 URL `?boot=appView` 一次性解析；service
   * 不再次解析——避免 URL 被中途篡改。
   */
  bootMode?: "connect" | "appView" | "sandbox";
  /**
   * 沙箱实例身份（仅 bootMode=sandbox）：来自宿主已验证应用单与实例认领，
   * 不是应用自报。login 直接以此为已验证身份（无 URL 证明），会话受众为
   * 逻辑 aud `keymaster-app:<appPublicKeyHex>`。
   */
  sandboxIdentity?: {
    instanceId?: string;
    appPublicKeyHex: string;
    appVersion: string;
    name: string;
    description: string;
    manifestSeedHashHex: string;
    manifestRaw: Uint8Array;
  };
  /**
   * apps.launch 宿主实现：验证应用单、版本下限、实例仲裁、完整获取启动
   * 资源并在调用方所属钱包窗口建立沙箱实例。失败以带 code 的错误抛出
   * （apps_launch_* 码），由服务映射为协议错误。
   */
  sandboxLaunch?: (input: {
    manifestRaw?: Uint8Array;
    manifestSeedHashHex?: string;
    callerAppPublicKeyHex?: string;
    signal?: AbortSignal;
  }) => Promise<{ status: "launched" | "focused"; appPublicKeyHex: string; manifestSeedHashHex: string }>;
  /**
   * 沙箱窗口桥（仅宿主装配注入）：按来源窗口找到所属钱包页面，
   * 在该页面创建沙箱 iframe 并经端口顺序交付已验证文件。
   */
  sandboxBridge?: {
    ownerForSource(source: unknown): string | undefined;
    openSandbox(owner: string, request: { instanceId: string; title: string; aud: string; cfg: import("keymaster-sandbox").SandboxLoaderConfig }): Promise<{ sourceId: string }>;
    startSandbox(owner: string, request: { sourceId: string; instanceId: string }): void;
    sendSandboxFile(owner: string, request: { sourceId: string; instanceId: string; seedHashHex: string; mime: string; bytes: ArrayBuffer }): Promise<void>;
    closeSandbox(owner: string, request: { sourceId: string; instanceId: string }): void;
  };
  /** 主钱包接管新 App 的独立 Receiver/运行上下文，不经窗口 bootstrap。 */
  getApplicationOpenMode?: () => import("@keymaster/contracts").ApplicationOpenMode;
  reserveApplicationView?: (input: { id: string; title: string; origin: string; mode: import("@keymaster/contracts").ApplicationOpenMode; onClose(): void }) => import("@keymaster/contracts").ApplicationView;
  acceptApplicationLaunch?: (payload: AppBootstrapPayload, source: Window, view: import("@keymaster/contracts").ApplicationView) => Promise<void>;
  /** 已有外部运行连接时返回其入口（钱包内点击只提示外部复用，不新建视图）。 */
  focusExistingApplication?: (input: LaunchAppViewInput) => { appUrl: string; external?: boolean } | undefined;
  closeApplicationView?: (source: Window) => void;
  /** 完整删除时清除 Vault 侧该 App 的签名记录（归属列记录；旧无归属行保留）。 */
  deleteVaultSignatureRecordsByApp?: (network: "main" | "test", appPublicKeyHex: string) => Promise<void>;
  /** 全局额度设置服务（缺失时付款 fail-closed）；预算租约在此服务写入队列内串行。 */
  settings?: SettingsService;
  /** 已验证发布的服务 origin 列表（域名意图服务归属确认）；无从确认时返回 undefined。 */
  getApplicationPublicationOrigins?: (appPublicKeyHex: string) => Promise<readonly string[] | undefined>;
  /** Shared main-wallet connection: App logout must not lock the whole wallet. */
  hostedApplication?: boolean;
  applicationLoggedOut?: () => void;
  /** 接收端确认应用身份后通知主钱包宿主；身份信息不从未验证消息直接展示。 */
  applicationIdentified?: (origin: string, appPublicKeyHex: string, verifiedUrl?: string,display?:{name:string;description:string;icon:string}, publication?:import("@keymaster/contracts").AppSourceEntry) => Promise<void>;
  applicationSessionEstablished?: (origin: string, appPublicKeyHex: string, verifiedUrl?: string, display?: { name: string; description: string; icon: string }, publication?: import("@keymaster/contracts").AppSourceEntry) => void;
  /** 同公钥运行占用检查：同步原子声明，冲突时抛错拒绝新的 Connect 认证（Files 自身实例登录除外）。 */
  assertAppLoginAllowed?: (appPublicKeyHex: string, sandboxInstanceId?: string) => void;
  /** 认证在占用声明后失败时释放本次临时占用（宿主核对占用者后才删除）。 */
  releaseAppLoginClaim?: (appPublicKeyHex: string, sandboxInstanceId?: string) => void;
  /** 永久活动记录变更通知（仅标识与修订信号，不含报文正文），供详情页增量刷新。 */
  onActivityChanged?: (change: { applicationKey?: string; sessionId: string; operationId?: string }) => void;

}

/**
 * 内部 request 记录。**唯一真相源**：request store 里每条活记录 + 终态
 * 历史都对应一个 RequestRecord；recordId 与 transport requestId 解耦。
 */
interface RequestRecord {
  executionLease?: ConnectExecutionLease;
  /** 协议权威由独立 Receiver 签发，UI/业务记录不能自行重建。 */
  readonly protocol: ReceiverRequest;
  readonly walletGeneration: string;
  readonly runGeneration: string;
  readonly bindingId?: string;
  /** 永久活动会话与操作关联（创建时固定，结果回填与事实合并直接使用）。 */
  activitySessionId?: string;
  activityOperationId?: string;
  applicationKey?: string;
  /** 建连时验证的 App 公钥快照；缺省表示未经验证的传输，不得继承已有许可。 */
  verifiedAppPublicKeyHex?: string;
  verifiedPublication?: import("@keymaster/contracts").AppSourceEntry;
  verifiedDisplay?:{name:string;description:string;icon:string};
  manualApprovedAt?: number;
  approvalSummary?: string;
  paymentPreview?: import("@keymaster/contracts").P2pkhConnectPaymentPreview;
  paymentStatus?: import("@keymaster/contracts").ConnectPaymentStatus;
  paymentApproval?: (decision: ConnectApprovalDecision | "reject") => void;
  approvalRevision?: number;
  authorizationAudit?: ConnectAuthorizationAudit;
  paymentBudgetFacts?: ConnectPaymentBudgetFacts;
  /** 审批前由钱包生成的冻结业务解释；执行阶段复用同一份解释签发信封。 */
  intentExplanation?: string;
  intentReapproved?: boolean;
  mapPublicationPlan?: BmapPlan;
  networkIdentity: NetworkIdentity;
  /** service 内部稳定主键；与 transport requestId 解耦。 */
  recordId: string;
  /** 顶层 request 报文的 id（transport 关联）。 */
  transportRequestId: string;
  /** 来源 window。 */
  source: Window;
  /** 来源 origin（exact event.origin）。 */
  origin: string;
  method: ProtocolMethod;
  params: MethodParams<ProtocolMethod>;
  /** 当前 phase（request 级状态机）。 */
  phase: ProtocolCommandPhase;
  /** 终态决策；中间态为 "pending"。 */
  decision: "pending" | "approved" | "rejected" | "failed";
  /** 与 `decision` 类似的稳定字符串，给 UI 直接展示用。 */
  status: string;
  /** 当前活跃起点（createdAt / 进入 confirming 的时刻等）。 */
  enteredPhaseAt: number;
  /** 是否被 auto-approve 路径命中（p2pkh / feepool / identity / cipher）。 */
  autoApproved: boolean;
  /**
   * 该 record 所属 connect sessionId（施工单 2026-06-28 002 硬切换）。
   *
   * 关键不变量：所有外部业务方法在 record 创建时立即绑定 sessionId；
   * `connect.login` record 上该字段为空（login 自身负责建 session）。
   * record 生命周期内**不**可漂移；不允许"旧请求漂进新 session"。
   */
  walletPublicKeyHex: string;
  payloadSize?: number;
  /**
   * record 在创建时快照的 owner public key hex（施工单 2026-06-28 002
   * 硬切换：owner 唯一真值）。
   *
   * 业务方法：取自 `connectSession.ownerPublicKeyHex`（由 accept 阶段
   * 预校验 session 真值时同步落到 record）。
   * `connect.login`：用户确认当前唯一钱包后固定为该钱包公钥。
   *
   * 后续写卡**不**再读 walletState.snapshot() / 钱包全局 active key；
   * 旧卡片的 `ownerPublicKeyHex` 字段保持 record 创建时的快照值，不被
   * 污染——即使用户在 popup 会话里切换 active key 也不影响。
   *
   * `ownerKeyId` **不**作为 owner 身份出现在 record / result / 分支
   * 判断里；vault 内部借用句柄按需从 walletState.getKey() 解析。
   */
  ownerPublicKeyHex: string;
  /** 创建时间，unix milliseconds。 */
  createdAt: number;
  /** 最近一次状态更新时间，unix milliseconds。 */
  updatedAt: number;
  /** 终态时间；中间态为 0。 */
  finishedAt: number;
  /** 错误码；终态失败时填写；隐私敏感场景统一 user_rejected。 */
  errorCode: string;
  /** 错误 message；英文。 */
  errorMessage: string;
  /** AbortController owned by the request while provider I/O is running. */
  abortController?: AbortController;
  cancelRequested?: boolean;
  msfileRead?: { key: string; initial: ConnectMsFileReadRecord; existing?: ConnectMsFileReadRecord };
  msfileContinuationApproved?: boolean;
  /** 本地终态原因（写本地）；隐私敏感场景与对外解耦。 */
  failureReason?: ProtocolFailureReason;
  /* ============== 施工单 2026-06-28 001：connect.* 字段 ============== */
  /** Read-only presentation of the receiver's only wallet; not a selection list. */
  connectLoginWallet?: { publicKeyHex: string; label: string };
  connectAuthBackend?: "software";

  /** connect.* auth 是否已经提交过；用于阻止重复提交登录。 */
  connectAuthSubmittedAt?: number;
  /**
   * 标记 record 在 unlock 后**不**走 confirming 视图，直接 queued → executing。
   *
   * 设计缘由（施工单 2026-06-28 001 硬切换 4.3 / 5.1.2）：
   *   - connect.logout：unlocked 路径"可无额外交互"，locked 路径解锁后
   *     也直接入队，不弹额外 UI。
   *   - cipher.* fail-fast：session 预校验失败、locked
   *     路径解锁后直接 queued，让执行阶段抛 user_rejected。
   */
  autoExecuteAfterUnlock?: boolean;
}

/** request 级状态机：扩展开关掉旧 `waiting_unlock` / `waiting_confirm`，新加 `queued` / `timed_out`。 */
export type ProtocolCommandPhase =
  | "waiting_unlock_manual"
  | "waiting_unlock_auto"
  | "confirming"
  | "queued"
  | "executing"
  | "approved"
  | "rejected"
  | "failed"
  | "timed_out";

/** 单条 confirming request 的 timeout 状态。 */
interface ConfirmTimeoutState {
  /** 审批可操作时长；不含 Worker 记录的遮罩时间。 */
  timeoutMs: number;
  /** setInterval handle；每 1s 触发一次 emitFeed 让 UI 倒计时重渲染。 */
  tickHandle: ReturnType<typeof setInterval>;
  /** 起点（epoch ms）；用于 cache-miss clamp 时维持总等待时长稳定。 */
  startedAtMs: number;
  maskTimeAtStartMs: number;
  /**
   * 进入 confirming 时是否走了默认 30s 兜底（true）还是同步 cache
   * 命中（false）。决定 `refreshTimeoutFromOriginConfig` 是否允许
   * 异步 clamp down——`true` 才允许 clamp；`false` 永不热更新。
   * （施工单 2026-06-28 002 硬切换 timeout 收口）
   */
  startedFromFallback: boolean;
}


function requireVaultCommandAccepted(result: Awaited<ReturnType<import("@keymaster/contracts").VaultService["unlock"]>>, operation: string): void {
  if (result.status === "accepted" || result.status === "already-unlocked" || (operation === "lock" && result.status === "ok")) return;
  const message = "message" in result
    ? result.message
    : result.status === "blocked"
      ? (typeof result.reason === "string" ? result.reason : result.reason.fallback)
      : `${operation} failed: ${result.status}`;
  throw new Error(message);
}

const activeMsfileReads = new Set<string>();

/**
 * 终止历史用的付款摘要：保留金额、计划摘要与脚本 SHA-256 摘要，
 * 不保存任何脚本正文（OP_RETURN 数据不得借普通历史落盘）。
 * 运行中的完整预览仍只存在于活动卡片内存；签名/恢复必需材料
 * 由付款账本与交易记录保存，不在此处删除。
 */
export function paymentPreviewHistorySummary(preview: P2pkhConnectPaymentPreview): P2pkhConnectPaymentPreviewSummary {
  const scriptSha256 = (scriptHex: string): string => {
    try {
      const bytes = Uint8Array.from((scriptHex.toLowerCase().match(/../g) || []).map((b) => parseInt(b, 16)));
      return Array.from(sha256Bytes(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      return "";
    }
  };
  let totalSpendSats = preview.businessTotalSats;
  try { totalSpendSats = (BigInt(preview.businessTotalSats) + BigInt(preview.feeSats)).toString(); } catch { /* 保持业务总额 */ }
  return {
    paymentId: preview.paymentId,
    clientRequestId: preview.clientRequestId,
    planDigest: preview.planDigest,
    ...(preview.mapDigest ? { mapDigest: preview.mapDigest } : {}),
    appId: preview.appId,
    appName: preview.appName,
    origin: preview.origin,
    publisherPublicKeyHex: preview.publisherPublicKeyHex,
    businessTotalSats: preview.businessTotalSats,
    changeAmountSats: preview.changeAmountSats,
    feeSats: preview.feeSats,
    totalSpendSats,
    ...(preview.changeScriptHex ? { changeScriptSha256: scriptSha256(preview.changeScriptHex) } : {}),
    outputs: preview.outputs.map((output) => ({
      vout: output.vout,
      valueSats: output.valueSats,
      role: output.role,
      scriptSha256: scriptSha256(output.scriptHex),
    })),
  };
}

export class ConnectServiceImpl implements ConnectService {
  /** 会话级锁状态（施工单 2026-06-27 001 硬切换）。 */
  private lockStateValue: ProtocolPopupLockState = "locked";
  /** 旧 session phase 兼容字段：在多 request 模型下主要用于 "至少有一条 confirming / queued" 的活跃态呈现；详细见 `snapshot()`。 */
  private phase: ProtocolSessionPhase = "waiting";
  private sessionRevision = 0;
  private listeners = new Set<(snap: ConnectSessionSnapshot) => void>();
  private feedListeners = new Set<(state: ConnectCommandFeedState) => void>();

  /**
   * 当前 origin（exact event.origin，**不**归一化）。
   *
   * 与旧"绑定 source 后才能 set currentOrigin"语义不同：现在每条
   * request 独立建记录 + 各自 origin；currentOrigin 表示最近一条
   * request 的 origin，UI 用其展示"当前服务哪个站点"。
   */
  private currentOriginValue: string | null = null;
  /** 当前 origin 下的命令流（最新在前；按 updatedAt desc）。 */
  private feedCommands: ProtocolCommandRecord[] = [];
  /** 命令流 业务文档 是否可用。false 时 UI 顶部显示"历史不可用"。 */
  private historyAvailableFlag: boolean;
  /**
   * 业务文档 加载按 origin 隔离的 in-flight promise map（施工单 2026-06-27 002
   * 反馈修复）。
   *
   * 旧实现用单一全局 `historyLoadInFlight: Promise<void> | null`，复
   * 用条件是"currentOriginValue === origin"——这个条件在 acceptRequest
   * 里已被改成新 origin，结果旧 origin 的 in-flight 会被新 origin 错
   * 误复用。新实现按 origin key 隔离：同 origin 复用 in-flight；不同
   * origin 各自独立，配合 `historyLoadToken` 防旧批次晚到回写。
   */
  private historyLoadInFlightByOrigin: Map<string, Promise<void>> = new Map();
  /**
   * 历史加载当前批次的递增 token；切换 origin / 重新触发时递增。旧 token
   * 晚到的批次结果直接丢弃，**不**回写当前视图。
   */
  private historyLoadToken: number = 0;

  /**
   * request store（施工单 2026-06-27 001 硬切换）。
   *
   * 所有活请求 + 终态历史都在这里。每条 key 是内部 recordId。
   * 值是 RequestRecord（带 phase）。
   *
   * 旧 `binding` / `currentRecordId` / `pendingRequestSnapshot` / `timeoutRecordId`
   * 全部收敛到这里。
   */
  private requestsByRecordId: Map<string, RequestRecord> = new Map();

  /** 已确认待执行的 recordId 队列（FIFO）。 */
  private executionQueue: string[] = [];

  /** 当前正在执行的 recordId；同一时刻最多 1。 */
  private executingRecordId: string | null = null;
  /** Prevent concurrent drain calls from racing before executingRecordId is set. */
  private drainingExecutionQueue = false;

  /** 每条 confirming request 独立的 timeout 状态。 */
  private timersByRecordId: Map<string, ConfirmTimeoutState> = new Map();
  private screenStateOff?: () => void;

  /** feepool pending operations：仅本 popup 会话内存有效，endSession 清空。 */
  private pendingOps: FeepoolPendingOpsMap = new Map();

  /**
   * origin 配置内存 cache（同步 auto-approve 判断用）。
   */
  private originCache: Map<string, ProtocolOriginSettingsRecord> = new Map();

  /** popup 当前会话是否已经向 opener 发过 `closing`。 */
  /** auth 页触发的解锁是否还在进行中；用于抑制全局 unlock 批量推进。 */
  private authUnlockInProgress: string | null = null;

  /* ============== Session Window（施工单 2026-06-29 001） ============== */
  /**
   * 当前 Session Window boot mode。
   *
   * 设计缘由：
   *   - 一次性解析，**不**可变；URL 中的 `?boot=appView` 在 popup 挂载时
   *     解析一次并通过 deps.bootMode 注入；service 不再二次解析 URL。
   *   - 缺省 `connect`。
   */
  private readonly bootModeValue: "connect" | "appView" | "sandbox";

  /**
   * 当前 appView 上下文；仅在 appView mode + bootstrap 成功后非空。
   *
   * 设计缘由：
   *   - 用于 UI / 启动决策 / `connect.login` 钱包启动分支的 caller origin 校验。
   */
  private currentAuthorizationId: string | undefined;
  private currentAppViewContext: AppViewContext | null = null;

  /**
   * appView 运行期当前绑定的 client app window。
   *
   * 设计缘由：
   *   - connect mode 下 transport 对端 = `window.opener`；
   *   - appView mode 下 launcher 只是 bootstrap 提供方，真正发
   *     `connect.login` 启动分支 / `identity.*` 的对端是被
   *     Session Window 打开的 child app 窗口；
   *   - 因此 appView **不能**继续把 `window.opener` 当成唯一合法 source。
   *   - 本字段在 appView 下绑定"当前合法 client app source"：
   *       1. 第一次收到合法 child `ready` 时绑定（方向对称；
   *          施工单 2026-06-30 003）；
   *       2. 若 child `ready` 还没到，则第一次收到合法启动登录
   *          时再绑定（向后兼容：部分 client 可能漏发 `ready` 直接发
   *          启动登录，仍然要让请求能跑）；
   *       3. 绑定后后续 `ready` / request 只接受这一个 source。
   */
  private currentAppClientSource: Window | null = null;
  /**
   * launchToken 内存 Map：token -> LaunchTokenRecord（V1 **不**落盘）。
   *
   * 设计缘由（施工单 2026-06-29 001 硬切换）：
   *   - launchToken 只在 Session Window 当前内存有效；Session Window 刷新
   *     / 关闭即失效。
   *   - 不允许通过 platform 业务文档 repository 持久化，避免"刷新后旧 token 仍能消费"。
   */
  private readonly launchTokensByToken: Map<
    string,
    {
      appOrigin: string;
      stagedSession: ConnectSessionRecord;
      expectedAppPublicKeyHex?: string;
      recordId?: string;
      builtinId?: string;
      directoryUrl?: string;
      appUrl: string;
      networkIdentity: NetworkIdentity;
      walletPublicKeyHex: string;
      ownerPublicKeyHex: string;
      resolvedClaims: Record<string, unknown>;
      resolvedAt: number;
      consumed: boolean;
    }
  > = new Map();

  /**
   * Session Window 当前已注册 owner runtime 内存 Map（施工单 2026-06-30 002
   * 硬切换）：
   * `walletPublicKeyHex -> { runtime: SessionRuntimeBootstrap; createdAt: number }`。
   *
   * 设计缘由：
 *   - 来源 = `bootstrap_runtime`：launcher consume bootstrap 后**只**在
 *     当前窗口内存注册 owner runtime；**不**导入 unlock runtime，
 *     **不**把 vault 切到 unlocked 态。
 *   - 与 `walletPublicKeyHex` 一一对应；业务方法按 `walletPublicKeyHex`
 *     取 runtime。runtime 不存在时仅 connect mode 允许再尝试
 *     `vault_runtime` 来源；从 vault 借 owner 私钥 hex 提供同一份 runtime。
 *   - 两条来源对外行为一致（同一把 owner 同一份私钥 hex）；仅 connect
 *     mode 允许同一 session 在窗口生命周期内从 `bootstrap_runtime`
 *     切到 `vault_runtime`；appView mode 不允许这样回退。
 *   - 刷新 / 关闭 Session Window 后 bootstrap runtime 随窗口内存
 *     丢失；connect mode 下用户在本窗口后续 unlock 可按同 owner 从
 *     vault 重建；appView mode 不允许这样回退。
   */
  private readonly ownerRuntimesBySessionId: Map<
    string,
    { runtime: SessionRuntimeBootstrap; createdAt: number }
  > = new Map();

  /**
   * 当前 transport 对端绑定的 Connect session。Channel 方法不再从 App
   * params 读取 session id；这里是 Session Window 在成功 login/
   * launch 后建立的 transport 上下文真值。
   */
  private readonly channelSessionBySource: Map<
    Window,
    { origin: string; sessionId: string; authorizationId: string; networkIdentity: NetworkIdentity; ownerPublicKeyHex: string; epoch: number }
  > = new Map();
  /** 每个 Connect session 的虚拟精确频道集合。物理订阅由 Coordinator 统一复用。 */
  private readonly channelSubscriptionsBySessionId: Map<string, string[]> = new Map();
  private channelRuntimeUnsubscribe: (() => void) | undefined;
  private chainHeightUnsubscribe: (() => void) | undefined;
  private readonly channelQuotaBySessionId: Map<string, { publishes: number[]; bytes: Array<{ at: number; size: number }>; inFlight: number }> = new Map();
  private channelRunGeneration = 0;
  /** 协议绑定/在途关联只由独立 Receiver 持有；本类只保存业务执行记录。 */
  private readonly receiver: KeymasterConnectReceiver;
  /** 活动记录关联：Receiver 请求上下文 → 操作记录 ID（请求先落盘，结果按此回填）。 */
  private readonly requestByContext = new WeakMap<ReceiverRequest, RequestRecord>();
  private readonly activityByContext = new WeakMap<ReceiverRequest, string>();
  private readonly activitySessionByContext = new WeakMap<ReceiverRequest, string>();
  private readonly activityWriteChains = new Map<string, Promise<void>>();
  /** 永久活动会话（主表）内存镜像：会话 ID → 记录；binding → 会话 ID。 */
  private readonly activitySessions = new Map<string, ApplicationActivitySessionRecord>();
  private readonly activitySessionByBinding = new Map<string, string>();
  private readonly activityOpenSessions = new Set<string>();
  private readonly directRequests = new Set<ReceiverRequest>();
  private readonly streamFollows = new Map<string, { streamId: string; mode: "live" | "replay" }>();

  private assertWalletRunCurrent(rec: RequestRecord): void {
    const lifecycle = this.deps.walletState.snapshot();
    // 运行隔离只看统一运行代次；钱包身份由接收记录的 networkIdentity 与当前
    // 解锁身份核对。`walletGeneration` 仅是外部接收器仍要求的兼容字段
    // （值为钱包身份字符串），不再作为持久代次参与判定。
    if (!rec.runGeneration || lifecycle.status !== "unlocked" || lifecycle.runGeneration !== rec.runGeneration
      || lifecycle.activePublicKeyHex?.toLowerCase() !== rec.protocol.networkIdentity.publicKeyHex.toLowerCase()
      || lifecycle.activeKeyIdentity?.bsvNetwork !== rec.protocol.networkIdentity.bsvNetwork) {
      throw new ProtocolValidationError("connection_expired", "Wallet connection expired; reconnect explicitly");
    }
  }

  private disposeSessionRuntimeBootstrap(
    runtime: SessionRuntimeBootstrap | undefined,
    reason: string
  ): void {
    if (!runtime) return;
    try {
      runtime.crypto.dispose(reason);
    } catch {
      /* noop */
    }
  }

  /**
   * 按 sessionId 清理当前 appView 注入的 bootstrap runtime。
   *
   * 设计缘由：
   *   - connect.logout / session-reset / window-close 都需要把对应 session
   *     的 owner capability 从当前窗口内存里摘掉；
   *   - 只 lock vault 不够：appView 里 bootstrap_runtime 是独立于 vault
   *     状态的常驻 capability，必须显式释放。
   */
  private clearSessionRuntimeBootstrap(
    sessionId: string,
    reason: "logout" | "session-reset" | "window-close" | "replaced"
  ): void {
    const entry = this.ownerRuntimesBySessionId.get(sessionId);
    if (!entry) return;
    this.disposeSessionRuntimeBootstrap(entry.runtime, reason);
    this.ownerRuntimesBySessionId.delete(sessionId);
  }

  constructor(private readonly deps: ConnectServiceDeps) {
    this.historyAvailableFlag = Boolean(deps.storageRepository);
    this.bootModeValue = deps.bootMode ?? "connect";
    this.receiver = new KeymasterConnectReceiver({
      peer: () => this.bootModeValue === "sandbox" && deps.sandboxIdentity
        ? { mode: "sandbox", source: this.getOpener() as never, aud: `keymaster-app:${deps.sandboxIdentity.appPublicKeyHex.toLowerCase()}` }
        : this.bootModeValue === "appView"
        ? { mode: "appView", origin: this.currentAppViewContext?.appOrigin ?? "", source: this.currentAppClientSource }
        : { mode: "popup", source: this.getOpener() },
      lifecycle: () => {
        const snapshot = deps.walletState.snapshot();
        return {
          walletGeneration: snapshot.activeKeyIdentity && snapshot.activePublicKeyHex
            ? `${snapshot.activeKeyIdentity.bsvNetwork}:${snapshot.activePublicKeyHex.toLowerCase()}`
            : "",
          runGeneration: snapshot.runGeneration,
        };
      },
      identity: async () => {
        const key = await deps.vault.getCurrentKey();
        if (!key) throw new Error("Wallet identity is not ready");
        return projectNetworkIdentity(key);
      },
      send: (target, origin, message) => this.postMessage(target as Window, origin, message),
      onMessageSent: (info) => this.handleActivityMessageSent(info),
      control: (target, message) => {
        if (message.type === "ready" && deps.postReady) deps.postReady(target as Window, message);
        else if (message.type === "closing" && deps.postClosing) deps.postClosing(target as Window, message);
        else target.postMessage(message, "*");
      },
    });
    this.screenStateOff = deps.walletState.subscribe(() => this.emitFeed());
    // Channel 事件已经在 Coordinator 完成验签、解密和固定协议分派。
    // Session Window 只做当前 session + exact channel 的最后一层隔离。
    if (deps.connectChannelRuntime) {
      this.channelRuntimeUnsubscribe = deps.connectChannelRuntime.subscribe((event) => {
        this.dispatchChannelMessageReceived(event);
      });
    }
    this.chainHeightUnsubscribe = deps.chainHeight?.subscribe(snapshot => {
      if (!snapshot.available || deps.runtimeSignal?.aborted || deps.vault.status() !== "unlocked") return;
      for (const [source, context] of this.channelSessionBySource) {
        if (context.epoch === this.channelRunGeneration) this.postChainHeight(source, context.origin, context.networkIdentity, snapshot);
      }
    });
  }

  /** MSFile capability 是可选依赖；缺失时 `msfile.*` fail closed。 */
  private currentMsfileService(): MsFileFileService | undefined {
    if (this.deps.getMsfileService) {
      try {
        return this.deps.getMsfileService();
      } catch {
        return undefined;
      }
    }
    return this.deps.msfileService;
  }

  /** P2PKH capability 是 owner-apps-ready 才保证存在的可选依赖。 */
  private currentP2pkhService(): P2pkhProtocolAdapter | undefined {
    if (this.deps.getP2pkhService) {
      try {
        return this.deps.getP2pkhService();
      } catch {
        return undefined;
      }
    }
    return this.deps.p2pkhService;
  }

  /**
   * 在服务已经启动后接入协议存储。
   *
   * 插件文件 repository 只承载历史、站点配置和 session 持久化。
   * 生产 manifest 在 setup 生命周期内完成绑定；本方法保留给 service 的
   * 独立构造 / 测试场景，并会传播回补写失败。
   */
  async attachConnectStorageRepository(storageRepository: ConnectStorageRepository): Promise<void> {
    if (this.deps.storageRepository) return;
    this.deps.storageRepository = storageRepository;
    this.historyAvailableFlag = true;

    // 业务文档 尚未就绪期间完成的终态记录仍在内存中；接入后补写，避免一次短暂
    // 初始化延迟导致本次会话的历史永久丢失。
    await Promise.all(
      Array.from(this.requestsByRecordId.values())
        .filter((request) => this.isTerminalPhase(request.phase))
        .map((request) => this.persistRecord(this.makeCommandRecord(request)))
    );

    // 当前站点已存在时立即回补历史和站点配置；没有当前站点则只刷新
    // historyAvailable 投影，等第一条请求到达后再按 origin 加载。
    if (this.currentOriginValue) {
      void this.loadHistoryForOrigin(this.currentOriginValue);
    } else {
      this.emitFeed();
    }
  }

  /**
   * 内部稳定 id 生成器。
   */
  private nextRecordId(): string {
    if (this.deps.generateId) {
      return this.deps.generateId();
    }
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /* ============== 启动 / 关闭 ============== */

  /**
   * 启动会话。挂在 window.message 监听**之后**再调用，确保 ready 不丢。
   *
   * 多 request 模型下不再有"绑定 request"动作；只重置 lockState / 内存
   * 数据结构 / 发 ready。
   *
   * 关键：startSession 必须**完整**重置所有会话级内存数据，包括：
   *   - 清掉所有 setInterval 句柄（不只是 Map.clear()）；
   *   - 清掉 feedCommands / currentOriginValue；
   *   - 清掉历史载入中的 promise（避免与新会话的 origin 串）。
   *
   * 旧实现只调 `timersByRecordId.clear()` 没 clearInterval，旧 setInterval
   * 回调仍会跑；feedCommands / currentOriginValue 也没清，旧命令流 / 旧
   * origin 会残留到新会话里——违反 ConnectService.startSession 接口契约。
   */
  startSession(): void {
    this.endOpenActivitySessions("session-reset");
    this.sessionRevision++;
    this.receiver.reset();
    this.releaseAllChannelSessions();
    this.channelSessionBySource.clear();
    this.channelSubscriptionsBySessionId.clear();
    this.channelQuotaBySessionId.clear();
    this.channelRunGeneration++;
    // 1. 先 clearInterval 所有 timer，避免旧会话的 setInterval 继续跑回调。
    this.timersByRecordId.forEach((t) => clearInterval(t.tickHandle));
    this.timersByRecordId.clear();
    // 2. 清空 request store + 执行队列 + 当前执行。
    this.requestsByRecordId.clear();
    this.executionQueue = [];
    this.executingRecordId = null;
    // 3. 清空 feepool pendingOps（operationId 与旧会话绑定，不允许跨会话复用）。
    this.pendingOps.clear();
    // 4. 重置 origin / 命令流 / 历史载入状态——旧会话的 origin 与命令流
    //    不应泄漏到新会话。
    this.currentOriginValue = null;
    this.feedCommands = [];
    this.historyLoadInFlightByOrigin.clear();
    this.historyLoadToken++;
    // 5. 先回收上一轮 appView owner runtime，再重置会话级 phase / lockState /
    //    closing 标志。lockState 必须读取"清理后的"真值，否则会把上一轮
    //    bootstrap_runtime 的 unlocked 状态带进新会话。
    for (const { runtime } of this.ownerRuntimesBySessionId.values()) {
      this.disposeSessionRuntimeBootstrap(runtime, "session-reset");
    }
    this.ownerRuntimesBySessionId.clear();
    // 6. 重置会话级 phase / lockState / closing 标志。
    this.phase = "waiting";
    this.lockStateValue = this.readVaultLockState();
    // 7. 清空 appView 启动上下文 + launchToken 缓存 + bootstrap 监听：
    //    Session Window 重新启动会话时不允许复用旧 launcher handoff。
    this.currentAppViewContext = null;
    this.currentAuthorizationId=undefined;
    this.currentAppClientSource = null;
    // 施工单 2026-06-30 003：appView UI 两段式。重启会话时 child `ready`
    // 必须重置回 false，否则新会话会在第一次启动时就直接进入 popup 阶段。
    this.launchTokensByToken.clear();
    this.emit();
    this.emitFeed();
    this.postReadyIfPossible();
  }

  /**
   * 关闭当前会话并清理内部状态。
   *
   * 行为（施工单 2026-06-27 001 硬切换）：
   *   - 把所有未终态 request 强制收尾为 rejected（best-effort）。
   *   - 清空所有 timer、execution queue、pendingOps。
   *   - 把 `currentOriginValue` 置回 `null`、`feedCommands` 清空。
   *   - 同时 `emit()` + `emitFeed()`：feed 订阅者必须收到"命令流已
   *     清空 / origin 已清空"的通知，否则 UI 仍展示上一个会话的状态。
   *   - 不发 `closing`（closing 由 pageUnloading 路径负责）。
   */
  endSession(): void {
    this.endOpenActivitySessions("window-close");
    this.releaseStreamFollows();
    this.sessionRevision++;
    this.receiver.clear();
    this.releaseAllChannelSessions();
    this.channelSessionBySource.clear();
    this.channelSubscriptionsBySessionId.clear();
    this.channelQuotaBySessionId.clear();
    this.channelRunGeneration++;
    const sessionIds = new Set<string>();
    for (const rec of this.requestsByRecordId.values()) {
      if (rec.walletPublicKeyHex) sessionIds.add(rec.walletPublicKeyHex);
      if (
        rec.phase === "executing" &&
        isFileMethod(rec.method)
      ) {
        rec.cancelRequested = true;
        rec.abortController?.abort();
      }
    }
    const msfileService = this.currentMsfileService();
    for (const sessionId of sessionIds) {
      this.abortMsfileSessionBestEffort(msfileService, sessionId);
      void sessionId;
    }
    // 把所有未终态 request 强制收尾为 rejected（不发 result 给 opener）。
    for (const [, rec] of this.requestsByRecordId) {
      if (rec.phase === "approved" || rec.phase === "rejected" || rec.phase === "failed" || rec.phase === "timed_out") {
        continue;
      }
      rec.paymentApproval?.("reject");
      rec.paymentApproval = undefined;
      rec.phase = "rejected";
      rec.decision = "rejected";
      rec.status = "rejected";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      rec.errorCode = "user_rejected";
      rec.errorMessage = "User rejected";
    }
    // 先 clearInterval 再 clear Map，避免旧 setInterval 回调继续跑。
    this.timersByRecordId.forEach((t) => clearInterval(t.tickHandle));
    this.timersByRecordId.clear();
    this.requestsByRecordId.clear();
    this.executionQueue = [];
    this.executingRecordId = null;
    this.pendingOps.clear();
    // 重置 origin + feed + 历史载入状态：旧会话的 origin / 命令流不应
    // 残留到下一轮 startSession 之前的快照读取里。
    this.currentOriginValue = null;
    this.feedCommands = [];
    this.historyLoadInFlightByOrigin.clear();
    this.historyLoadToken++;
    this.authUnlockInProgress = null;
    this.phase = "waiting";
    // 同时推 session 快照 + feed 快照：feed 订阅者拿到空 feed；
    // session 订阅者拿到 phase="waiting" + lockState 不变（vault 状态
    // 与 popup 生命周期解耦，由 syncWalletState 单独管理）。
    this.currentAppViewContext = null;
    this.currentAuthorizationId=undefined;
    this.currentAppClientSource = null;
    // 施工单 2026-06-30 003：endSession 同样要把 child `ready` 等待态
    // 重置；否则下次 startSession 启动新会话时等待态可能跨会话污染。
    this.launchTokensByToken.clear();
    // 施工单 2026-06-30 002 硬切换：endSession 清空 owner runtimes。
    for (const { runtime } of this.ownerRuntimesBySessionId.values()) {
      this.disposeSessionRuntimeBootstrap(runtime, "window-close");
    }
    this.ownerRuntimesBySessionId.clear();
    this.lockStateValue = this.readVaultLockState();
    this.emit();
    this.emitFeed();
  }

  /* ============== 公开只读接口 ============== */

  /** 恢复控制只读检查瞬时绑定，不为健康连接重新签发运行权。 */
  matchesBinding(source: Window, origin: string, bindingId: string | undefined): boolean {
    return this.receiver.matchesBinding(source, origin, bindingId);
  }

  /** 同步取当前快照。 */
  snapshot(): ConnectSessionSnapshot {
    return this.snapshotInternal();
  }

  /** 订阅会话状态变化；立即把当前快照喂给 handler。 */
  subscribe(handler: (snap: ConnectSessionSnapshot) => void): () => void {
    this.listeners.add(handler);
    handler(this.snapshotInternal());
    return () => this.listeners.delete(handler);
  }

  /** 当前 origin（exact event.origin）。未收到第一条 request 时为 null。 */
  currentOrigin(): string | null {
    return this.currentOriginValue;
  }

  /** 同步取当前命令流 feed 状态。 */
  feedSnapshot(): ConnectCommandFeedState {
    return {
      currentOrigin: this.currentOriginValue,
      commands: this.feedCommands.slice(),
      historyAvailable: this.historyAvailableFlag,
      lockSummary: this.lockSummarySnapshot()
    };
  }

  /** 订阅命令流变化。立即把当前 feed 状态喂给 handler。 */
  subscribeFeed(handler: (state: ConnectCommandFeedState) => void): () => void {
    this.feedListeners.add(handler);
    handler(this.feedSnapshot());
    return () => this.feedListeners.delete(handler);
  }

  /**
   * 同步取锁屏摘要。从 request store 派生，**不**维护第二份可变状态。
   */
  lockSummarySnapshot(): ProtocolLockSummary | null {
    if (this.lockStateValue !== "locked") return null;
    let waitingUnlockManual = 0;
    let waitingUnlockAuto = 0;
    let queued = 0;
    let executing = 0;
    const methodCounts = new Map<ProtocolMethod, number>();
    for (const [, rec] of this.requestsByRecordId) {
      switch (rec.phase) {
        case "waiting_unlock_manual":
          waitingUnlockManual++;
          methodCounts.set(rec.method, (methodCounts.get(rec.method) ?? 0) + 1);
          break;
        case "waiting_unlock_auto":
          waitingUnlockAuto++;
          methodCounts.set(rec.method, (methodCounts.get(rec.method) ?? 0) + 1);
          break;
        case "queued":
          queued++;
          methodCounts.set(rec.method, (methodCounts.get(rec.method) ?? 0) + 1);
          break;
        case "executing":
          executing++;
          methodCounts.set(rec.method, (methodCounts.get(rec.method) ?? 0) + 1);
          break;
        default:
          break;
      }
    }
    const byMethod = Array.from(methodCounts.entries()).map(([method, count]) => ({ method, count }));
    return {
      pendingTotal: waitingUnlockManual + waitingUnlockAuto + queued + executing,
      waitingUnlockManual,
      waitingUnlockAuto,
      queued,
      executing,
      byMethod
    };
  }

  /**
   * 读 origin 配置。业务文档 不可用或该 origin 尚未配置时返回 null。
   */
  async getOriginSettings(origin: string): Promise<ProtocolOriginSettings | null> {
    if (!this.deps.storageRepository) return null;
    try {
      const raw = await this.deps.storageRepository.getOrigin(origin);
      if (raw) {
        const normalized = normalizeOriginSettings(raw, origin);
        this.originCache.set(origin, normalized);
        return { origin: normalized.origin, identityAutoApproveEnabled: normalized.identityAutoApproveEnabled, cipherAutoApproveEnabled: normalized.cipherAutoApproveEnabled, confirmTimeoutSeconds: normalized.confirmTimeoutSeconds, updatedAt: normalized.updatedAt };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * 写 origin 配置。业务文档 不可用时 throw。写入时同步刷内存 cache。
   */
  async setOriginSettings(record: ProtocolOriginSettings): Promise<void> {
    const allowed = new Set(["origin", "identityAutoApproveEnabled", "cipherAutoApproveEnabled", "confirmTimeoutSeconds", "updatedAt"]);
    if (Object.keys(record).some(key => !allowed.has(key))) throw new TypeError("Unknown origin setting");
    if (!this.deps.storageRepository) {
      throw new Error("Connect storage 业务文档 is not available");
    }
    const stored = await this.deps.storageRepository.getOrigin(record.origin);
    const next = normalizeOriginSettings({ ...stored, ...record }, record.origin);
    next.updatedAt = Date.now();
    await this.deps.storageRepository.putOrigin(next);
    this.originCache.set(record.origin, next);
  }

  /* ============== 消息处理 ============== */

  /**
   * 处理来自 `window` 的 message 事件。
   *
   * 设计缘由（施工单 2026-06-27 001 硬切换）：
   *   - 不再"已绑定则忽略其它 request"——多 request 并存。
   *   - cancel 按 `source + origin + transportRequestId` 命中具体 request。
   *   - 重复 requestId（按 source + origin + transportRequestId）拒绝：
   *     只要存在未终态记录，后续同 id 直接忽略。
   *   - 新 request 立刻建 record，按 lockState + auto-approve 决定初始 phase。
   */
  async handleMessage(event: MessageEvent): Promise<void> {
    // 施工单 2026-06-30 003 硬切换：appView 模式下先把顶层 `ready` 单独
    // 识别出来——它**不是** request / cancel，是 transport-ready 信号，
    // 由 child app 主动向 Session Window（opener）发，方向对称于传统
    // popup 流的 `Session Window -> client web`。
    if ((event.data as { type?: unknown } | null)?.type === "ready") {
      this.tryAcceptChildReady(event);
      return;
    }
    // 宿主只选择处理分支，控制帧与请求合法性都由 Receiver 判断。
    if ((event.data as { type?: unknown } | null)?.type === "cancel") {
      // Receiver acceptance aborts its request signal. Filter the business stage
      // first so a late client cancel cannot abort an already approved request.
      const id = (event.data as { id?: unknown }).id;
      if (typeof id !== "string") return;
      if ([...this.directRequests].some(request => request.id === id && request.origin === event.origin && request.source === event.source)) {
        const cancelled = this.receiver.acceptCancel(event);
        if (cancelled) this.receiver.replyError(cancelled, { code: "user_rejected", message: "Query cancelled" });
        return;
      }
      const candidate = this.findRequestByTransportId(event.source as Window | null, event.origin, id);
      if (!candidate || !this.isRequestCancellable(candidate)) return;
      const parsed = this.receiver.acceptCancel(event);
      if (!parsed) return;
      // 命中：source + origin + transportRequestId 都匹配 + 当前 phase
      // 仍处于等待人工审批阶段。
      const rec = this.findRequestByTransportId(event.source as Window | null, event.origin, parsed.id);
      if (!rec) return;
      if (!this.isRequestCancellable(rec)) return;
      // 施工单 2026-06-30 003 硬切换：cancel 与首条 request 同属"合法
      // child 协议消息"——即便 record 是从已 bound source 创建的
      //（childReady 理论上已翻 true），这里仍对齐：防御性同步
      // childReady + 清等待态 / 软超时提示，确保任何路径到达都不
      // 留遗漏。`markChildAliveFromBoundSource` 幂等，已 true 时
      // 不重复 emit。
      await this.finalizeRequestByCancel(rec.recordId, "client_canceled");
      return;
    }

    const revision = this.sessionRevision;
    const context = await this.receiver.accept(event);
    if (!context || revision !== this.sessionRevision) return;
    if (!(await this.recordActivityRequest(context))) return;
    if (context.method === "domain.profiles" || context.method === "domain.get_public_key") {
      await this.handleDomainRequest(context, context as DomainQuery);
      return;
    }
    const method = PROTOCOL_METHODS.find(method => method === context.method);
    if (!method) {
      this.receiver.replyError(context, { code: "invalid_request", message: "Method is not available in this wallet" });
      return;
    }
    if (this.bootModeValue === "appView") this.currentAppClientSource = context.source as Window;
    const parsed = { ...context, method, protocol: context, params: internalExecutionParams(method, context.params, context.networkIdentity) };

    // 来源、绑定、公开范围、wire 参数和重复在途 ID 已由独立 Receiver 校验。
    await this.acceptRequest(event, parsed);
  }

  private async handleDomainRequest(context: ReceiverRequest, query: DomainQuery): Promise<void> {
    this.directRequests.add(context);
    try {
      const directory = this.deps.domains;
      if (!directory) throw new DomainQueryError("domain_service_unavailable", "Domain queries unavailable");
      if (await this.preCheckConnectSession(context.networkIdentity, context.origin)) {
        throw new DomainQueryError("authorization_expired", "Domain query requires an active connection");
      }
      this.receiver.assertCurrent(context);
      context.signal.throwIfAborted();
      const result = await queryDomain(directory, context.networkIdentity.bsvNetwork, query, context.signal);
      if (await this.preCheckConnectSession(context.networkIdentity, context.origin)) {
        throw new DomainQueryError("authorization_expired", "Domain query requires an active connection");
      }
      context.signal.throwIfAborted();
      this.receiver.replyResult(context, result);
    } catch (error) {
      if (context.signal.aborted) return;
      const failure = error instanceof DomainQueryError || error instanceof ProtocolValidationError
        ? { code: error.code, message: error.message }
        : { code: "domain_service_unavailable" as const, message: "Domain query failed" };
      this.receiver.replyError(context, failure);
    } finally {
      this.directRequests.delete(context);
    }
  }

  /**
   * 用户在确认页点击"确认"。把对应 record 从 `confirming` 推进到
   * `queued`，并触发全局串行执行。
   *
   * recordId 缺省时取"当前任意一张 confirming request"（兼容旧 UI）；
   * 新 UI 应始终传 recordId。
   */
  async confirmByUser(recordId?: string, decision: ConnectApprovalDecision = "approve", binding?: ConnectApprovalBinding): Promise<void> {
    if (this.deps.walletState.snapshot().screenMasked) throw new Error("解除页面遮罩后才能审批应用请求");
    const rec = this.resolveRecordForConfirm(recordId);
    if (!rec || rec.phase !== "confirming") return;
    try {
      this.assertWalletRunCurrent(rec);
      this.receiver.assertCurrent(rec.protocol);
    } catch (error) {
      this.clearConfirmTimeout(rec.recordId);
      rec.phase = "failed";
      const failure = toProtocolError(error);
      rec.errorCode = failure.code; rec.errorMessage = failure.message;
      rec.finishedAt = rec.updatedAt = Date.now();
      rec.paymentApproval?.("reject"); rec.paymentApproval = undefined;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, failure.code, failure.message);
      this.emit(); return;
    }
    if (this.confirmDeadlineMs(rec.recordId) !== null && this.confirmDeadlineMs(rec.recordId)! <= Date.now()) {
      await this.finalizeRequestByTimeout(rec.recordId); return;
    }
    // 决定绑定：旧轮次/旧额度修订/旧计划摘要的决定不得作用于新一轮确认。
    if (binding?.approvalRevision !== undefined && binding.approvalRevision !== (rec.approvalRevision ?? 0)) {
      throw new Error("Stale approval decision");
    }
    if (rec.paymentApproval) {
      // 修订号仅作变化检测：相关授权事实未变时接受决定；已变时就地刷新展示事实并拒绝本次点击。
      if (rec.paymentBudgetFacts && (binding?.settingsRevision !== undefined || binding?.globalRevision !== undefined)) {
        const facts = rec.paymentBudgetFacts;
        const revisionMoved = (binding.settingsRevision !== undefined && binding.settingsRevision !== facts.settingsRevision) ||
          (binding.globalRevision !== undefined && binding.globalRevision !== facts.globalRevision);
        if (revisionMoved) {
          if (!rec.verifiedAppPublicKeyHex) throw new Error("Stale approval decision");
          const fresh = await this.loadEffectiveAuthorizationSettings({
            network: rec.networkIdentity.bsvNetwork,
            walletPublicKeyHex: rec.networkIdentity.publicKeyHex,
            appPublicKeyHex: rec.verifiedAppPublicKeyHex,
          });
          const relevantSame = fresh.singleLimitSats === facts.singleLimitSats &&
            fresh.cumulativeLimitSats === facts.cumulativeLimitSats &&
            fresh.settings.cumulativeUsedSats === facts.cumulativeBeforeSats &&
            fresh.singleLimitSource === facts.singleLimitSource &&
            fresh.cumulativeLimitSource === facts.cumulativeLimitSource &&
            (!facts.hasData || (fresh.autoApproveDataPublication === facts.dataPublicationAllowed &&
              fresh.autoApproveDataPublicationSource === facts.dataPublicationSource));
          if (!relevantSame) {
            const actual = BigInt(facts.actualSpendSats);
            const used = BigInt(fresh.settings.cumulativeUsedSats);
            const overSingle = actual > BigInt(fresh.singleLimitSats);
            const overCumulative = used + actual > BigInt(fresh.cumulativeLimitSats);
            const manualReasons = [...(facts.manualReasons ?? [])].filter(reason => reason !== "data-switch-off" && reason !== "over-single" && reason !== "over-cumulative");
            if (facts.hasData && !fresh.autoApproveDataPublication) manualReasons.push("data-switch-off");
            if (overSingle) manualReasons.push("over-single");
            if (overCumulative) manualReasons.push("over-cumulative");
            rec.paymentBudgetFacts = {
              ...facts,
              singleLimitSats: fresh.singleLimitSats,
              cumulativeLimitSats: fresh.cumulativeLimitSats,
              cumulativeBeforeSats: fresh.settings.cumulativeUsedSats,
              cumulativeAfterApproveSats: (used + actual).toString(),
              overSingle,
              overCumulative,
              allowReset: BigInt(fresh.cumulativeLimitSats) > 0n && overCumulative,
              dataPublicationAllowed: fresh.autoApproveDataPublication,
              dataPublicationSource: fresh.autoApproveDataPublicationSource,
              manualReasons,
              settingsRevision: fresh.settings.revision,
              globalRevision: fresh.globalRevision,
              singleLimitSource: fresh.singleLimitSource,
              cumulativeLimitSource: fresh.cumulativeLimitSource,
            };
            this.emitFeed();
            throw new Error("Stale approval decision");
          }
        }
      }
      if (binding?.planDigest !== undefined && rec.paymentPreview && binding.planDigest !== rec.paymentPreview.planDigest) {
        throw new Error("Stale approval decision");
      }
      if (decision === "approve-reset-cumulative" && !rec.paymentBudgetFacts?.allowReset) {
        throw new Error("Stale approval decision");
      }
    }
    // 一次同意绝不修改长期权限；重置累计仅接受显式 approve-reset-cumulative。
    rec.manualApprovedAt = Date.now();
    if (rec.paymentApproval) {
      const resolve = rec.paymentApproval;
      rec.paymentApproval = undefined;
      this.clearConfirmTimeout(rec.recordId);
      this.setRecordPhase(rec.recordId, rec.executionLease ? "queued" : "executing");
      resolve(decision);
      this.emit(); this.emitFeed();
      return;
    }
    rec.authorizationAudit ??= { basis: "manual" };
    // 清掉 timer；进入 queued。
    this.clearConfirmTimeout(rec.recordId);
    this.setRecordPhase(rec.recordId, "queued");
    rec.enteredPhaseAt = Date.now();
    rec.updatedAt = Date.now();
    this.executionQueue.push(rec.recordId);
    this.emit();
    this.emitFeed();
    await this.drainExecutionQueue();
  }

  /**
   * 用户在确认页或解锁页点击"取消"。
   *
   * recordId 缺省时取"当前任意一张可取消 request"（兼容旧 UI）。
   */
  async rejectByUser(recordId?: string, expectedPhase?: ProtocolCommandPhase, approvalRevision?: number): Promise<void> {
    const rec = this.resolveRecordForCancel(recordId);
    if (!rec) return;
    if (expectedPhase !== undefined && rec.phase !== expectedPhase) return;
    if (approvalRevision !== undefined && approvalRevision !== (rec.approvalRevision ?? 0)) return;
    if (!this.isRequestCancellable(rec)) return;
    await this.finalizeRequestByCancel(rec.recordId, "user_canceled");
  }

  /**
   * 解锁推进（施工单 2026-06-27 001 硬切换）：
   *   - 如果 lockState 还是 locked → 切 unlocked；批量把 `waiting_unlock_*`
   *     推到对应状态。
   *   - 如果已经 unlocked（重入 / 单 record unlock）→ 仅对该 record 推进。
   *
   * recordId 缺省时按 lockState 路径处理。
   *
   * 注意：manual record 进入 `confirming` 时**必须**同时调
   * `refreshTimeoutFromOriginConfig()`（与 `acceptRequest` 路径一致）。
   * 锁屏期间积累的 manual request 解锁时同样需要按 业务文档 真值 clamp
   * deadline——否则会固定吃 30 秒默认值，per-origin timeout 配置
   * 不生效。
   */
  async resumeAfterUnlock(recordId?: string): Promise<void> {
    if (this.authUnlockInProgress) {
      return;
    }
    if (this.lockStateValue === "locked") {
      // 整个会话解锁。
      this.lockStateValue = "unlocked";
      this.phase = this.snapshotPhaseFromRequests();
      // 批量推进所有 waiting_unlock_*。
      const manualRecs: RequestRecord[] = [];
      const autoRecs: RequestRecord[] = [];
      for (const [, rec] of this.requestsByRecordId) {
        if (rec.phase === "waiting_unlock_manual") manualRecs.push(rec);
        else if (rec.phase === "waiting_unlock_auto") autoRecs.push(rec);
      }
      // manual 分两类：autoExecuteAfterUnlock=true（connect.* / cipher.* fail-fast）
      // → 直接 queued；否则走 confirming（启动 timeout + 异步 clamp）。
      for (const rec of manualRecs) {
        if (rec.autoExecuteAfterUnlock) {
          this.setRecordPhase(rec.recordId, "queued");
          rec.enteredPhaseAt = Date.now();
          this.executionQueue.push(rec.recordId);
        } else {
          this.setRecordPhase(rec.recordId, "confirming");
          rec.enteredPhaseAt = Date.now();
          // 推进到 confirming 的瞬间决定 timeout 快照：
          // sync cache 命中 → 用 cache 真值（不热更新）；
          // cache miss → 30s 兜底（允许后续 clamp down）。
          const snapshot = this.resolveConfirmTimeoutSnapshot(rec.origin);
          this.startConfirmTimeout(
            rec.recordId,
            snapshot.initialSeconds,
            snapshot.startedFromFallback
          );
          // 同步等待 refresh 落定：cache miss 时 timer 用 30s 兜底启动，
          // refresh 会 clamp 到 业务文档 真值；如果 clamp 触发了 finalize，由
          // await 链保证后续 setPhase/emit 不会跟 finalize 收尾冲突。
          await this.refreshTimeoutFromOriginConfig(rec.recordId, rec.origin);
        }
      }
      for (const rec of autoRecs) {
        this.setRecordPhase(rec.recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(rec.recordId);
      }
      this.emit();
      this.emitFeed();
      void this.drainExecutionQueue();
      return;
    }
    // 已经 unlocked：单个 record 推进（兼容旧 UI 用法）。
    if (!recordId) return;
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (rec.phase === "waiting_unlock_manual") {
      if (rec.autoExecuteAfterUnlock) {
        this.setRecordPhase(rec.recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(rec.recordId);
      } else {
        this.setRecordPhase(rec.recordId, "confirming");
        rec.enteredPhaseAt = Date.now();
        // 推进到 confirming 的瞬间决定 timeout 快照：
        // sync cache 命中 → 用 cache 真值（不热更新）；
        // cache miss → 30s 兜底（允许后续 clamp down）。
        const snapshot = this.resolveConfirmTimeoutSnapshot(rec.origin);
        this.startConfirmTimeout(
          rec.recordId,
          snapshot.initialSeconds,
          snapshot.startedFromFallback
        );
        await this.refreshTimeoutFromOriginConfig(rec.recordId, rec.origin);
      }
      this.emit();
      this.emitFeed();
      void this.drainExecutionQueue();
    } else if (rec.phase === "waiting_unlock_auto") {
      this.setRecordPhase(rec.recordId, "queued");
      rec.enteredPhaseAt = Date.now();
      this.executionQueue.push(rec.recordId);
      this.emit();
      this.emitFeed();
      void this.drainExecutionQueue();
    }
  }

  /**
   * 页面层 best-effort 触发：用户手工关闭窗口 / 刷新 / 卸载时由
   * ProtocolPopupPage 调用。
   */
  pageUnloading(): void {
    this.endOpenActivitySessions("window-close");
    this.releaseStreamFollows();
    const sessionIds = new Set<string>();
    for (const rec of this.requestsByRecordId.values()) {
      if (rec.walletPublicKeyHex) sessionIds.add(rec.walletPublicKeyHex);
      if (
        rec.phase === "executing" &&
        isFileMethod(rec.method)
      ) {
        rec.cancelRequested = true;
        rec.abortController?.abort();
      }
    }
    const msfileService = this.currentMsfileService();
    for (const sessionId of sessionIds) {
      this.abortMsfileSessionBestEffort(msfileService, sessionId);
    }
    this.sendClosingBestEffort();
  }

  /** 退出只尽力中止本运行的读取；能力已撤销或迟到结果不能产生未处理异常。 */
  private abortMsfileSessionBestEffort(service: MsFileFileService | undefined, sessionId: string): void {
    try {
      void service?.abortSession(sessionId).catch(error => {
        traceDev("connect.lifecycle", "msfile.abort.failed", () => ({ error }));
      });
    } catch (error) {
      traceDev("connect.lifecycle", "msfile.abort.failed", () => ({ error }));
    }
  }

  /** Dispose subscriptions as well as runtime authority; only used when the host drops this instance. */
  dispose(): void {
    this.applicationLaunches.clear();
    this.screenStateOff?.(); this.screenStateOff = undefined;
    this.endSession();
    this.channelRuntimeUnsubscribe?.();
    this.channelRuntimeUnsubscribe = undefined;
    this.chainHeightUnsubscribe?.();
    this.chainHeightUnsubscribe = undefined;
  }

  /**
   * 当前已绑定 request 的拷贝。
   *
   * 兼容旧 UI：在多 request 模型下，返回首张非终态记录的 transport id。
   * 新代码不应再依赖此接口；直接读 `feedSnapshot().commands`。
   */
  currentRequest(): { id: string; method: ProtocolMethod; params: MethodParams<ProtocolMethod> } | null {
    for (const [, rec] of this.requestsByRecordId) {
      if (rec.phase !== "approved" && rec.phase !== "rejected" && rec.phase !== "failed" && rec.phase !== "timed_out") {
        return { id: rec.transportRequestId, method: rec.method, params: rec.params };
      }
    }
    return null;
  }

  /** 当前已绑定 request 是否走了 auto-approve。 */
  currentRequestAutoApproved(): boolean {
    for (const [, rec] of this.requestsByRecordId) {
      if (rec.phase !== "approved" && rec.phase !== "rejected" && rec.phase !== "failed" && rec.phase !== "timed_out") {
        return rec.autoApproved;
      }
    }
    return false;
  }

  /**
   * 同步取会话级锁状态。
   *
   * 设计缘由（施工单 2026-06-30 003 硬切换 4.5）：
   *   - 真值从"本地 vault 是否解锁"收口为"当前 Session Window 是否拥有
   *     可执行 owner runtime"。
   *   - 任一来源就绪即 unlocked：
   *       * `bootstrap_runtime`（appView mode 下 `applyLauncherBootstrap`
   *         注册到 `ownerRuntimesBySessionId`）；
   *       * `vault_runtime`（本窗口用户后续解锁，vault.status() 返回
   *         `"unlocked"`）。
   *   - 两者皆不可用才是 locked。
   *   - UI 据此决定渲染锁屏页还是主 popup；accept 阶段据此决定 request
   *     推进到 `confirming` / `queued` 还是 `waiting_unlock_*`。
   */
  lockState(): ProtocolPopupLockState {
    return this.lockStateValue;
  }

  /**
   * 当前 connect auth owner 的只读快照。
   *
   * 存在待确认登录时返回快照，否则返回 null。
   */
  connectAuthSnapshot(): ConnectAuthSnapshot | null {
    return this.resolveConnectAuthSnapshot();
  }

  /**
   * 当前正在计时的截止时间（epoch ms；null = 没在计时）。
   *
   * recordId 缺省时返回任意一张 confirming 的 deadline（兼容旧 UI）。
   * 新 UI 应**始终**传 recordId。
   */
  private maskTimeMs(now = Date.now()): number {
    const state = this.deps.walletState.snapshot();
    return (state.screenMaskTotalMs ?? 0) + (state.screenMasked && state.screenMaskStartedAtMs !== undefined
      ? Math.max(0, now - state.screenMaskStartedAtMs) : 0);
  }

  private effectiveConfirmDeadline(timer: ConfirmTimeoutState): number {
    return timer.startedAtMs + timer.timeoutMs + Math.max(0, this.maskTimeMs() - timer.maskTimeAtStartMs);
  }

  confirmDeadlineMs(recordId?: string): number | null {
    if (recordId) {
      const t = this.timersByRecordId.get(recordId);
      return t ? this.effectiveConfirmDeadline(t) : null;
    }
    for (const [, t] of this.timersByRecordId) {
      return this.effectiveConfirmDeadline(t);
    }
    return null;
  }

  /* ============== 施工单 2026-06-28 001：connect.* UI 接口 ============== */

  /**
   * 同步读取当前 connect login 视图信息。
   *
   * 行为：
   *   - 优先按 recordId 取；缺省时按 createdAt asc 取首张 method
   *     === "connect.login" 且 phase 处于 `waiting_unlock_manual` /
   *     `confirming` 的 record；
   *   - 返回当前 ready key 候选列表；popup 用此渲染"选 key + 确认"视图。
   *   - 候选列表为空时返回 null candidates 数组（**不**返回 null 整体）：
   *     UI 据此展示"无可用 key，请先创建或导入"的兜底文案。
   */
  connectLoginRecord(recordId?: string): {
    recordId: string;
    method: "connect.login";
    wallet?: { publicKeyHex: string; label: string };
  } | null {
    const rec = this.pickConnectRecord("connect.login", recordId);
    if (!rec) return null;
    return {
      recordId: rec.recordId,
      method: "connect.login",
      wallet: rec.connectLoginWallet
    };
  }

  /**
   * UI 确认当前唯一钱包后调用；认证并校验世代后推进串行执行。
   *
   * 行为：
   *   - 校验 recordId 存在 + method === "connect.login" + 当前 phase
   *     处于 `waiting_unlock_manual` 或 `confirming`；
   *   - 钱包公钥取自接收端固定的当前钱包，不接受 UI 选择；
   *   - 清 timer（与 confirmByUser 同语义）；
   *   - 固定 rec.ownerPublicKeyHex；切到 queued；入执行队列；
   *     drainExecutionQueue 异步触发。
   *
   * 失败语义：
   *   - 上述校验失败时**不**抛错（best-effort；UI 可以在调用前先
   *     `connectLoginRecord()` 检查）；任何路径出错时保持 best-effort，不阻塞
   *     其它请求。
   */
  async confirmConnectLogin(recordId: string): Promise<void> {
    if (this.deps.walletState.snapshot().screenMasked) throw new Error("解除页面遮罩后才能审批应用请求");
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (rec.method !== "connect.login") return;
    if (rec.phase !== "waiting_unlock_manual" && rec.phase !== "confirming") return;
    if (rec.connectAuthSubmittedAt) return;
    this.assertWalletRunCurrent(rec);
    const ownerPublicKeyHex = rec.connectLoginWallet?.publicKeyHex;
    if (!ownerPublicKeyHex || ownerPublicKeyHex.toLowerCase() !== rec.networkIdentity.publicKeyHex) return;
    // 解锁属于完整钱包入口；连接确认不再解密或重复验证密码。
    if (this.computeLockState() !== "unlocked") throw new Error("Unlock the wallet before approving a connection");
    rec.connectAuthSubmittedAt = Date.now();
    // 失效或已取消的申请不能重新进入执行队列。
    if (rec.cancelRequested || (rec.phase !== "waiting_unlock_manual" && rec.phase !== "confirming")) return;
    this.assertWalletRunCurrent(rec);
    // 关键（施工单 2026-06-28 002 硬切换）：login record 在用户点确认时
    // 立即把 ownerPublicKeyHex 落到 rec；executeConnectLogin 之后建的
    // session record 与该 ownerPublicKeyHex 一致。
    rec.ownerPublicKeyHex = ownerPublicKeyHex;
    rec.manualApprovedAt = Date.now();
    this.clearConfirmTimeout(recordId);
    this.setRecordPhase(recordId, "queued");
    rec.enteredPhaseAt = Date.now();
    this.executionQueue.push(recordId);
    this.emit();
    this.emitFeed();
    await this.drainExecutionQueue();
  }

  /**
   * 用户在 connect 视图点"取消"。
   *
   * 行为：
   *   - 校验 recordId 存在 + 当前 phase 处于可取消状态
   *     （waiting_unlock_manual / confirming）；
   *   - 走与 `rejectByUser` 同语义路径：写 failureReason="user_canceled"，
   *     对外回 `user_rejected`。
   */
  async rejectConnectRequest(recordId: string): Promise<void> {
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (!this.isRequestCancellable(rec)) return;
    await this.finalizeRequestByCancel(recordId, "user_canceled");
  }

  /** 主钱包的受信装配入口，不对外部 App 暴露，也不再进行跨钱包窗口的 bootstrap 交接。 */
  async acceptLaunchedApplication(payload: AppBootstrapPayload, source: Window): Promise<void> {
    await this.applyApplicationLaunch(payload);
    this.currentAppClientSource = source;
  }

  /* ============== plugin-market launcher 启动入口（施工单 2026-06-29 002 硬切换） ============== */

  /** 目录启动使用真实 origin；不拉取 HTML proof、签名信任根与能力预检。 */
  private resolveAppCatalog(
    origin: string,
  ): { origin: string } {
    const canonical = canonicalOrigin(origin);
    return { origin: canonical };
  }

  private readonly applicationLaunches = new Map<string, Promise<LaunchAppViewResult>>();

  async launchAppView(input: LaunchAppViewInput): Promise<LaunchAppViewResult> {
    if (!input?.appUrl || !input.appOrigin || "publicKeyHex" in input || "ownerPublicKeyHex" in input || "network" in input) throw new TypeError("Invalid App launch input");
    if (this.deps.vault.status() !== "unlocked") throw new LaunchAppViewError("vault_locked", "Wallet is locked");
    let wallet: ReturnType<typeof bindWalletIdentity>;
    try { wallet = bindWalletIdentity(this.deps.walletState, this.deps.runtimeSignal); }
    catch { throw new LaunchAppViewError("no_active_key", "Wallet identity unavailable"); }
    let url: URL;
    try { url = new URL(input.appUrl); } catch { throw new LaunchAppViewError("invalid_app_config", "Invalid App URL"); }
    if (!["https:", "http:"].includes(url.protocol) || url.origin !== input.appOrigin || url.origin === (this.deps.walletOrigin ?? window.location.origin)) throw new LaunchAppViewError("invalid_app_config", "Invalid App origin");
    const lifecycle = this.deps.walletState.snapshot();
    const launchKey = JSON.stringify([lifecycle.activePublicKeyHex, lifecycle.activeKeyIdentity?.bsvNetwork, lifecycle.runGeneration,
      input.expectedAppPublicKeyHex ? `app:${input.expectedAppPublicKeyHex.toLowerCase()}` : `url:${url.href}`]);
    const pending = this.applicationLaunches.get(launchKey);
    if (pending) {
      // 同键并发只等待前次打开窗口完成，随后照常打开新网页；同公钥冲突由
      // Connect 认证阶段的占用检查拒绝，不在此处聚焦或拦截。
      await pending;
      wallet.assertActive();
    }
    // The first invocation reserves a window before its first await, preserving popup activation.
    const work = this.createAppView(input);
    this.applicationLaunches.set(launchKey, work);
    try { return await work; }
    finally { if (this.applicationLaunches.get(launchKey) === work) this.applicationLaunches.delete(launchKey); }
  }

  /** 仅供连接宿主判断现有运行授权；不暴露凭据，也不恢复历史绑定。 */
  hasApplicationAuthorization(): boolean { return !!this.currentAuthorizationId; }

  private async createAppView(input: LaunchAppViewInput): Promise<LaunchAppViewResult> {

    // 1) 校验入参基本完整性。
    if (
      !input ||
      !input.appOrigin ||
      !input.appUrl
    ) {
      throw new Error("launchAppView: missing app fields");
    }
    // 2) 校验 vault 已解锁。
    if (this.deps.vault.status() !== "unlocked") {
      throw new LaunchAppViewError("vault_locked", "launchAppView: vault not unlocked");
    }
    if ("publicKeyHex" in input || "ownerPublicKeyHex" in input || "network" in input) throw new TypeError("App launches do not accept wallet selectors");
    // Capture the sole authority before any asynchronous work. Never rebind an old launch.
    let wallet: ReturnType<typeof bindWalletIdentity>;
    try { wallet = bindWalletIdentity(this.deps.walletState, this.deps.runtimeSignal); }
    catch { throw new LaunchAppViewError("no_active_key", "launchAppView: wallet identity unavailable"); }
    const key = wallet.identity;
    // 3) 校验 app 配置合法：appOrigin 是合法 origin，且 new URL(appUrl).origin === appOrigin。
    let parsedAppUrl: URL;
    try {
      parsedAppUrl = new URL(input.appUrl);
    } catch {
      throw new LaunchAppViewError(
        "invalid_app_config",
        "launchAppView: invalid appUrl"
      );
    }
    if (!['https:', 'http:'].includes(parsedAppUrl.protocol) || parsedAppUrl.origin === (this.deps.walletOrigin ?? window.location.origin) || parsedAppUrl.origin !== input.appOrigin) {
      throw new LaunchAppViewError(
        "invalid_app_config",
        "launchAppView: appOrigin does not match appUrl.origin"
      );
    }
    // 已在钱包外建立运行连接：不新建视图，回报外部复用供界面提示。
    const focusedExternal = this.deps.focusExistingApplication?.(input);
    if (focusedExternal?.external) {
      wallet.assertActive();
      return {
        appViewOpened: true, reused: true, reusedExternal: true,
        appUrl: focusedExternal.appUrl,
        networkIdentity: projectNetworkIdentity(key), walletPublicKeyHex: key.publicKeyHex,
      };
    }
    const catalog = this.resolveAppCatalog(input.appOrigin);
    if (!this.deps.reserveApplicationView) {
      throw new LaunchAppViewError(
        "window_unavailable",
        "Application view relay unavailable"
      );
    }
    if (!this.deps.storageRepository) {
      throw new LaunchAppViewError(
        "session_storage_unavailable",
        "launchAppView: session storage unavailable"
      );
    }
    if (!this.deps.reserveApplicationView || !this.deps.getApplicationOpenMode) throw new LaunchAppViewError("window_unavailable", "Application workspace unavailable");
    const openMode = this.deps.getApplicationOpenMode();
    let view: import("@keymaster/contracts").ApplicationView;
    try {
      view = this.deps.reserveApplicationView({
        id: input.expectedAppPublicKeyHex ? `app:${input.expectedAppPublicKeyHex.toLowerCase()}` : `url:${new URL(input.appUrl).href}`, title: new URL(input.appOrigin).host, origin: input.appOrigin, mode: openMode,
        onClose: () => this.deps.closeApplicationView?.(view.source),
      });
    } catch { throw new LaunchAppViewError("open_session_window_failed", "Could not open application view"); }
    const popup = view.source;
    let sessionWindowNavigated = false;
    let stagedAppViewSessionId: string | undefined;
    try {
    wallet.assertActive();
    // 6) 身份声明固定字段：不披露用户自定义 label 等未许可 claim。
    const resolvedClaims: Record<string, never> = {};
    // 7) 创建新 connect session：原子落库 + 吊销同 origin 旧 session。
    //    施工单 2026-06-30 002 硬切换：session 真值收口为三元组
    //    （sessionId + origin + ownerPublicKeyHex），不再写
    //    `runtimeBinding`——执行路径不允许靠"当前 bootMode"临时猜测，
    //    必须读 session 真值。runtime 来源由 `resolveOwnerRuntime`
    //    在每次执行时按当前窗口状态决定。
    const now = Date.now();
    const sessionId = await this.connectBindingKey(key, input.appOrigin);
    wallet.assertActive();
    const sessionRecord: ConnectSessionRecord = {
      authorizationId: crypto.randomUUID(),
      sessionId,
      origin: input.appOrigin,
      networkIdentity: projectNetworkIdentity(key),
      ownerPublicKeyHex: key.publicKeyHex,
      ownerLabel: key.label,
      claimsSnapshot: resolvedClaims,
      createdAt: now,
      lastUsedAt: now,
      revokedAt: null
    };
    // 8) 先认证并获得专属 capability，再落库；失败不能吊销仍有效的旧 App 会话。
    let sessionRuntimeBootstrap: SessionRuntimeBootstrap;
    try {
      const crypto = await this.deps.vault.createAppViewSession({
        sessionId
      });
      stagedAppViewSessionId = sessionId;
      try { wallet.assertActive(); } catch (error) { crypto.dispose("launch-authority-revoked"); throw error; }
      const identity = crypto.getIdentity();
      sessionRuntimeBootstrap = {
        networkIdentity: projectNetworkIdentity(identity),
        ownerPublicKeyHex: identity.publicKeyHex,
        ownerLabel: key.label,
        capabilities: [...key.capabilities],
        createdAt: now,
        crypto
      };
    } catch (err) {
      throw new LaunchAppViewError(
        "export_owner_runtime_failed",
        "launchAppView: failed to export owner runtime bootstrap"
      );
    }
    // 存储等待期间断线/锁定，旧 capability 也不能用来导航或建立可执行会话。
    sessionRuntimeBootstrap.crypto.getIdentity();
    wallet.assertActive();
    // 9) 生成新 launchToken。
    const launchToken = this.deps.generateId
      ? `launch-${this.deps.generateId()}`
      : `launch-${crypto.randomUUID()}`;
    // 10) 拼 client app URL：把 launchToken 拼到 appUrl 的 query 上。
    const appUrlWithLaunchToken = (() => {
      try {
        const u = new URL(input.appUrl);
        u.searchParams.set("launchToken", launchToken);
        u.searchParams.set("mode", openMode === "iframe" ? "iframe" : "appView");
        return u.toString();
      } catch {
        return input.appUrl;
      }
    })();
    // 11) 组装 AppBootstrapPayload（含 `sessionRuntimeBootstrap`，不含 `runtimeBinding`）。
    const bootstrap = buildAppBootstrapPayload({
      stagedSession: sessionRecord,
      expectedAppPublicKeyHex: input.expectedAppPublicKeyHex,
      recordId: input.recordId,
      builtinId: input.builtinId,
      directoryUrl: input.appUrl,
      appOrigin: input.appOrigin,
      appUrl: appUrlWithLaunchToken,
      walletPublicKeyHex: key.publicKeyHex,
      networkIdentity: projectNetworkIdentity(key),
      ownerPublicKeyHex: key.publicKeyHex,
      resolvedClaims: resolvedClaims as Record<string, unknown>,
      resolvedAt: now,
      launchToken,
      expiresAt: now + 24 * 60 * 60 * 1000,
      sessionRuntimeBootstrap
    });
    // 主钱包保留所有执行句柄；跨源 iframe 只收到一次性 launchToken 和钱包 origin。
    if (!this.deps.acceptApplicationLaunch) throw new Error("Application connection host unavailable");
    if (view.closed) throw new Error("Application closed during launch");
    await this.deps.acceptApplicationLaunch(bootstrap, popup, view);
    wallet.assertActive();
    const clientUrl = new URL(appUrlWithLaunchToken);
    clientUrl.searchParams.set("sessionWindowOrigin", (this.deps.walletOrigin ?? window.location.origin));
    if (view.closed) throw new Error("Application closed during launch");
    view.navigate(clientUrl.toString());
    sessionWindowNavigated = true;
    return {
      appViewOpened: true,
      networkIdentity: projectNetworkIdentity(key),
      walletPublicKeyHex: key.publicKeyHex,
      launchToken,
      appUrl: clientUrl.toString()
    };
    } finally {
      if (!sessionWindowNavigated) {
        if (stagedAppViewSessionId) this.deps.vault.disposeAppViewSession(stagedAppViewSessionId, "AppView launch did not complete");
        try {
          view.close();
        } catch {
          // The browser may already have closed the reserved window.
        }
      }
    }
  }

  /** 同一钱包内接收受控 App 句柄，保留原身份与运行代际，不导入整套 unlock runtime。 */
  private async applyApplicationLaunch(payload: AppBootstrapPayload): Promise<void> {
    const runtime = payload.sessionRuntimeBootstrap;
    // DTO 来自同一受信钱包宿主；仅保留实际句柄是否仍有效的运行态判断。
    runtime.crypto.getIdentity();
    // 2) 写入 appViewContext + launchToken 缓存 + owner runtime。
    //    注意 Session Window **不**调 `vault.importUnlockRuntime*`——
    //    那是 unlock runtime 模型下的旧接口，本单已删除。appView mode
    //    下 vault 仍可能处于 `locked` 态；业务方法是否可执行只看
    //    `OwnerExecutionRuntime` 当前能否解析到（connect mode 下的
    //    `bootstrap_runtime` 或 `vault_runtime`；appView mode 只认
    //    bootstrap runtime）——**不**再依"是否 locked"。
    const claimsSnapshot = payload.resolvedClaims as AppViewContext["resolvedClaims"];
    this.currentAppViewContext = {
      appOrigin: payload.app.appOrigin,
      appUrl: payload.app.appUrl,
      walletPublicKeyHex: payload.walletPublicKeyHex,
      ownerPublicKeyHex: payload.ownerPublicKeyHex,
      resolvedClaims: claimsSnapshot,
      resolvedAt: payload.resolvedAt,
    };
    this.launchTokensByToken.set(payload.launchToken, {
      stagedSession: payload.stagedSession,
      expectedAppPublicKeyHex: payload.app.expectedAppPublicKeyHex,
      recordId: payload.app.recordId,
      builtinId: payload.app.builtinId,
      directoryUrl: payload.app.directoryUrl,
      appOrigin: payload.app.appOrigin,
      appUrl: payload.app.appUrl,
      networkIdentity: payload.networkIdentity,
      walletPublicKeyHex: payload.walletPublicKeyHex,
      ownerPublicKeyHex: payload.ownerPublicKeyHex,
      resolvedClaims: claimsSnapshot,
      resolvedAt: payload.resolvedAt,
      consumed: false
    });
    const previousRuntime = this.ownerRuntimesBySessionId.get(payload.walletPublicKeyHex)?.runtime;
    if (previousRuntime) {
      this.disposeSessionRuntimeBootstrap(previousRuntime, "replaced");
    }
    this.ownerRuntimesBySessionId.set(payload.walletPublicKeyHex, {
      runtime,
      createdAt: Date.now()
    });
    // 3) 状态写入完成。bootstrap consume 已成功：不再做超时 / listener
    //    收尾（direct consume 模型没有 listener）。
    //
    // 施工单 2026-06-30 003 硬切换 4.5：appView bootstrap 成功并建立
    // 可执行 owner runtime 后，Session Window 应视为 unlocked。即使
    // 本地 vault 仍是 locked，bootstrap_runtime 来源已足够跑业务方法。
    // 这里同步已提交的权威执行状态，让
    // `computeLockState()` 重新计算；如果之前因 vault locked 已经有
    // `waiting_unlock_*` record，这里会顺便批量推进到 confirming /
    // queued。如果 lockState 已是 unlocked，syncWalletState 内部
    // 早返回，不重复触发收口。
    this.syncWalletState();
    this.emit();
    // 注：**不**向 launcher 发 ack。用户已确认"session window 不需要
    // 和 launcher 做任何沟通"；launcher 自己决定何时关窗（信任开窗即
    // 成功，或信任用户在 UI 上重试）。launcher 端 `acquire` 命中后会从
    // registry 删除 entry，token 一次性消费。
  }

  /**
   * 从私钥 hex（32 字节十六进制）推出压缩公钥 hex（33 字节）。
   *
   * 设计缘由（施工单 2026-06-29 003）：`applyLauncherBootstrap` 用
   * 此方法校验 launcher 交过来的 capability identity 真的对应
   * `ownerPublicKeyHex`；不一致 → fail-closed。
   */
  private async deriveCompressedPubHexFromPrivHex(privHex: string): Promise<string> {
    if (privHex.length !== 64) {
      throw new Error("priv hex must be 32 bytes");
    }
    return getCompressedPubHexFromPrivHex(privHex.toLowerCase());
  }

  /** 当前待批准的登录快照；断开的连接只能重新登录。 */
  private resolveConnectAuthSnapshot(): ConnectAuthSnapshot | null {
    const origin = this.currentOriginValue ?? undefined;
    const login = this.pickConnectRecord("connect.login", undefined, origin);
    if (login) {
      return {
        ownerType: "login",
        recordId: login.recordId,
        canSubmit: !login.connectAuthSubmittedAt && Boolean(login.connectLoginWallet),
        submitted: Boolean(login.connectAuthSubmittedAt),
        backend: login.connectAuthBackend ?? "software",
        login: {
          recordId: login.recordId,
          wallet: login.connectLoginWallet
        }
      };
    }
    return null;
  }

  /**
   * 按 method + recordId 选取"等待用户处理"的 connect record。
   *
   * - `recordId` 优先；存在但 method 不符 / phase 不符时返回 null。
   * - 缺省时按 createdAt asc 取首张 method 匹配 + phase ∈ {waiting_unlock_manual,
   *   confirming} 的 record。
   */
  private pickConnectRecord(
    method: "connect.login",
    recordId?: string,
    origin?: string
  ): RequestRecord | null {
    if (recordId) {
      const rec = this.requestsByRecordId.get(recordId);
      if (!rec) return null;
      if (rec.method !== method) return null;
      if (origin && rec.origin !== origin) return null;
      if (rec.phase !== "waiting_unlock_manual" && rec.phase !== "confirming") return null;
      return rec;
    }
    let pick: RequestRecord | null = null;
    for (const [, rec] of this.requestsByRecordId) {
      if (rec.method !== method) continue;
      if (origin && rec.origin !== origin) continue;
      if (rec.phase !== "waiting_unlock_manual" && rec.phase !== "confirming") continue;
      if (!pick || rec.createdAt < pick.createdAt) pick = rec;
    }
    return pick;
  }

  /* ============== 内部 ============== */

  /** 许可主键：已验证的 App 公钥快照优先，未验证沿用来源键（过渡行为见 permissionKeyFor）。 */
  private permKey(rec: { origin: string; verifiedAppPublicKeyHex?: string }): string {
    return permissionKeyFor(rec.origin, rec.verifiedAppPublicKeyHex);
  }

  private authorizationSettingsKeyFor(parts: { network: "main" | "test"; walletPublicKeyHex: string; appPublicKeyHex: string }): string {
    return authorizationSettingsKey(parts.network, parts.walletPublicKeyHex, parts.appPublicKeyHex);
  }

  /**
   * 读取版本化授权设置；无此能力或读取失败必须抛错（fail-closed），
   * 不得视为已授权或已用为零。首次读取时按缺省值（双上限为 0、永久签名关）建行。
   */
  private async loadStoredAuthorizationSettings(parts: { network: "main" | "test"; walletPublicKeyHex: string; appPublicKeyHex: string }): Promise<ApplicationAuthorizationSettings> {
    const repo = this.deps.storageRepository;
    if (!repo?.getApplicationAuthorizationSettings || !repo.putApplicationAuthorizationSettings) {
      throw protocolError("internal_error", "Application authorization storage is unavailable");
    }
    const key = this.authorizationSettingsKeyFor(parts);
    const existing = await repo.getApplicationAuthorizationSettings(key);
    if (existing) {
      for (const value of [existing.singleLimitOverrideSats, existing.cumulativeLimitOverrideSats]) {
        if (value !== null && value !== undefined && parseAuthorizationSats(value) === null) {
          throw protocolError("internal_error", "Application authorization storage is unavailable");
        }
      }
      if (parseAuthorizationSats(existing.cumulativeUsedSats) === null) {
        throw protocolError("internal_error", "Application authorization storage is unavailable");
      }
      if (existing.autoApproveDataPublicationOverride !== null && existing.autoApproveDataPublicationOverride !== undefined &&
        typeof existing.autoApproveDataPublicationOverride !== "boolean") {
        throw protocolError("internal_error", "Application authorization storage is unavailable");
      }
      return {
        ...existing,
        singleLimitOverrideSats: existing.singleLimitOverrideSats ?? null,
        cumulativeLimitOverrideSats: existing.cumulativeLimitOverrideSats ?? null,
        autoApproveDataPublicationOverride: existing.autoApproveDataPublicationOverride ?? null,
      };
    }
    const created = { ...defaultAuthorizationSettings(parts.network, parts.walletPublicKeyHex, parts.appPublicKeyHex), updatedAt: Date.now() };
    try {
      await repo.putApplicationAuthorizationSettings(created, 0);
      return { ...created, revision: 1 };
    } catch {
      const raced = await repo.getApplicationAuthorizationSettings(key);
      if (raced) return raced;
      throw protocolError("internal_error", "Application authorization storage is unavailable");
    }
  }

  /** 生效视图：原始记录 + 全局额度现算；全局读取失败 fail-closed，不放行付款。 */
  private async loadEffectiveAuthorizationSettings(parts: { network: "main" | "test"; walletPublicKeyHex: string; appPublicKeyHex: string }): Promise<EffectiveApplicationAuthorizationSettings> {
    const settingsService = this.deps.settings;
    if (!settingsService) throw protocolError("internal_error", "Application authorization storage is unavailable");
    const stored = await this.loadStoredAuthorizationSettings(parts);
    const global = await settingsService.getMany(["connect.singleLimitSats", "connect.cumulativeLimitSats", "connect.autoApproveDataPublication"]);
    if (typeof global.values["connect.autoApproveDataPublication"] !== "boolean") {
      throw protocolError("internal_error", "Application authorization storage is unavailable");
    }
    return resolveEffectiveLimits(stored, {
      singleLimitSats: global.values["connect.singleLimitSats"],
      cumulativeLimitSats: global.values["connect.cumulativeLimitSats"],
      autoApproveDataPublication: global.values["connect.autoApproveDataPublication"],
    }, global.revision);
  }

  /** 可信发布者公钥解析：只取钱包认可的域名服务配置（内置 + 自定义），按可信 origin 选择条目。 */
  private async resolveTrustedPublisherPublicKey(network: "main" | "test", origin: string): Promise<string | undefined> {
    const services: DomainService[] = [];
    try {
      services.push(builtInDomainServer(network));
    } catch {
      // 内置服务目录不可用时仅自定义配置参与解析。
    }
    if (this.deps.domains) services.push(...await this.deps.domains.list());
    return resolveTrustedPublisherPublicKey(services, origin);
  }

  private authorizationPartsForSession(session: ConnectSessionRecord): { network: "main" | "test"; walletPublicKeyHex: string; appPublicKeyHex: string } {
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Verified app identity is required");
    return {
      network: session.networkIdentity.bsvNetwork,
      walletPublicKeyHex: session.networkIdentity.publicKeyHex,
      appPublicKeyHex: session.appPublicKeyHex,
    };
  }

  private snapshotInternal(): ConnectSessionSnapshot {
    const rec = this.firstAliveRequest();
    return {
      phase: this.snapshotPhaseFromRequests(),
      boundSource: rec?.source ?? null,
      boundOrigin: rec?.origin ?? null,
      method: rec?.method ?? null,
      requestId: rec?.transportRequestId ?? null,
      lockState: this.lockStateValue
    };
  }

  private setPhase(phase: ProtocolSessionPhase): void {
    this.phase = phase;
    this.emit();
  }

  private emit(): void {
    const snap = this.snapshotInternal();
    for (const l of this.listeners) l(snap);
  }

  private emitFeed(): void {
    const state = this.feedSnapshot();
    for (const l of this.feedListeners) l(state);
  }

  private postReadyIfPossible(): void {
    const opener = this.getOpener();
    if (!opener) {
      this.setPhase("error");
      return;
    }
    this.postReadyToTarget(opener);
  }

  /** ready 只表示已登记的外部窗口可通信，不再承担独立页面切段。 */
  private tryAcceptChildReady(event: MessageEvent): void {
    if (this.receiver.acceptReady(event)) this.currentAppClientSource = event.source as Window;
  }

  /** 向已登记的真实外部窗口发送传输就绪通知；不授予业务权限。 */
  private postReadyToTarget(target: Window): void {
    this.receiver.sendReady(target);
  }

  /**
   * 当前 Session Window 拥有的"可执行 owner runtime"真值
   * （施工单 2026-06-30 003 硬切换 4.5）。
   *
   * 设计缘由：
   *   - `lockStateValue` 公开语义从"本地 vault 是否已解锁"正式收口为
   *     "当前 Session Window 是否已经拥有可执行 owner runtime"。
   *   - 可执行 owner runtime 的两种来源：
   *       1. `bootstrap_runtime`：launcher 一次性注入的 owner runtime
   *          材料，appView mode 下 `applyLauncherBootstrap` 注册到
   *          `ownerRuntimesBySessionId` 后即对当前窗口持续有效。
 *       2. `vault_runtime`：仅 connect mode 下，本窗口用户后续解锁 +
 *          walletState 中 owner key 可读时由 `resolveOwnerRuntime` 切换到
 *          vault_runtime 来源。
 *   - connect mode 下任一来源可用 → `unlocked`；二者皆不可用 → `locked`。
 *   - appView mode 只认 bootstrap runtime，bootstrap 缺失必须 fail-closed。
   *   - 任一来源可用 → `unlocked`；两者皆不可用 → `locked`。
   *   - 这条真值收口让 appView popup 阶段不再"UI 看似 unlocked，但 accept
   *     阶段仍按 locked 推 waiting_unlock_*"——accept / UI 收口逻辑全部
   *     统一读这一份真值。
   */
  private hasExecutableOwnerRuntime(): boolean {
    // 优先 bootstrap_runtime：哪怕 vault 后续被 relock，runtime 仍有效。
    if (this.ownerRuntimesBySessionId.size > 0) return true;
    // appView 没有 bootstrap_runtime 时必须 fail-closed——即使本地 vault
    // unlocked 也不能返回 true，否则 UI 会显示 unlocked 但 execute 阶段
    // resolveOwnerRuntime() 仍按 locked 处理，造成 UI/执行状态不一致。
    if (this.bootModeValue === "appView") return false;
    // connect mode 下，靠 vault 解锁。
    return this.deps.vault.status() === "unlocked";
  }

  /**
   * 按当前 Session Window 状态计算 `lockStateValue`（施工单 2026-06-30 003）。
   *
   * 不读 `this.lockStateValue` 旧值；只读两类真值源。这样所有"谁能执行"
   * 的判定都走同一个出口，避免再出现"旧值没刷新导致 accept / UI 错位"。
   */
  private computeLockState(): ProtocolPopupLockState {
    return this.hasExecutableOwnerRuntime() ? "unlocked" : "locked";
  }

  private readVaultLockState(): ProtocolPopupLockState {
    // 施工单 2026-06-30 003：startSession 时清空 ownerRuntimesBySessionId，
    // 此时 hasExecutableOwnerRuntime 完全由 vault 状态决定——行为与旧语义一致。
    return this.computeLockState();
  }

  /**
   * 接收一条新 request：建 record，决定初始 phase。
   *
   * 初始 phase 决策（施工单 2026-06-27 001 硬切换）：
   *   - auto-approve 命中 + unlocked → queued（直接入执行队列）。
   *   - auto-approve 命中 + locked → waiting_unlock_auto（解锁后入队）。
   *   - locked + 其它 manual → waiting_unlock_manual（解锁后进 confirming）。
   *   - unlocked + 其它 manual → confirming（启动 timeout）。
   *
   * 注意：auto-approve 命中但 vault 仍 locked 时，**不**直接执行；
   * 必须等 unlock 后再入 queued 执行队列。这是"硬切换"明确要求的
   * 边界，避免 auto-confirm 绕过解锁直接执行。
   */
  private async acceptRequest(
    event: MessageEvent,
    parsed: { protocol: ReceiverRequest; id: string; networkIdentity: NetworkIdentity; method: ProtocolMethod; params: MethodParams<ProtocolMethod>; walletGeneration: string; runGeneration: string; bindingId?: string; aud?: string }
  ): Promise<void> {
    // origin 切换：触发历史载入 + 立即清空旧 origin 视图（施工单 2026-06-27
    // origin 切换：触发历史载入 + 立即清空旧 origin 视图（施工单 2026-06-27
    // 002 反馈修复）。
    //   - 旧实现只更新 `currentOriginValue` 并异步加载历史，旧 origin 的
    //     卡片仍留在 `feedCommands` 里。后续 setRecordPhase → upsertFeedCommand
    //     会拿"旧 origin 历史 + 新 origin 活卡"一起 buildFeedDisplay，让用户
    //     短暂看到跨 origin 混排。
    //   - 新实现：切 origin 时立即把 `feedCommands` 清成"只含新 origin 内
    //     存活记录的投影"；旧 origin 数据仍保留在 `requestsByRecordId` 里
    //     便于切回，但当前视图只显示新 origin。`loadHistoryForOrigin`
    //     完成后再用 业务文档 历史重建当前 origin 视图。
    // 有效来源取 Receiver 的可信受众：网站为真实 origin，沙箱实例为逻辑
    // aud（keymaster-app:<pubkey>）。会话/信封一律以此为准，浏览器不透明
    // origin（"null"）不进入会话记录。
    const effectiveOrigin = parsed.aud ?? event.origin;
    if (this.currentOriginValue !== effectiveOrigin) {
      this.currentOriginValue = effectiveOrigin;
      this.feedCommands = this.buildFeedDisplay(
        this.currentOriginLiveCommands(effectiveOrigin)
      );
      void this.loadHistoryForOrigin(effectiveOrigin);
    }

    const recordId = this.nextRecordId();
    const now = Date.now();
    const source = event.source as Window;
    const origin = effectiveOrigin;
    const method = parsed.method;

    const rec: RequestRecord = {

      protocol: parsed.protocol,
      recordId,
      transportRequestId: parsed.id,
      walletGeneration: parsed.walletGeneration,
      runGeneration: parsed.runGeneration,
      bindingId: parsed.bindingId,
      activitySessionId: this.activitySessionByContext.get(parsed.protocol),
      activityOperationId: this.activityByContext.get(parsed.protocol),
      networkIdentity: parsed.networkIdentity,
      source,
      origin,
      method,
      params: parsed.params,
      phase: "waiting_unlock_manual", // 临时占位，下方会立刻覆盖
      decision: "pending",
      status: "pending",
      enteredPhaseAt: now,
      autoApproved: false,
      // 关键（施工单 2026-06-28 002 硬切换）：`walletPublicKeyHex` +
      // `ownerPublicKeyHex` 在 record 创建时立即绑定一次。后续写卡
      // **不**再读 walletState.snapshot()——即使 popup 会话里用户切换 active
      // key，这条 record 的 owner / session 归属也不会被污染。
      // 业务方法在下方 method 分支里**先**做 session 预校验，再回填
      // 这两个字段；`connect.login` 在 bootstrapConnectLoginRecord
      // 之后回填。
      walletPublicKeyHex: "",
      ownerPublicKeyHex: "",
      createdAt: now,
      updatedAt: now,
      finishedAt: 0,
      errorCode: "",
      errorMessage: ""
    };
    if (method === "bitfs.purchase.status" || method === "bitfs.purchase.range" || method === "bitfs.purchase.price"
      || method === "bitfs.streamseed.read" || (method === "bitfs.streamseed.follow" && (rec.params as MethodParams<"bitfs.streamseed.follow">).enabled === false)) {
      const context = rec.protocol;
      this.directRequests.add(context);
      try {
        rec.walletPublicKeyHex = rec.networkIdentity.publicKeyHex;
        const result = await this.providerDispatch.get(method)!(rec);
        if (!result) return;
        context.signal.throwIfAborted();
        await this.replyResultToRec(rec, result);
      } catch (error) {
        const failure = toProtocolError(error);
        if (!context.signal.aborted) await this.replyErrorToRec(rec, failure.code, failure.message);
      } finally {
        this.directRequests.delete(context);
      }
      return;
    }
    this.requestByContext.set(parsed.protocol, rec);
    this.requestsByRecordId.set(recordId, rec);

    // 决定初始 phase。`setRecordPhase` 只更新内存 feed 卡（施工单
    // 2026-06-27 002 硬切换：feed 投影走 `buildFeedDisplay`，活卡按
    // createdAt asc 稳定排序，不再做"先占位后改 phase"的两次写）。
    //
    // connect.* 三方法（施工单 2026-06-28 001 硬切换）：
    //   - login：locked → waiting_unlock_manual；unlocked → confirming
    //     （UI 渲染"选 key + 确认"视图）。需要拉 walletState.ready keys
    //     候选列表，落到 rec.connectLoginCandidates。session 预校验
    //     不适用——login 阶段还没有 session。
    //     （**不**经过 confirming；施工单 4.3 + 9.2/9.3 明确要求 unlock 后
    //     "只补解锁，自动恢复"——不再多一次人工确认）。session 预校验
    //     失败时（不存在 / 已 revoke / origin 不匹配 / owner 不 ready）
    //     走 fail-fast：locked 时仍要求解锁，unlocked 时直接 queued →
    //     executing → failed（不进 confirming）。
    //   - logout：locked → waiting_unlock_manual；unlocked → 直接 queued
    //     （不需要额外确认 UI，"可无额外交互"）。locked + 手动解锁后
    //     也直接入 queued。**执行完成后**调 vault.lock() 清掉 popup
    //     当前 unlock runtime（施工单 4.4 + 5.1.3 明确要求）。
    if (method === "connect.logout") {
      // logout：unlock 后直接 queued → executing；不需要额外确认 UI。
      rec.autoExecuteAfterUnlock = true;
      this.applyManualPhaseDecision(recordId, origin, /* skipConfirmWhenUnlocked */ true);
      return;
    }
    if (method === "connect.login") {
      const launchTokenParam = (parsed.params as { launchToken?: unknown }).launchToken;
      if (typeof launchTokenParam === "string" && launchTokenParam.length > 0) {
        // 钱包启动分支：launchToken 是唯一真值；**不**要求 walletPublicKeyHex，
        // **不**需要解锁 / 确认 UI。无论当前 vault 是否 locked，record 都先
        // 入 `executionQueue`；由 `drainExecutionQueue()` 走
        // `probeExecutionCondition` 决定立即执行还是 fail-fast。
        // executeConnectLaunch 内部再用 launchToken + 统一
        // `resolveOwnerRuntime` 做 fail-closed 校验。
        // 应用可附带当前入口的来源证明；钱包核对签名与可信来源及令牌绑定来源，
        // 不一致直接 fail-fast（复制证明到另一来源无法建连）。
        const launchParams = parsed.params as { launchToken: string; publicationProof?: unknown; loginChallenge?: string };
        if (launchParams.publicationProof === undefined) {await this.scheduleFailFastRequest(recordId,"invalid_request","internal_error");return;}
        if (launchParams.publicationProof !== undefined) {
          try {
            const verified = verifyLoginPublicationProof(launchParams.publicationProof, origin);
            if (!verified) throw new PublicationProofValidationError("invalid_request", "publicationProof is invalid");
            rec.verifiedAppPublicKeyHex = verified.appPublicKeyHex;
            rec.verifiedPublication = verified.publication;
   rec.verifiedDisplay=verified.display;
          } catch (err) {
            const code = err instanceof PublicationProofValidationError ? err.code : "invalid_request";
            await this.scheduleFailFastRequest(recordId, code, "internal_error");
            return;
          }
        }
        // 版本防降级（URL 渠道）：低于本地下限拒绝执行。
        try {
          if (rec.verifiedAppPublicKeyHex && rec.verifiedPublication && await this.launchFloorViolated(rec.verifiedAppPublicKeyHex, rec.verifiedPublication.appVersion, rec.networkIdentity)) {
            await this.scheduleFailFastRequest(recordId, "app_version_downgrade", "internal_error");
            return;
          }
        } catch {
          await this.scheduleFailFastRequest(recordId, "internal_error", "storage_error");
          return;
        }
        this.setRecordPhase(recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(recordId);
        this.emit();
        this.emitFeed();
        void this.drainExecutionQueue();
        return;
      }
      // 建连时验证发布身份：应用可提交当前入口的来源证明，钱包核对签名与
      // 可信来源；证明 origin 与实际来源不一致、签名无效一律 fail-fast，
      // 不得用受害者证明在另一来源建连。无证明时保持未验证，不继承许可。
      const loginParams = parsed.params as ConnectLoginParams & { publicationProof?: unknown };
      if (this.bootModeValue === "sandbox") {
        // 沙箱身份只来自宿主已验证应用单绑定的实例上下文，不接受页面自报。
        const identity = this.deps.sandboxIdentity;
        if (!identity) {await this.scheduleFailFastRequest(recordId,"invalid_request","internal_error");return;}
        rec.verifiedAppPublicKeyHex = identity.appPublicKeyHex;
        rec.verifiedDisplay = { name: identity.name, description: identity.description, icon: "" };
        rec.verifiedPublication = {
          appVersion: identity.appVersion,
          appPublicKeyHex: identity.appPublicKeyHex,
          name: identity.name,
          description: identity.description,
          icon: "",
          urls: [],
          files: [],
        };
      } else if (loginParams.publicationProof === undefined) {await this.scheduleFailFastRequest(recordId,"invalid_request","internal_error");return;}
      if (loginParams.publicationProof !== undefined) {
        try {
          const verified = verifyLoginPublicationProof(loginParams.publicationProof, origin);
          if (!verified) throw new PublicationProofValidationError("invalid_request", "publicationProof is invalid");
          rec.verifiedAppPublicKeyHex = verified.appPublicKeyHex;
          rec.verifiedPublication = verified.publication;
 rec.verifiedDisplay=verified.display;
        } catch (err) {
          const code = err instanceof PublicationProofValidationError ? err.code : "invalid_request";
          await this.scheduleFailFastRequest(recordId, code, "internal_error");
          return;
        }
      }
      // 版本防降级：低于本地已成功使用过的最高签名版本直接拒绝建连。
      try {
        if (rec.verifiedAppPublicKeyHex && rec.verifiedPublication && await this.launchFloorViolated(rec.verifiedAppPublicKeyHex, rec.verifiedPublication.appVersion, rec.networkIdentity)) {
          await this.scheduleFailFastRequest(recordId, "app_version_downgrade", "internal_error");
          return;
        }
      } catch {
        await this.scheduleFailFastRequest(recordId, "internal_error", "storage_error");
        return;
      }
      rec.applicationKey = permissionKeyFor(origin,rec.verifiedAppPublicKeyHex);
      await this.bootstrapConnectLoginRecord(rec, parsed.params as ConnectLoginParams);
      // login：用户必须选 key → 走 confirming 视图（与现有 manual 路径一致）。
    } else if (method === "channel.publish" || method === "channel.subscription_set") {
      // Channel 的 session id 属于 Session Window transport context，不属于
      // App params。只能使用此前由同一 source + exact origin 建立的登录会话。
      const channelSession = this.channelSessionBySource.get(source);
      if (!channelSession || channelSession.origin !== origin) {
        await this.scheduleFailFastRequest(recordId, "user_rejected", "internal_error");
        return;
      }
      rec.walletPublicKeyHex = channelSession.ownerPublicKeyHex;
      rec.ownerPublicKeyHex = channelSession.ownerPublicKeyHex;
      if (this.lockStateValue === "locked") {
        // 锁定会话立即使 Channel 调用失效；不把 App 请求挂在解锁队列中。
        await this.scheduleFailFastRequest(recordId, "user_rejected", "runtime_missing");
        return;
      }
      rec.autoApproved = true;
      rec.autoExecuteAfterUnlock = true;
      this.setRecordPhase(recordId, "queued");
      rec.enteredPhaseAt = Date.now();
      this.executionQueue.push(recordId);
      this.emit();
      this.emitFeed();
      void this.drainExecutionQueue();
      return;
    } else {
      // 施工单 2026-06-28 002 硬切换：所有外部业务方法都属于某个
      // walletPublicKeyHex。统一预校验 session 真值，session 无效时
      // fail-fast（与 cipher.* 旧逻辑同语义）。
      //
      // 业务方法：identity.get / intent.sign / cipher.encrypt /
      // cipher.decrypt / p2pkh.transfer / feepool.prepare / feepool.commit。
      const sessionParams = parsed.params as { walletPublicKeyHex?: string };
      const sessionId = sessionParams?.walletPublicKeyHex;
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        // 校验层应当已经拒绝；这里是兜底——任何缺 walletPublicKeyHex 的
        // 业务 method 都不允许落 record；按 invalid_request 兜底处理。
        await this.scheduleFailFastRequest(recordId, "user_rejected", "internal_error");
        return;
      }
      const sessionFail = await this.preCheckConnectSession({ ...rec.networkIdentity, publicKeyHex: sessionId }, origin);
      if (sessionFail !== null) {
        await this.scheduleFailFastRequest(recordId, sessionFail.code, sessionFail.reason);
        return;
      }
      // Re-read after precheck to detect revocation/storage failure at this boundary.
      // Preserve the bound owner only after the authority read succeeds.
      let session: ConnectSessionRecord | null = null;
      try {
        session = await this.fetchSessionForBinding({ ...rec.networkIdentity, publicKeyHex: sessionId }, rec.origin);
      } catch (err) {
        await this.scheduleFailFastRequest(recordId, "internal_error", "storage_error");
        return;
      }
      if (session === null) {
        // 极端竞态：preCheck 通过 → session 突然被外部 logout / 删除。
        // 走 fail-fast（与 业务文档 异常区分）。
        await this.scheduleFailFastRequest(recordId, "user_rejected", "internal_error");
        return;
      } else {
        rec.walletPublicKeyHex = sessionId;
        rec.ownerPublicKeyHex = session.ownerPublicKeyHex;
        if (!session.appPublicKeyHex) {await this.scheduleFailFastRequest(recordId,"invalid_request","internal_error");return;}
        rec.applicationKey = applicationKey(session.appPublicKeyHex);
        if (session.appPublicKeyHex) rec.verifiedAppPublicKeyHex = session.appPublicKeyHex;
        if (isFileMethod(method) && !session.origin) {
          // 无 verified App Identity 的 session 不允许
          // 进入执行；对外用稳定 code fail-fast。
          const identityCode: ProtocolErrorCode =
            "msfile_identity_required";
          await this.scheduleFailFastRequest(recordId, identityCode, "storage_error");
          return;
        }
      }
      if (method === "cipher.encrypt" || method === "cipher.decrypt") {
        // cipher.* session 有效：locked → waiting_unlock_manual；
        // unlocked → confirming（与现有 manual confirm 路径一致）。
      }
    }

    if (this.isTerminalPhase(rec.phase)) return;
    if (method === "bitfs.purchase" || method === "bitfs.purchase.open") {
      const params = rec.params as MethodParams<"bitfs.purchase">;
      if (params.clientRequestId !== undefined) {
        try {
          rec.msfileRead = await this.claimMsfileRead(rec, params.seedHashHex, params.clientRequestId);
          if (rec.protocol.signal.aborted || this.isTerminalPhase(rec.phase)) return;
        } catch (error) {
          const failure = toProtocolError(error);
          rec.phase = "failed";
          rec.errorCode = failure.code;
          rec.errorMessage = failure.message;
          rec.finishedAt = rec.updatedAt = Date.now();
          this.writeFeedCommandFor(rec);
          await this.replyErrorToRec(rec, failure.code, failure.message);
          this.emitFeed();
          return;
        }
      }
    }
    // Payment must first obtain a real frozen preview; its external approval is requested before submit, not at the internal wallet signer.
    // 公开协议已移除 payment.prepare/commit/cancel：SDK 校验层拒绝未知方法，不会进入此处。
    if (method === "payment.pay" || method === "application.sign_payment" || method === "application.sign_message" || method === "msfile.import" || method === "bitfs.purchase" || method === "bitfs.purchase.open" || method === "bitfs.streamseed.follow" || method === "apps.launch") {
      rec.autoExecuteAfterUnlock = true;
      this.applyManualPhaseDecision(recordId, origin, true);
      return;
    }
    if (method === "intent.sign") {
      // 业务解释必须在首次进入 confirming 之前生成并冻结；参数非法直接拒绝。
      if ((await this.prepareIntentApproval(rec)) !== null) {
        await this.scheduleFailFastRequest(recordId, "invalid_request", "internal_error");
        return;
      }
      if (this.isTerminalPhase(rec.phase)) return;
    }
    const autoApproved = await this.tryAutoApprove(parsed, origin, rec);
    if (this.isTerminalPhase(rec.phase)) return;
    if (autoApproved) {
      rec.autoApproved = true;
      // auto-approve 路径：unlocked → queued；locked → waiting_unlock_auto。
      if (this.lockStateValue === "unlocked") {
        this.setRecordPhase(recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(recordId);
        this.emit();
        this.emitFeed();
        void this.drainExecutionQueue();
      } else {
        this.setRecordPhase(recordId, "waiting_unlock_auto");
        rec.enteredPhaseAt = Date.now();
        this.emit();
        this.emitFeed();
      }
      return;
    }

    // MSFile 请求可自动执行，仍受解锁与会话校验约束。
    if (
      isFileMethod(parsed.method)
    ) {
      // MSFile 为自动执行业务；价格确认
      // 由 msfile.service gateway 内部处理，不占用 popup 命令流 confirm UI。
      rec.autoApproved = true;
      rec.autoExecuteAfterUnlock = true;
      if (this.lockStateValue === "locked") {
        this.setRecordPhase(recordId, "waiting_unlock_auto");
        rec.enteredPhaseAt = Date.now();
        this.emit();
        this.emitFeed();
      } else {
        this.setRecordPhase(recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(recordId);
        this.emit();
        this.emitFeed();
        void this.drainExecutionQueue();
      }
      return;
    }

    // manual confirm 路径（identity.get / intent.sign / p2pkh.transfer /
    // feepool.*）。
    this.applyManualPhaseDecision(recordId, origin, false);
  }

  /**
   * 同步预校验 connect session 真值。
   *
   * 设计缘由（施工单 2026-06-28 001 硬切换 5.1.2 + 5.2 + 2026-06-28 002
   * 硬切换）：在 acceptRequest 阶段同步校验 session 真值，避免无效
   * session 走"等待解锁 / 确认" UI 才被发现；用户对该 origin 的请求
   * 应直接 fail-fast。校验项与执行阶段 `requireConnectSession` 严格
   * 对齐：session 真值存在 + 未 revoke + origin 匹配 + owner key ready。
   *
   * 返回 `null` 表示校验通过；返回 `{code, reason}` 表示校验失败：
   *   - `code` 是对外 result.error.code（user_rejected / invalid_origin / internal_error）；
   *   - `reason` 是本地 ProtocolFailureReason（写进 record.failureReason）。
   *
   * 跨 origin 区分：accept 阶段读出 session 后立即做 origin 比对，
   * origin 不匹配 → `invalid_origin`（与 identity.get 同语义，
   * 让 caller 知道自己"用的 sessionId 不是该 origin 的"）。
   *
   * 业务文档 不可用或读取失败时，直接 internal_error / storage_error，
   * 不进入确认、签名或执行队列，不把未知授权状态伪装为用户拒绝。
   */
  private async preCheckConnectSession(
    identity: NetworkIdentity,
    origin: string
  ): Promise<{ code: ProtocolErrorCode; reason: ProtocolFailureReason } | null> {
    if (!this.deps.storageRepository) return { code: "internal_error", reason: "storage_error" };
    if (!identity.publicKeyHex) return { code: "internal_error", reason: "internal_error" };
    let session: ConnectSessionRecord | null = null;
    try {
      session = await this.fetchSessionForBinding(identity, origin);
    } catch (err) {
      // An unavailable authority is not a missing/revoked grant or user rejection.
      // Stop before confirmation/execution; never degrade a failed read into consent.
      return { code: "internal_error", reason: "storage_error" };
    }
    if (session === null) {
      // 校验失败：不存在 / 已 revoke —— 不能直接告诉 caller 哪一种，
      // 统一 `user_rejected`。
      return { code: "user_rejected", reason: "internal_error" };
    }
    // 跨 origin 区分：与 identity.get 同语义。execute 阶段
    // `requireConnectSession` 也会做同样校验，accept 阶段提前
    // 给出精确错误码。
    if (session.origin !== origin) {
      return { code: "invalid_origin", reason: "internal_error" };
    }
    const active = this.deps.walletState.snapshot().activePublicKeyHex;
    if (active && active.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase()) {
      // 单 Key 本地钱包下这是唯一的「owner 不匹配」形态：session 绑定的
      // 公钥不是当前唯一 Key。给出精确 reason，执行阶段的
      // `assertSessionOwnerIsActive` 会给出同一结论。
      return { code: "user_rejected", reason: "session_owner_mismatch" };
    }
    if (!this.requireCurrentOwnerKey(session.ownerPublicKeyHex)) {
      // 没有可用 Key（锁定/未初始化）：session 仍然存在，但当前无法执行。
      return { code: "user_rejected", reason: "internal_error" };
    }
    return null;
  }

  /**
   * 按 sessionId 取 connect session 真值（不区分 origin，由 caller 决定
   * 跨 origin 错误码）。
   *
   * 关键不变量（施工单 2026-06-28 002 硬切换）：
   *   - 不存在 / 已 revoke → 返回 `null`；caller 触发 fail-fast。
   *   - 业务文档 异常 / 业务文档 不可用 → **抛错**。让 caller 区分"session 失效"
   *     与"业务文档 异常"两种 case：业务文档 异常**不**走 fail-fast 路径——与
   *     旧"业务文档 unavailable 降级"边界一致：p2pkh / cipher / 业务
   *     方法仍走 manual confirm（execute 阶段再校验）。Fail-fast 只
   *     用于"session 真值确凿无效"，**不**用于"业务文档 查不到"。
   *   - 跨 origin 不在本函数判断；caller 拿到 session 后自己
   *     `session.origin !== event.origin` 决定走 `invalid_origin`。
   */
  /** SDK 付款账本只接受 96 字符内的 ID；压缩已有网络/公钥/来源坐标，不签发授权 ID。 */
  private async connectBindingKey(identity: NetworkIdentity, origin: string): Promise<string> {
    const coordinate = JSON.stringify([identity.bsvNetwork, identity.publicKeyHex.toLowerCase(), origin,crypto.randomUUID()]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(coordinate)));
    return "connect." + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }

  private async publicOwnerKey(identity: NetworkIdentity): Promise<KeyIdentity | undefined> {
    const publicKeyHex = identity.publicKeyHex;
    const active = this.requireCurrentOwnerKey(publicKeyHex);
    if (active && sameNetworkIdentity(active, identity)) return active;
    const stored = await this.deps.vault.getCurrentKey();
    if (!stored || !sameNetworkIdentity(stored, identity)) return undefined;
    return { bsvNetwork: stored.bsvNetwork, publicKeyHex: stored.publicKeyHex, label: stored.label,
      backend: "software" as const,
      capabilities: ["p2pkh"], createdAt: new Date().toISOString() };
  }

  private async fetchSessionForBinding(identity: NetworkIdentity, origin: string): Promise<ConnectSessionRecord | null> {
    const publicKeyHex = identity.publicKeyHex;
    if (!/^(02|03)[0-9a-f]{64}$/iu.test(publicKeyHex)) return null;
    if (!this.deps.storageRepository) return null;
    const cached = await this.deps.storageRepository.getConnectSession(identity, origin,this.currentAuthorizationId);
    if (cached?.revokedAt !== null && cached !== null) return null;
    if (cached) return sameNetworkIdentity(cached.networkIdentity, identity) ? cached : null;
    return null;
  }

  /**
   * 让一条已建 record "fail-fast"：直接 phase=failed 并回复错误 result。
   *
   * 设计缘由（施工单 2026-06-28 001 硬切换 5.1.2 / 5.2 + 反例反馈）：
   *   - session 真值无效（不存在 / 已 revoke / origin 不匹配 / owner key
   *     不 ready）时**必须直接失败**：不让用户走任何"解锁" / "确认" UI。
   *   - 无效 session 失败路径**不依赖** vault unlock：replyErrorToRec 只
   *     走 postMessage，不读 vault / walletState 状态。
   *   - 因此 locked 与 unlocked 一视同仁——fail-fast 在两种状态下都直接
   *     收口为 phase=failed，对外回 result(ok=false)。**不**进入
   *     waiting_unlock_manual。
   *
   * 关键不变量：
   *   - fail-fast 的 record 不进 executionQueue / 不 drainExecutionQueue；
   *     executionQueue 的 drain 检查 `lockStateValue === "unlocked"`，
   *     走队列意味着 locked 时会被挂起，违反"直接失败"。
   *   - 不动 syncWalletState / autoExecuteAfterUnlock——fail-fast record
   *     已经没有"unlock 后怎么办"的概念。
   */
  private async scheduleFailFastRequest(
    recordId: string,
    code: ProtocolErrorCode,
    reason: ProtocolFailureReason
  ): Promise<void> {
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    rec.phase = "failed";
    rec.decision = "failed";
    rec.status = "failed";
    rec.errorCode = code;
    rec.errorMessage =
      code === "invalid_origin"
        ? "invalid origin"
        : code === "invalid_request"
          ? "Invalid request"
          : code === "asset_not_enabled"
            ? "Requested asset is not enabled in Keymaster settings"
            : "User rejected";
    rec.failureReason = reason;
    rec.finishedAt = Date.now();
    rec.updatedAt = rec.finishedAt;
    // 写 feed 历史卡（终态）。
    await this.persistFeedCommandFor(rec);
    this.emitFeed();
    // 直接向 opener 回 result。fire-and-forget：postMessage 失败不影响
    // 本地 record 终态；与现有 dispatch 收尾保持一致。
    await this.replyErrorToRec(rec, code, rec.errorMessage);
    this.emit();
  }

  /**
   * 决定 manual confirm 路径的初始 phase。
   *
   * `skipConfirmWhenUnlocked`：connect.logout 用此跳过 unlocked 时的 confirming
   * 视图（"可无额外交互，快速完成"）。
   */
  private applyManualPhaseDecision(
    recordId: string,
    origin: string,
    skipConfirmWhenUnlocked: boolean
  ): void {
    if (this.lockStateValue === "locked") {
      this.setRecordPhase(recordId, "waiting_unlock_manual");
      const rec = this.requestsByRecordId.get(recordId);
      if (rec) rec.enteredPhaseAt = Date.now();
      this.emit();
      this.emitFeed();
      return;
    }
    // unlocked：
    if (skipConfirmWhenUnlocked) {
      this.setRecordPhase(recordId, "queued");
      const rec = this.requestsByRecordId.get(recordId);
      if (rec) rec.enteredPhaseAt = Date.now();
      this.executionQueue.push(recordId);
      this.emit();
      this.emitFeed();
      void this.drainExecutionQueue();
      return;
    }
    this.setRecordPhase(recordId, "confirming");
    const rec = this.requestsByRecordId.get(recordId);
    if (rec) rec.enteredPhaseAt = Date.now();
    // 推进到 confirming 的瞬间决定 timeout 快照：
    // sync cache 命中 → 用 cache 真值（不热更新）；
    // cache miss → 30s 兜底（允许后续 clamp down）。
    const snapshot = this.resolveConfirmTimeoutSnapshot(origin);
    this.startConfirmTimeout(recordId, snapshot.initialSeconds, snapshot.startedFromFallback);
    this.emit();
    this.emitFeed();
    void this.refreshTimeoutFromOriginConfig(recordId, origin);
  }

  /**
   * 准备 `connect.login` record：读取当前唯一钱包的公开元数据。
   * 任何 业务文档 / walletState 异常都**不**当场拒掉 request——service 仍按 manual
   * 路径推进；执行阶段会再次校验，失败时回 `user_rejected` + 本地 reason。
   */
  private async bootstrapConnectLoginRecord(rec: RequestRecord, _params: ConnectLoginParams): Promise<void> {
    try {
      // 单 Key 本地钱包：候选列表最多只有一个元素——当前唯一 Key。
      // connect.login 不再让用户在多把 Key 之间选择。
      const current = await this.publicOwnerKey(rec.networkIdentity);
      this.assertWalletRunCurrent(rec);
      rec.connectAuthBackend = "software";
      rec.connectLoginWallet = current
        ? { publicKeyHex: current.publicKeyHex, label: current.label }
        : undefined;
    } catch (err) {
      rec.connectLoginWallet = undefined;
    }
  }

  /** External operation grants belong to the application, independently for each method.
   * Unknown grants never silently authorize execution. Payment obtains a frozen preview and checks its own grant before submission.
   * Connection, wallet-generation and real business-state checks remain in the execution path; no wallet-internal approval is installed here.
   */
  /**
   * 审批前准备：严格解析签名内容并生成钱包自己的业务解释，冻结到记录上。
   * 已知协议但参数非法时返回错误原因（调用方直接拒绝，不进入审批）；
   * 未知意图生成未知警告摘要。App 自述文本不参与解释生成。
   */
  private async trustedServiceOriginsFor(rec: RequestRecord): Promise<readonly string[] | undefined> {
    if (rec.verifiedPublication?.urls?.length) {
      return rec.verifiedPublication.urls.map(entry => entry.origin);
    }
    if (this.deps.getApplicationPublicationOrigins && rec.verifiedAppPublicKeyHex) {
      try {
        return await this.deps.getApplicationPublicationOrigins(rec.verifiedAppPublicKeyHex);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private formatUntrustedIntentSummary(rec: RequestRecord, business: { action: string; explanation: string; service: string }): string {
    return `未知签名 · 目标服务未经验证。应用来源：${rec.origin}；实际目标：${business.service}；请求内容：${business.action}，${business.explanation}钱包能够解析请求内容，但无法确认目标服务与当前应用的关系。签署可能产生业务责任。`;
  }

  private async prepareIntentApproval(rec: RequestRecord): Promise<string | null> {
    const params = rec.params as IntentSignParams;
    const contentBytes = new Uint8Array(params.content.bytes);
    if (params.contentType === DOMAIN_INTENT_CONTENT_TYPE) {
      const intent = parseDomainIntent(contentBytes);
      if (!intent) return "域名意图 JSON 非法";
      const classification = classifyDomainIntent(intent, rec.networkIdentity.bsvNetwork, await this.trustedServiceOriginsFor(rec));
      if (classification.kind === "invalid") return classification.reason;
      if (classification.kind === "known") {
        rec.approvalSummary = `${classification.action}：${classification.explanation} 目标服务：${intent.service}；应用来源：${rec.origin}。`;
        rec.intentExplanation = classification.explanation;
        return null;
      }
      if (classification.kind === "unknown" && classification.business) {
        rec.approvalSummary = this.formatUntrustedIntentSummary(rec, classification.business);
        rec.intentExplanation = "Keymaster intent signature";
        return null;
      }
    }
    rec.approvalSummary = `未知签名，钱包无法判断签署后的业务责任。内容类型 ${params.contentType}，${contentBytes.byteLength} 字节，摘要 ${bytesToHex(sha256Bytes(contentBytes))}。`;
    rec.intentExplanation = "Keymaster intent signature";
    return null;
  }

  private async tryAutoApprove(
    parsed: { id: string; networkIdentity: NetworkIdentity; method: ProtocolMethod; params: MethodParams<ProtocolMethod> },
    origin: string,
    _rec: RequestRecord
  ): Promise<boolean> {
    // 固定自动：身份固定声明与加解密不再逐项许可（执行仍复核校验/连接/解锁）。
    if (parsed.method === "identity.get" || parsed.method === "cipher.encrypt" || parsed.method === "cipher.decrypt") return true;
    if (parsed.method === "intent.sign") {
      // 永久签名仅适用于钱包完整识别的已知域名服务指令；未知意图始终人工。
      if (!_rec.applicationKey || !_rec.verifiedAppPublicKeyHex) return false;
      const params = parsed.params as IntentSignParams;
      if (params.contentType !== DOMAIN_INTENT_CONTENT_TYPE) return false;
      const intent = parseDomainIntent(new Uint8Array(params.content.bytes));
      if (!intent || classifyDomainIntent(intent, _rec.networkIdentity.bsvNetwork, await this.trustedServiceOriginsFor(_rec)).kind !== "known") return false;
      try {
        const effective = await this.loadEffectiveAuthorizationSettings({
          network: _rec.networkIdentity.bsvNetwork,
          walletPublicKeyHex: _rec.networkIdentity.publicKeyHex,
          appPublicKeyHex: _rec.verifiedAppPublicKeyHex,
        });
        return effective.settings.permanentIntentSignEnabled;
      } catch {
        return false; // 配置不可用时转人工，不静默放行
      }
    }
    if (parsed.method === "payment.pay") return false; // 取得冻结预览后按双额度与识别结果决定
    if (parsed.method.startsWith("chain.") || parsed.method === "application.key" || parsed.method === "bitfs.seller.status") return true;
    if (parsed.method === "payment.status" || parsed.method === "feepool.prepare" || parsed.method === "feepool.commit") return true;
    // connect.* 走 manual 路径（施工单 2026-06-28 001）：
    //   - connect.login：用户必须明确确认当前钱包；
    //   - connect.logout：unlocked 时直接入队执行（不需要额外确认 UI），
    //     locked 时进入 waiting_unlock_manual，解锁后直接入队。
    // auto-approve 配置对 connect.* 不生效——caller 主动发 connect.* 已经是
    // "希望走 connect 流程"的信号，不应被 per-origin auto-approve 跳过。
    return false;
  }

  private async getOriginSettingsCached(origin: string): Promise<ProtocolOriginSettingsRecord | null> {
    const cached = this.originCache.get(origin);
    if (cached) return cached;
    if (!this.deps.storageRepository) return null;
    try {
      const raw = await this.deps.storageRepository.getOrigin(origin);
      if (raw) {
        const normalized = normalizeOriginSettings(raw, origin);
        this.originCache.set(origin, normalized);
        return normalized;
      }
      return raw;
    } catch {
      return null;
    }
  }

  /* ============== 锁屏 / 解锁 / relock ============== */

  /**
   * vault 状态变化时由外部（popup 或 vault）调用：service 同步 lockState
   * 并执行 relock / unlock 收口。
   *
   * 状态仅从当前 Vault 与仍有效的授权 runtime 派生，不接受外部锁屏布尔值。
   * 没有状态变化时不重复撤销 Channel 会话；runtime 就绪后使用同一入口推进等待请求。
   *
   * 收口语义：
   *   - 状态从 unlocked → locked：所有 `confirming` → `waiting_unlock_manual`
   *     + 清 timeout；`queued` 保持；`executing` 当前这条允许跑完。
   *   - 状态从 locked → unlocked：批量推进 `waiting_unlock_*`。
   *     `authUnlockInProgress` 期间跳过批量推进（auth 页自己处理）。
   */
  syncWalletState(...args: []): void {
    if (args.length) throw new TypeError("Wallet state notifications do not accept state arguments");
    const next = this.computeLockState();
    if (this.lockStateValue === next) return;
    if (next === "locked") {
      // 锁定时结束当前永久活动会话；解锁后同一绑定的后续调用另开续行会话。
      this.endOpenActivitySessions("locked");
      // Vault 锁定会立即撤销所有 Session Window Channel caller；后续 App
      // 必须重新建立 session/订阅，不能复用锁前的授权上下文。
      this.releaseAllChannelSessions();
      this.channelSessionBySource.clear();
      this.channelSubscriptionsBySessionId.clear();
      this.channelQuotaBySessionId.clear();
      this.channelRunGeneration++;
    }
    this.lockStateValue = next;
    if (next === "locked") {
      // relock 硬收口：所有 confirming → waiting_unlock_manual，清 timeout。
      for (const [, rec] of this.requestsByRecordId) {
        if (rec.phase === "confirming") {
          this.clearConfirmTimeout(rec.recordId);
          this.setRecordPhase(rec.recordId, "waiting_unlock_manual");
          rec.enteredPhaseAt = Date.now();
        }
      }
      // queued 保持；executing 当前这一条允许跑完。
      // 执行器暂停取新任务：drainExecutionQueue 会判定 lockState。
    } else {
      if (this.authUnlockInProgress) {
        return;
      }
      // unlock 批量推进。
      const manualRecs: RequestRecord[] = [];
      const autoRecs: RequestRecord[] = [];
      for (const [, rec] of this.requestsByRecordId) {
        if (rec.phase === "waiting_unlock_manual") manualRecs.push(rec);
        else if (rec.phase === "waiting_unlock_auto") autoRecs.push(rec);
      }
      for (const rec of manualRecs) {
        // autoExecuteAfterUnlock：connect.logout / cipher.* fail-fast
        // 在解锁后直接 queued（不进入 confirming 视图）。
        if (rec.autoExecuteAfterUnlock) {
          this.setRecordPhase(rec.recordId, "queued");
          rec.enteredPhaseAt = Date.now();
          this.executionQueue.push(rec.recordId);
        } else {
          this.setRecordPhase(rec.recordId, "confirming");
          rec.enteredPhaseAt = Date.now();
          // 推进到 confirming 的瞬间决定 timeout 快照：
          // sync cache 命中 → 用 cache 真值（不热更新）；
          // cache miss → 30s 兜底（允许后续 clamp down）。
          const snapshot = this.resolveConfirmTimeoutSnapshot(rec.origin);
          this.startConfirmTimeout(
            rec.recordId,
            snapshot.initialSeconds,
            snapshot.startedFromFallback
          );
          // 与 resumeAfterUnlock 对齐：cache miss 时 timer 用 30s 兜底启动，
          // refresh 异步 clamp 到 业务文档 真值；per-origin timeout 配置必须生效。
          void this.refreshTimeoutFromOriginConfig(rec.recordId, rec.origin);
        }
      }
      for (const rec of autoRecs) {
        this.setRecordPhase(rec.recordId, "queued");
        rec.enteredPhaseAt = Date.now();
        this.executionQueue.push(rec.recordId);
      }
      void this.drainExecutionQueue();
    }
    this.phase = this.snapshotPhaseFromRequests();
    this.emit();
    this.emitFeed();
  }

  /* ============== Confirming Timeout ============== */

  /**
   * 启动某条 confirming request 的 timeout 计时器。
   *
   * 设计要点（施工单 2026-06-27 001 硬切换 + 施工单 003）：
   *   - 每条 confirming request 独立 timer；进入 confirming 时启动。
   *   - cache miss 用缺省 30 兜底；业务文档 返回后**clamp down**（不 extend）。
   *   - 修改站点 timeout **不**热更新当前正在倒计时的 request。
   */
  /**
   * 启动单条 confirming request 的 timeout 倒计时。
   *
   * 设计缘由（施工单 2026-06-28 002 硬切换 timeout 收口）：
   *   - 调用方在“进入 confirming 的那个瞬间”已经决定本次 request 的
   *     超时快照（同步 cache 命中 → 用 cache 值 / cache miss →
   *     默认 30s 兜底）；本函数**不**再读全局 `originCache`——避免
   *     cache 在 preCheck / loadHistoryForOrigin microtask flush 期间
   *     被提前填充，timer 误读到 60s 而非走 30s 兜底。
   *   - `startedFromFallback`：true 表示本次走了 30s 兜底，后续
   *     `refreshTimeoutFromOriginConfig` 才允许 clamp down；false
   *     表示本次已拿到 cache 真值，后续不允许热更新（业务文档 真值晚到
   *     也**不** extend）。
   */
  private startConfirmTimeout(
    recordId: string,
    initialSeconds: number,
    startedFromFallback: boolean
  ): void {
    this.clearConfirmTimeout(recordId);
    const now = Date.now();
    const startedAtMs = now;
    const timeoutMs = initialSeconds * 1000;
    const tickHandle = setInterval(() => {
      const t = this.timersByRecordId.get(recordId);
      if (!t || !t.tickHandle) return;
      const rec = this.requestsByRecordId.get(recordId);
      // request 已不在 confirming（被 confirm / reject / cancel / 收尾）→ 退出。
      if (!rec || rec.phase !== "confirming") {
        this.clearConfirmTimeout(recordId);
        return;
      }
      if (this.deps.walletState.snapshot().screenMasked) return;
      const tickNow = Date.now();
      if (tickNow >= this.effectiveConfirmDeadline(t)) {
        this.clearConfirmTimeout(recordId);
        void this.finalizeRequestByTimeout(recordId);
        return;
      }
      this.emitFeed();
    }, 1000);
    this.timersByRecordId.set(recordId, {
      timeoutMs,
      tickHandle,
      startedAtMs,
      maskTimeAtStartMs: this.maskTimeMs(now),
      startedFromFallback
    });
    this.emit();
  }

  /**
   * 异步刷 origin 配置后，按 业务文档 真值重新评估当前 request 的
   * timeout deadline。
   *
   * 设计缘由（施工单 2026-06-28 002 硬切换 timeout 收口）：
   *   - **只**对 `startedFromFallback === true` 的 request 生效——已经
   *     走同步 cache 命中的 request **不**允许 业务文档 真值晚到后再热更新。
   *     收口掉“修改站点 timeout 配置热更新正在倒计时的 request”的边界。
   *   - `newDeadline < currentDeadline` 才更新（只缩短，不延长）。
   *   - `newDeadline <= Date.now()` 时立即 `finalizeRequestByTimeout`，
   *     不等下一个 tick——晚到的小 timeout 立即生效。
   */
  private async refreshTimeoutFromOriginConfig(recordId: string, origin: string): Promise<void> {
    const cached = await this.getOriginSettingsCached(origin);
    const t = this.timersByRecordId.get(recordId);
    if (!t) return;
    if (!t.startedFromFallback) return; // 已走 cache 真值 → 不热更新
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec || rec.phase !== "confirming") return;
    if (!cached) return;
    const actualSeconds = cached.confirmTimeoutSeconds;
    if (!actualSeconds || actualSeconds <= 0) return;
    const actualMs = actualSeconds * 1000;
    if (actualMs < t.timeoutMs) {
      t.timeoutMs = actualMs;
      this.emitFeed();
      this.emit();
      if (!this.deps.walletState.snapshot().screenMasked && this.effectiveConfirmDeadline(t) <= Date.now()) {
        await this.finalizeRequestByTimeout(recordId);
      }
    }
  }

  private clearConfirmTimeout(recordId: string): void {
    const t = this.timersByRecordId.get(recordId);
    if (t) {
      clearInterval(t.tickHandle);
      this.timersByRecordId.delete(recordId);
    }
  }

  /**
   * 决定本次 request 进入 confirming 时的 timeout 快照。
   *
   * 设计缘由（施工单 2026-06-28 002 硬切换 timeout 收口）：
   *   - 同步 cache 命中 → 用 cache 真值启动 timer；后续 业务文档 真值晚到**不**
   *     热更新（`startedFromFallback = false`）。
   *   - 同步 cache miss → 用 `DEFAULT_CONFIRM_TIMEOUT_SECONDS`
   *     （30s）兜底；后续 业务文档 真值晚到**只**允许 clamp down
   *     （`startedFromFallback = true`）。
   *
   * 谁把 request 推进到 `confirming`，谁就在“推进那个瞬间”调用本
   * helper 拿快照，**不**让 `startConfirmTimeout` 隐式读全局 cache。
   */
  private resolveConfirmTimeoutSnapshot(origin: string): {
    initialSeconds: number;
    startedFromFallback: boolean;
  } {
    const cached = this.originCache.get(origin);
    if (cached && cached.confirmTimeoutSeconds > 0) {
      return { initialSeconds: cached.confirmTimeoutSeconds, startedFromFallback: false };
    }
    return { initialSeconds: DEFAULT_CONFIRM_TIMEOUT_SECONDS, startedFromFallback: true };
  }

  /**
   * timeout 收尾：phase/decision 走 failed，status 单独 timed_out，
   * failureReason = "request_timeout"；对外仍回 user_rejected。
   */
  private async finalizeRequestByTimeout(recordId: string): Promise<void> {
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (rec.phase !== "confirming") return;
    this.clearConfirmTimeout(recordId);
    rec.paymentApproval?.("reject");
    rec.paymentApproval = undefined;
    rec.phase = "timed_out";
    rec.errorCode = "user_rejected";
    rec.errorMessage = "User rejected";
    rec.failureReason = "request_timeout";
    rec.finishedAt = Date.now();
    rec.updatedAt = rec.finishedAt;
    await this.persistFeedCommandFor(rec);
    this.emitFeed();
    await this.replyErrorToRec(rec, "user_rejected", "User rejected");
    this.emit();
  }

  /* ============== Cancel ============== */

  /**
   * cancel 收尾：对外统一 `user_rejected`，本地用 `failureReason`
   * 区分"用户本地取消"与"client 主动 cancel"。
   */
  private async finalizeRequestByCancel(
    recordId: string,
    failureReason: "user_canceled" | "client_canceled"
  ): Promise<void> {
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (!this.isRequestCancellable(rec)) return;
    rec.cancelRequested = true;
    rec.abortController?.abort();
    this.clearConfirmTimeout(recordId);
    rec.paymentApproval?.("reject");
    rec.paymentApproval = undefined;
    rec.phase = "rejected";
    rec.errorCode = "user_rejected";
    rec.errorMessage = "User rejected";
    rec.failureReason = failureReason;
    rec.finishedAt = Date.now();
    rec.updatedAt = rec.finishedAt;
    await this.persistFeedCommandFor(rec);
    await this.replyErrorToRec(rec, "user_rejected", "User rejected");
    this.emitFeed();
    this.emit();
  }

  /* ============== 全局串行执行 ============== */

  /**
   * 执行器：从 `executionQueue` FIFO 取一条执行；同一时刻只允许一条
   * `executing`。
   *
   * 施工单 2026-06-30 002 硬切换：取消 `lockStateValue === "unlocked"`
   * 作为所有 request 的统一前置门。每条 record 在入队执行前都先
   * `probeExecutionCondition(rec)`：
   *   - 当前 record 能解析到 owner runtime → 立即执行；
   *   - 当前 record 解析不到 owner runtime，但 unlock 后能从 vault
   *     重建 → 推到 `waiting_unlock_manual`（沿用旧 manual 卡路径）；
   *   - 当前 record 解析不到 owner runtime，且解锁也无法成立 →
   *     fail-fast，本地 reason = `runtime_missing`，对外
   *     `user_rejected`。
   *
   * 这样 lockState 不再是"全局总闸"；locked 时只要 bootstrap owner
   * runtime 已就绪，钱包启动登录等业务请求照常执行——正是本次硬切
   * 要修复的现场故障。
   */
  private async drainExecutionQueue(): Promise<void> {
    if (this.executingRecordId !== null) return; // 已有正在执行的；当前条跑完后由 `runRequest` 内的 finally 触发下一次 drain。
    if (this.executionQueue.length === 0) return;
    if (this.drainingExecutionQueue) return;
    this.drainingExecutionQueue = true;
    try {
      while (this.executionQueue.length > 0 && this.executingRecordId === null) {
        const recordId = this.executionQueue[0];
        if (typeof recordId !== "string") {
          // 防御性：executionQueue 在代码内只 push 字符串，但 TS 推导
          // 出 `string | undefined`（数组下标）；非字符串时直接 shift。
          this.executionQueue.shift();
          continue;
        }
        const rec = this.requestsByRecordId.get(recordId);
        if (!rec) {
          this.executionQueue.shift();
          continue;
        }
        if (rec.phase !== "queued") {
          this.executionQueue.shift();
          continue;
        }
      // 按当前 record 自己判定能否执行——不再用全局 lockState 卡。
        const decision = await this.probeExecutionCondition(rec);
        if (decision.kind === "block_unlock") {
        // 等 vault 解锁；保持队首，等待 `syncWalletState()` 后
        // 由它触发的 drainExecutionQueue 再走一遍。
          this.setRecordPhase(rec.recordId, decision.targetPhase);
          rec.enteredPhaseAt = Date.now();
          this.executionQueue.shift();
          this.emit();
          this.emitFeed();
          continue;
        }
        if (decision.kind === "fail") {
        // runtime 真拿不到（bootstrap lost 且 vault 也不能重建）——
        // 立即 fail-fast，写本地 reason = `runtime_missing`，对外
        // `user_rejected`。
          this.executionQueue.shift();
          rec.phase = "failed";
          rec.errorCode = decision.storageError ? "internal_error" : "user_rejected";
          rec.errorMessage = decision.storageError ? "Connect session storage unavailable" : "User rejected";
          rec.failureReason = decision.storageError ? "storage_error" : "runtime_missing";
          rec.finishedAt = Date.now();
          rec.updatedAt = rec.finishedAt;
          try {
            await this.persistFeedCommandFor(rec);
          } catch (error) {
            rec.errorCode = "internal_error";
            rec.errorMessage = "Command history could not be persisted";
            rec.failureReason = "storage_error";
            await this.replyErrorToRec(rec, "internal_error", rec.errorMessage);
            this.emitFeed();
            this.emit();
            continue;
          }
          await this.replyErrorToRec(rec, decision.storageError ? "internal_error" : "user_rejected", rec.errorMessage);
          this.emitFeed();
          this.emit();
          continue;
        }
        // decision.kind === "execute"：取出队首并执行。
        this.executionQueue.shift();
        const execute = async (lease?: ConnectExecutionLease) => {
          if (this.isTerminalPhase(rec.phase) || rec.cancelRequested) return;
          rec.executionLease = lease;
          this.executingRecordId = recordId;
          this.setRecordPhase(recordId, "executing");
          rec.enteredPhaseAt = Date.now();
          try { await this.runRequest(rec); } finally { rec.executionLease = undefined; this.executingRecordId = null; }
        };
        try { if (this.deps.runConnectRequest) await this.deps.runConnectRequest(execute); else await execute(); } catch { /* Request failures are finalized by runRequest or runtime revocation. */ }
      }
    } finally {
      this.drainingExecutionQueue = false;
    }
  }

  /** connect.login 携带 SDK 注入的一次性令牌时走钱包启动授权分支，不进审批。 */
  private isLaunchLoginRecord(rec: RequestRecord): boolean {
    if (rec.method !== "connect.login") return false;
    const token = (rec.params as { launchToken?: unknown } | undefined)?.launchToken;
    return typeof token === "string" && token.length > 0;
  }

  /**
   * 按当前 record 自己判定能否立即执行。
   *
   * 设计缘由（施工单 2026-06-30 002 硬切换）：
   *   - 不再用全局 `lockState === "unlocked"` 做总闸；
   *   - 改为按 record 实际能拿到的 owner runtime 决定：
   *       - `execute`: 当前能解析到 owner runtime（任一来源）；
   *       - `block_unlock`: 当前解析不到，但解锁后能从 vault 重建；
   *       - `fail`: 解析不到，且解锁也无法成立。
   *   - `connect.login` / `connect.logout` 由
   *     connect.* auth 流程单独处理；这里只覆盖外部业务方法（含
   *     钱包启动分支）。
   *
   * 返回 `targetPhase`：当返回 `block_unlock` 时推到该 phase，便于 caller
   * （`drainExecutionQueue`）把 record 状态写入。
   */
  private async probeExecutionCondition(
    rec: RequestRecord
  ): Promise<
    | { kind: "execute" }
    | { kind: "block_unlock"; targetPhase: "waiting_unlock_manual" | "waiting_unlock_auto" }
    | { kind: "fail"; storageError?: true }
  > {
    // connect.* 自有登录 UI / 流程，由 service 走专门的 connect auth
    // 路径；不依赖 owner runtime resolver。直接 execute。
    if (
      rec.method === "connect.logout" ||
      (rec.method === "connect.login" && !this.isLaunchLoginRecord(rec))
    ) {
      return { kind: "execute" };
    }
    // connect.login 钱包启动分支是非 walletPublicKeyHex 的授权入口；session 真值
    // 通过 launchToken 在 `launchTokensByToken` 内取。
    let sessionId: string | undefined;
    const launchLogin = this.isLaunchLoginRecord(rec);
    if (launchLogin) {
      const token = (rec.params as { launchToken?: string } | undefined)?.launchToken;
      if (!token) {
        return { kind: "fail" };
      }
      const record = this.launchTokensByToken.get(token);
      if (!record) {
        return { kind: "fail" };
      }
      sessionId = record.walletPublicKeyHex;
    } else if (rec.method === "channel.publish" || rec.method === "channel.subscription_set") {
      sessionId = rec.walletPublicKeyHex || undefined;
    } else {
      const params = rec.params as { walletPublicKeyHex?: string } | undefined;
      sessionId = params?.walletPublicKeyHex;
    }
    if (!sessionId) {
      return { kind: "fail" };
    }
    let session: ConnectSessionRecord | null = null;
    try {
      if(launchLogin) {
        const token = (rec.params as { launchToken: string }).launchToken;
        const launch=this.launchTokensByToken.get(token);
        if(launch?.appOrigin===rec.origin && rec.verifiedAppPublicKeyHex)session=launch.stagedSession;
      } else {
        session = await this.fetchSessionForBinding({ ...rec.networkIdentity, publicKeyHex: sessionId }, rec.origin);
      }
    } catch {
      return {kind:"fail",storageError:true};
    }
    if (!session || session.revokedAt !== null) {
      return { kind: "fail" };
    }
    // 1. bootstrap_runtime 来源：刚启动 Session Window 时已有。
    if (this.ownerRuntimesBySessionId.has(session.ownerPublicKeyHex)) {
      return { kind: "execute" };
    }
    // 2. vault_runtime 来源：本窗口 vault 已 unlock 且能拿到 owner key。
    if (this.lockStateValue === "unlocked") {
      try {
        const key = this.requireCurrentOwnerKey(session.ownerPublicKeyHex);
        if (key) {
          return { kind: "execute" };
        }
      } catch {
        // fallthrough
      }
      // unlocked 但解析不到 owner → fail-fast。
      return { kind: "fail" };
    }
    // 3. 当前窗口 locked。
    //   - 先**预判**"解锁后能不能拿到 owner runtime"——这一步只读
    //     walletState 元数据，**不**要求 vault 解锁：
    //       - session 绑定的 owner 公钥不是当前唯一 Key（钱包已重置并
    //         重新初始化为另一把 Key）→ 解锁了也拿不到 → 直接 fail-fast，
    //         让用户明确知道 "session 绑定的 Key 已不是本钱包的 Key"。
    //       - owner 公钥与当前唯一 Key 一致 → 等解锁；解锁后由 syncWalletState
    //         重新触发 drainExecutionQueue → 走第 2 步拿到 execute。
    //   - 这把 "locked + 等下去也无解" 的请求挡在 unlocked 流程之前；
    //     避免无谓解锁。
    //
    // 关键：这里**不能**用 requireCurrentOwnerKey()——它在锁定态必然返回
    // undefined，会把"owner 就是这把 Key、只是还没解锁"误判成 fail-fast。
    // 判定只需要比对公钥身份，那是纯投影读取。
    const active = this.deps.walletState.snapshot().activePublicKeyHex;
    if (active && active.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase()) {
      return { kind: "fail" };
    }
    // - 如果是钱包启动登录，bootstrap 没就绪就根本不会被
    //   consume；这里 probe 也会命中该路径。
    return {
      kind: "block_unlock",
      targetPhase: rec.autoApproved ? "waiting_unlock_auto" : "waiting_unlock_manual"
    };
  }

  /**
   * 执行单条 request。收尾：成功 → approved；失败 → failed。
   */
  private async runRequest(rec: RequestRecord): Promise<void> {
    rec.abortController = new AbortController();
    try {
      this.assertWalletRunCurrent(rec);
      this.receiver.assertCurrent(rec.protocol);
      const boot = rec.walletPublicKeyHex ? this.ownerRuntimesBySessionId.get(rec.walletPublicKeyHex)?.runtime : undefined;
      const activeIdentity = boot?.networkIdentity ?? this.requireCurrentOwnerKey(rec.networkIdentity.publicKeyHex);
      if (!activeIdentity || !sameNetworkIdentity(activeIdentity, rec.networkIdentity)) throw new ProtocolValidationError("invalid_request", "Network identity mismatch");
      const result = await this.dispatch(rec);
      if (this.isTerminalPhase(rec.phase)) return;
      await this.rememberChannelSessionFromResult(rec, result);
      if (
      rec.cancelRequested &&
      isFileMethod(rec.method) &&
      rec.phase !== "rejected" &&
      rec.phase !== "failed"
    ) {
        rec.phase = "rejected";
        rec.errorCode = "user_rejected";
        rec.errorMessage = "User rejected";
        rec.failureReason = "client_canceled";
        rec.finishedAt = Date.now();
        rec.updatedAt = rec.finishedAt;
        await this.persistFeedCommandFor(rec);
        await this.replyErrorToRec(rec, "user_rejected", "User rejected");
      } else if (result) {
        rec.phase = "approved";
        rec.finishedAt = Date.now();
        rec.updatedAt = rec.finishedAt;
        if (rec.method === "connect.login") {
          await this.replyResultToRec(rec, result);
          await this.persistFeedCommandFor(rec).catch(error =>
            traceDev("connect.session", "commandHistory.failed", () => ({ error }))
          );
        } else {
          await this.persistFeedCommandFor(rec).catch(error =>
            traceDev("connect.session", "commandHistory.failed", () => ({ error }))
          );
          await this.replyResultToRec(rec, result);
        }
        if (rec.method === "connect.logout") this.deps.applicationLoggedOut?.();
      }
      this.emitFeed();
      this.emit();
    } catch (err) {
      // Failed persistence of an approved result must still become a visible error.
      // Only an independently cancelled/timed-out request has already been replied to.
      if (rec.phase === "rejected" || rec.phase === "timed_out") return;
      const protoErr = toProtocolError(err);
      rec.phase = "failed";
      rec.errorCode = protoErr.code;
      rec.errorMessage = protoErr.message;
      rec.failureReason = "storage_error";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      this.writeFeedCommandFor(rec);
      await this.replyErrorToRec(rec, protoErr.code, protoErr.message);
      this.emitFeed();
      this.emit();
    } finally {
      rec.abortController = undefined;
    }
  }

  private readonly providerDispatch = createProviderDispatch<RequestRecord, MethodResult | null>({
    "identity.get": rec => this.executeIdentityGet(rec),
    "intent.sign": rec => this.executeIntentSign(rec),
    "cipher.encrypt": rec => this.executeCipherEncrypt(rec),
    "cipher.decrypt": rec => this.executeCipherDecrypt(rec),
    "payment.pay": rec => this.executePaymentPay(rec),
    "payment.status": rec => this.executePaymentStatus(rec),
    "chain.get_height": rec => this.executeChainHeight(rec),
    "chain.list_script_history": rec => this.withChain(rec, (woc, options) => woc.listScriptHistory(rec.params as MethodParams<"chain.list_script_history">, options)),
    "chain.get_transaction": rec => this.executeChainTransaction(rec),
    "chain.get_transactions": rec => this.withChain(rec, (woc, options) => woc.getChainTransactions(rec.params as MethodParams<"chain.get_transactions">, options)),
    "chain.list_script_unspent": rec => this.withChain(rec, (woc, options) => woc.listScriptUnspent((rec.params as MethodParams<"chain.list_script_unspent">).script, options)),
    "chain.broadcast": rec => this.executeChainBroadcast(rec),
    "application.key": rec => this.executeApplicationKey(rec),
    "application.sign_message": rec => this.executeApplicationMessage(rec),
    "application.sign_payment": rec => this.executeApplicationPayment(rec),
    "feepool.prepare": async rec => { await this.executeFeepoolPrepareAndFinalize(rec); return null; },
    "feepool.commit": async rec => { await this.executeFeepoolCommitAndFinalize(rec); return null; },
    "apps.launch": rec => this.executeAppsLaunch(rec),
    "connect.login": rec => this.isLaunchLoginRecord(rec) ? this.executeConnectLaunch(rec) : this.executeConnectLogin(rec),
    "connect.logout": rec => this.executeConnectLogout(rec),
    "channel.publish": rec => this.executeChannelPublish(rec),
    "channel.subscription_set": rec => this.executeChannelSubscriptionSet(rec),
    "bitfs.seller.status": async rec => (await this.requireBitfs(rec)).sellerStatus(),
    "msfile.import": rec => this.executeMsfileImport(rec),
    "msfile.content.read": async rec => {
      const { seedHashHex } = rec.params as MethodParams<"msfile.content.read">;
      const files = await this.requireConnectFiles(rec);
      const content = await files.readLocal(seedHashHex, rec.protocol.signal);
      if (!content) throw protocolError("msfile_content_not_found", "File is absent from wallet storage");
      return content;
    },
    "bitfs.purchase": rec => this.executeMsfileReadOperation(rec, false),
    "bitfs.purchase.status": rec => this.executeMsfileReadStatus(rec),
    "bitfs.purchase.open": rec => this.executeMsfileReadOperation(rec, true),
    "bitfs.purchase.price": rec => this.executeMsfileDownloadPrice(rec),
    "bitfs.purchase.range": rec => this.executeMsfileContentRange(rec),
    "bitfs.streamseed.follow": rec => this.executeStreamFollow(rec),
    "bitfs.streamseed.read": rec => this.executeStreamRead(rec),
    "msfile.stat": rec => this.executeMsfileStat(rec),
    "msfile.seed.read": rec => this.executeMsfileSeedRead(rec),
    "msfile.block.read": rec => this.executeMsfileBlockRead(rec),
  });

  private async dispatch(rec: RequestRecord): Promise<MethodResult | null> {
    try {
      return await this.providerDispatch.get(rec.method)!(rec);
    } catch (err) {
      // 业务错误：本地 record 写 failed + 对外回真实 errCode（p2pkh /
      // feepool 已经内部 catch 处理过）；这里只是兜底。
      let errCode: ProtocolErrorCode;
      let errMessage: string;
      let localReason: ProtocolFailureReason | undefined;
      if (rec.cancelRequested) {
        errCode = "user_rejected";
        errMessage = "User rejected";
        localReason = "client_canceled";
        rec.phase = "rejected";
      } else if (err && typeof err === "object" && "localReason" in err) {
        localReason = (err as { localReason?: unknown }).localReason as
          | ProtocolFailureReason
          | undefined;
        errCode = "user_rejected";
        errMessage = "User rejected";
      } else {
        const protoErr = toProtocolError(err);
        errCode = protoErr.code;
        errMessage = protoErr.message;
      }
      if (!rec.cancelRequested) rec.phase = "failed";
      rec.errorCode = errCode;
      rec.errorMessage = errMessage;
      rec.failureReason = localReason;
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, errCode, errMessage);
      return null;
    }
    return null;
  }

  /* ============== MSFile 执行 ============== */

  private async requireMsfileContext(
    rec: RequestRecord,
    walletPublicKeyHex: string
  ): Promise<{ service: MsFileFileService; context: MsFileConnectAppContext }> {
    const service = this.currentMsfileService();
    if (!service) throw protocolError("msfile_unavailable", "MSFile service is unavailable");
    const session = await this.requireConnectSession(rec, walletPublicKeyHex);
    if (!session.origin || !session.authorizationId || !session.appPublicKeyHex) {
      throw protocolError("msfile_identity_required", "MSFile requires a verified app identity proof snapshot");
    }
    return {
      service,
      context: {
        ...session.networkIdentity,
        walletPublicKeyHex: session.ownerPublicKeyHex,
        transportOrigin: rec.origin,
        authorizationId: session.authorizationId,
        appPublicKeyHex: session.appPublicKeyHex,
        ownerPublicKeyHex: session.ownerPublicKeyHex,
        origin: session.origin
      }
    };
  }

  private async requireConnectFiles(rec: RequestRecord): Promise<MsFileConnectFiles> {
    await this.requireMsfileContext(rec, rec.walletPublicKeyHex);
    // 共享系统仓：不按应用选仓；导入来源在调用时以已验证应用公钥记录。
    const files = this.deps.getMsfileFiles?.();
    if (!files) throw protocolError("msfile_unavailable", "MSFile content service is unavailable");
    this.receiver.assertCurrent(rec.protocol);
    return files;
  }

  private async requireBitfs(rec: RequestRecord): Promise<BitfsConnectService & ReturnType<BitfsConnectService["forApp"]>> {
    const { context } = await this.requireMsfileContext(rec, rec.walletPublicKeyHex);
    const trade = this.deps.getBitfsService?.();
    if (!trade) throw protocolError("msfile_unavailable", "BitFS is unavailable");
    this.receiver.assertCurrent(rec.protocol);
    return { ...trade, ...trade.forApp(context.appPublicKeyHex) };
  }

  private async requireConnectContent(rec: RequestRecord): Promise<NonNullable<MsFileService["connectContent"]>> {
    const files = await this.requireConnectFiles(rec);
    const trade = await this.requireBitfs(rec);
    return {
      ...files,
      ...trade,
      async readRange(hash, taskId, offset, length, signal) {
        const local = await files.readRange(hash, undefined, offset, length, signal);
        return local.fileSizeBytes !== undefined || !taskId ? local : trade.readRange(hash, taskId, offset, length, signal);
      },
    };
  }

  private async executeMsfileImport(rec: RequestRecord): Promise<{ seedHashHex: string }> {
    const input = rec.params as MethodParams<"msfile.import">;
    const { context } = await this.requireMsfileContext(rec, rec.walletPublicKeyHex);
    await this.requireConnectFiles(rec);
    // 文件名按原文纯文本校验与展示：不裁剪、不折叠空白、不做路径转换。
    let fileName: string;
    try {
      fileName = assertMsFileFileName(input.fileName);
    } catch (cause) {
      if (cause instanceof MsFileVolumeError) throw protocolError("invalid_request", cause.message);
      throw cause;
    }
    rec.approvalSummary = `导入文件 ${fileName}（${input.content.bytes.byteLength} 字节）。`;
    await this.askForExecutionApproval(rec);
    const content = await this.requireConnectFiles(rec);
    try {
      return await content.importFile({ fileName, content: input.content }, rec.protocol.signal, context.appPublicKeyHex);
    } catch (cause) {
      // 重复导入保留可识别错误码；其他仓错误不一律当作重复。
      const code = cause && typeof cause === "object" && "code" in cause ? (cause as { code?: unknown }).code : undefined;
      if (code === "already-exists") {
        throw protocolError("msfile_already_exists", "文件已存在：相同内容的 Seed Hash 已在系统仓中，本次导入未生效。");
      }
      throw cause;
    }
  }

  private async executeMsfileReadOperation(rec: RequestRecord, open: boolean): Promise<ConnectPublic.MsFileContentResult | ConnectPublic.MsFileReadStatus> {
    if (!rec.msfileRead) {
      if (open) throw protocolError("internal_error", "File operation was not recorded");
      const local = await this.readMsfileContent(rec, false);
      return local!;
    }
    const { key, initial, existing: previous } = rec.msfileRead;
    const { seedHashHex } = initial;
    const repo = this.deps.storageRepository;
    if (!repo?.getConnectRead || !repo.putConnectRead) throw protocolError("internal_error", "File operation storage is unavailable");
    if (previous) {
      const stored = await this.getMsfileRead(key);
      if (open) return toPublicMsFileReadStatus(await this.projectMsfileReadStatus(rec, key, stored));
      const error = msfileReadError(stored);
      if (error && !(stored.phase === "interrupted" && stored.taskId)) throw error;
      const content = await this.requireConnectContent(rec);
      const local = await content.readLocal(seedHashHex, rec.protocol.signal);
      if (local) return local;
      if (error) throw error;
      throw protocolError("msfile_unavailable", "请按原读取编号查询或在钱包中继续下载。");
    }
    let status = initial;
    let follow = false;
    const update = async (patch: Partial<ConnectMsFileReadRecord>) => {
      const next = { ...status, ...patch };
      await repo.putConnectRead!(key, next);
      status = next;
    };
    try {
      const result = await this.readMsfileContent(rec, open, update);
      follow = open && status.phase === "downloading";
      return open ? toPublicMsFileReadStatus(status) : result!;
    } catch (error) {
      const failure = toProtocolError(error);
      // A disconnected observer cannot decide the outcome of a dispatched purchase.
      follow = rec.protocol.signal.aborted && rec.failureReason !== "user_canceled" &&
        (status.phase === "downloading" || (status.phase === "discovering" && rec.msfileContinuationApproved === true));
      if (!follow) {
        const cancelled = rec.failureReason === "user_canceled" || failure.code === "msfile_read_cancelled" ||
          (failure.code === "user_rejected" && !rec.protocol.signal.aborted);
        await update({
          phase: cancelled ? "cancelled" :
            rec.protocol.signal.aborted || failure.code === "msfile_read_interrupted" ? "interrupted" : "failed",
          error: failure,
        });
      }
      throw error;
    } finally {
      activeMsfileReads.delete(key);
      if (follow) {
        activeMsfileReads.add(key);
        void this.trackMsfileDownload(status, update, rec.verifiedAppPublicKeyHex!).catch(error => {
          if (!this.deps.runtimeSignal?.aborted) traceDev("keymaster.connect.content", "tracking.failed", () => ({ error }));
        }).finally(() => activeMsfileReads.delete(key));
      }
    }
  }

  private async claimMsfileRead(rec: RequestRecord, seedHashHex: string, clientRequestId: string): Promise<NonNullable<RequestRecord["msfileRead"]>> {
    const key = await this.msfileReadKey(rec, clientRequestId);
    const repo = this.deps.storageRepository;
    if (!repo?.claimConnectRead) throw protocolError("internal_error", "File operation storage is unavailable");
    const initial: ConnectMsFileReadRecord = {
      clientRequestId, seedHashHex, phase: "accepted",
      appPublicKeyHex: rec.verifiedAppPublicKeyHex?.toLowerCase(), origin: rec.origin,
      network: rec.networkIdentity.bsvNetwork,
    };
    const existing = await repo.claimConnectRead(key, initial);
    if (existing && existing.seedHashHex !== seedHashHex) {
      throw protocolError("id_conflict", "读取编号已用于另一文件。");
    }
    if (!existing && !rec.protocol.signal.aborted) {
      activeMsfileReads.add(key);
      rec.protocol.signal.addEventListener("abort", () => activeMsfileReads.delete(key), { once: true });
    }
    return { key, initial, existing };
  }

  private async msfileReadKey(rec: RequestRecord, clientRequestId: string): Promise<string> {
    const session = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    this.receiver.assertCurrent(rec.protocol);
    rec.protocol.signal.throwIfAborted();
    const scope = ["keymaster.connect-msfile-read.v1", rec.origin, session.networkIdentity.bsvNetwork,
      session.ownerPublicKeyHex.toLowerCase(), permissionKeyFor(rec.origin, session.appPublicKeyHex), clientRequestId];
    return bytesToHex(sha256Bytes(new TextEncoder().encode(JSON.stringify(scope))));
  }

  private async executeMsfileReadStatus(rec: RequestRecord): Promise<ConnectPublic.MsFileReadStatus> {
    const { clientRequestId } = rec.params as MethodParams<"bitfs.purchase.status">;
    const key = await this.msfileReadKey(rec, clientRequestId);
    return toPublicMsFileReadStatus(await this.projectMsfileReadStatus(rec, key, await this.getMsfileRead(key)));
  }

  private releaseStreamFollows(): void {
    const ids = new Set([...this.streamFollows.values()].map(follow => follow.streamId));
    this.streamFollows.clear();
    const stream = this.deps.getBitfsService?.()?.stream;
    for (const id of ids) {
      void Promise.resolve().then(() => stream?.follow(id, false)).catch(error => {
        traceDev("connect.lifecycle", "streamseed.stop.failed", () => ({ error }));
      });
    }
  }

  private async requireConnectStream(rec: RequestRecord) {
    return (await this.requireBitfs(rec)).stream;
  }

  private async executeStreamFollow(rec: RequestRecord): Promise<ConnectPublic.MethodResult<"bitfs.streamseed.follow">> {
    const { clientRequestId, streamId, enabled, mode } = rec.params as MethodParams<"bitfs.streamseed.follow">;
    const key = await this.msfileReadKey(rec, clientRequestId);
    const prior = this.streamFollows.get(key);
    if (prior && (prior.streamId !== streamId || prior.mode !== mode)) {
      throw protocolError("id_conflict", "StreamSeed request is already bound to a different stream or mode");
    }
    const stream = await this.requireConnectStream(rec);
    if (!enabled) {
      if (prior) {
        this.streamFollows.delete(key);
        if (![...this.streamFollows.values()].some(follow => follow.streamId === streamId)) await stream.follow(streamId, false);
      }
      return { followed: false, firstNodeId: "0" };
    }
    if (prior) return { followed: true, firstNodeId: "0" };
    const policy = await this.deps.getBitfsService?.()?.getBuyerSettings();
    if (!policy) throw protocolError("msfile_unavailable", "StreamSeed spending policy is unavailable");
    rec.approvalSummary = `获取直播媒体 ${streamId}，每完整块最高 ${policy.maxFullBlockPriceSatoshis} 聪。`;
    await this.askForExecutionApproval(rec);
    const allowed = await this.requireConnectStream(rec);
    const result = await allowed.follow(streamId, true);
    if (result.followed) this.streamFollows.set(key, { streamId, mode });
    return { followed: result.followed, firstNodeId: "0" };
  }

  private async executeStreamRead(rec: RequestRecord): Promise<ConnectPublic.MethodResult<"bitfs.streamseed.read">> {
    const { clientRequestId, nodeId, blockOffset, length } = rec.params as MethodParams<"bitfs.streamseed.read">;
    const key = await this.msfileReadKey(rec, clientRequestId);
    const follow = this.streamFollows.get(key);
    if (!follow) return { status: "stopped" };
    const stream = await this.requireConnectStream(rec);
    const result = await stream.read(follow.streamId, nodeId, blockOffset, length, rec.protocol.signal);
    return result.status === "available" ? { ...result, content: toBinaryField(result.content) } : result;
  }

  private msfileWalletBlockPriceMax(rec: RequestRecord): string {
    return rec.networkIdentity.bsvNetwork === "test" ? "100" : "1000";
  }

  private async executeMsfileDownloadPrice(rec: RequestRecord): Promise<ConnectPublic.MsFileDownloadPriceResult> {
    const { clientRequestId, maxFullBlockPriceSatoshis } = rec.params as MethodParams<"bitfs.purchase.price">;
    const content = await this.requireConnectContent(rec);
    const walletMaxFullBlockPriceSatoshis = this.msfileWalletBlockPriceMax(rec);
    if (clientRequestId !== undefined && maxFullBlockPriceSatoshis !== undefined) {
      if (BigInt(maxFullBlockPriceSatoshis) > BigInt(walletMaxFullBlockPriceSatoshis)) {
        throw protocolError("msfile_price_limit_exceeded", "完整块单价超出钱包允许的上限。");
      }
      const stored = await this.getMsfileRead(await this.msfileReadKey(rec, clientRequestId));
      if (!stored.priceAdjustable || !stored.taskId || stored.phase !== "downloading") {
        throw protocolError("invalid_request", "该读取记录没有正在运行且可调价的下载任务。");
      }
      await content.setDownloadPrice(stored.seedHashHex, stored.taskId, maxFullBlockPriceSatoshis, rec.protocol.signal);
    }
    return { walletMaxFullBlockPriceSatoshis };
  }

  private async getMsfileRead(key: string): Promise<ConnectMsFileReadRecord> {
    const repo = this.deps.storageRepository;
    if (!repo?.getConnectRead) throw protocolError("internal_error", "File operation storage is unavailable");
    const status = await repo.getConnectRead(key);
    if (!status) throw protocolError("msfile_read_not_found", "找不到此读取操作。");
    return status;
  }

  private async projectMsfileReadStatus(rec: RequestRecord, key: string, status: ConnectMsFileReadRecord,
    signal = rec.protocol.signal): Promise<ConnectMsFileReadRecord> {
    if (status.phase !== "downloading" && status.phase !== "discovering" &&
        !(status.taskId && (status.phase === "available" || status.phase === "failed" || status.phase === "cancelled" || status.phase === "interrupted"))) {
      if ((status.phase === "accepted" || status.phase === "awaiting-approval") && !activeMsfileReads.has(key)) {
        return { ...status, phase: "interrupted" };
      }
      return status;
    }
    const content = await this.requireConnectContent(rec);
    return this.observeMsfileDownload(status, content, signal, activeMsfileReads.has(key));
  }

  private async observeMsfileDownload(
    status: ConnectMsFileReadRecord,
    content: Pick<MsFileConnectFiles, "hasLocal"> & Pick<ReturnType<BitfsConnectService["forApp"]>, "snapshot">,
    signal: AbortSignal,
    active = false,
  ): Promise<ConnectMsFileReadRecord> {
    const terminalFailure = status.phase === "failed" || status.phase === "cancelled";
    const available = status.phase === "available" || (!terminalFailure && await content.hasLocal(status.seedHashHex, signal));
    const snapshot = await content.snapshot(status.seedHashHex, signal, status.taskId);
    const taskId = snapshot.taskId ?? snapshot.existingPurchaseSessionId ?? snapshot.completedPurchase?.taskId ?? undefined;
    const matches = !status.taskId || taskId === status.taskId;
    if (terminalFailure) return { ...status, funds: matches ? snapshot.funds ?? status.funds : status.funds };
    if (available) return { ...status, phase: "available", taskId: status.taskId ?? taskId, funds: matches ? snapshot.funds ?? status.funds : status.funds };
    if (!matches) return { ...status, phase: "interrupted" };
    const failed = (snapshot.failure && snapshot.failure !== "purchase-interrupted") || snapshot.taskEndReason === "failed";
    const phase = snapshot.taskEndReason === "cancelled" ? "cancelled" : failed ? "failed" :
      snapshot.failure === "purchase-interrupted" || snapshot.interrupted || (!snapshot.downloadReadOnly && !snapshot.requestMessageId && !active)
        ? "interrupted" : status.phase === "discovering" && !taskId ? "discovering" : "downloading";
    const error = snapshot.failure ? { code: "msfile_unavailable" as const, message: ({
      "insufficient-funds": "钱包可用余额不足，无法购买此文件。",
      "funding-unknown": "开池交易结果待核对，请查看钱包购买历史。",
      "purchase-interrupted": "BitFS 下载已中断，请查看钱包购买历史。",
    })[snapshot.failure] } : undefined;
    return { ...status, phase, taskId, funds: snapshot.funds,
      currentMaxFullBlockPriceSatoshis: snapshot.currentMaxFullBlockPriceSatoshis ?? status.currentMaxFullBlockPriceSatoshis,
      verifiedBlockCount: snapshot.purchase?.verifiedBlockCount ?? undefined,
      totalBlockCount: snapshot.purchase?.totalBlockCount ?? undefined, error };
  }

  private async trackMsfileDownload(
    status: ConnectMsFileReadRecord,
    update: (status: ConnectMsFileReadRecord) => Promise<void>,
    appPublicKeyHex: string,
  ): Promise<void> {
    const signal = this.deps.runtimeSignal;
    const files = this.deps.getMsfileFiles?.();
    const trade = this.deps.getBitfsService?.();
    if (!signal || !files || !trade) return;
    const content = { hasLocal: files.hasLocal, snapshot: trade.forApp(appPublicKeyHex).snapshot };
    while (!signal.aborted) {
      const next = await this.observeMsfileDownload(status, content, signal);
      signal.throwIfAborted();
      if (next.phase === "interrupted") return;
      if (next.phase !== status.phase || next.taskId !== status.taskId || next.funds !== status.funds) {
        await update(next);
        status = next;
      }
      if (["failed", "available", "cancelled"].includes(status.phase) && status.funds !== "pending") return;
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, 1_000);
        signal.addEventListener("abort", wake, { once: true });
        if (signal.aborted) wake();
      });
    }
  }

  private async executeMsfileContentRange(rec: RequestRecord): Promise<ConnectPublic.MsFileContentRangeResult> {
    const { clientRequestId, offset, length } = rec.params as MethodParams<"bitfs.purchase.range">;
    const key = await this.msfileReadKey(rec, clientRequestId);
    const timeout = AbortSignal.timeout(length === 0 ? 25_000 : 55_000);
    const signal = AbortSignal.any([rec.protocol.signal, timeout]);
    try {
      while (true) {
        signal.throwIfAborted();
        const stored = await this.getMsfileRead(key);
        const resuming = stored.phase === "interrupted" && Boolean(stored.taskId);
        const status = resuming ? await this.projectMsfileReadStatus(rec, key, stored, signal) : stored;
        const failure = msfileReadError(status);
        if (failure) throw failure;
        if (status.phase === "available" || status.phase === "downloading") {
          const content = await this.requireConnectContent(rec);
          const taskId = status.taskId ?? (status.phase === "downloading"
            ? (await content.snapshot(status.seedHashHex, signal)).existingPurchaseSessionId ?? undefined
            : undefined);
          const range = await content.readRange(status.seedHashHex, taskId, offset, length, signal);
          signal.throwIfAborted();
          if (range.fileSizeBytes !== undefined && (range.content || length === 0 || offset >= range.fileSizeBytes)) return range;
          if (status.phase === "available") throw protocolError("msfile_content_not_found", "钱包中的文件已经不可用。");
        }
        if (!resuming) {
          const observed = await this.projectMsfileReadStatus(rec, key, stored, signal);
          const error = msfileReadError(observed);
          if (error) throw error;
        }
        await new Promise<void>(resolve => {
          const wake = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", wake);
            resolve();
          };
          const timer = setTimeout(wake, 350);
          signal.addEventListener("abort", wake, { once: true });
          if (signal.aborted) wake();
        });
      }
    } catch (error) {
      rec.protocol.signal.throwIfAborted();
      if (timeout.aborted) {
        throw protocolError("msfile_range_timeout", "这段内容尚未下载完成，可以用原读取编号重试。");
      }
      throw error;
    }
  }

  private async readMsfileContent(
    rec: RequestRecord,
    open: boolean,
    update?: (patch: Partial<ConnectMsFileReadRecord>) => Promise<void>,
  ): Promise<ConnectPublic.MsFileContentResult | undefined> {
    const { seedHashHex, maxFullBlockPriceSatoshis } = rec.params as MethodParams<"bitfs.purchase">;
    const walletPriceMax = this.msfileWalletBlockPriceMax(rec);
    if (maxFullBlockPriceSatoshis !== undefined && BigInt(maxFullBlockPriceSatoshis) > BigInt(walletPriceMax)) {
      throw protocolError("msfile_price_limit_exceeded", "完整块单价超出钱包允许的上限。");
    }
    const content = await this.requireConnectContent(rec);
    const signal = rec.protocol.signal;
    const diagnostic = (event: string, details: Record<string, unknown> = {}) => {
      traceDev("keymaster.connect.content", event, () => ({ requestId: rec.transportRequestId, seedHashHex, ...details }));
    };
    const verifyCurrent = () => {
      signal?.throwIfAborted();
      this.assertWalletRunCurrent(rec);
      this.receiver.assertCurrent(rec.protocol);
    };
    const approvedSignal = () => {
      if (!rec.msfileContinuationApproved || !this.deps.runtimeSignal) {
        verifyCurrent();
        return signal;
      }
      if (rec.failureReason === "user_canceled") throw protocolError("user_rejected", "Operation was cancelled");
      this.assertWalletRunCurrent(rec);
      this.deps.runtimeSignal.throwIfAborted();
      return this.deps.runtimeSignal;
    };
    const keepPurchaseAfterApproval = rec.msfileRead && this.deps.runtimeSignal
      ? () => { rec.msfileContinuationApproved = true; }
      : undefined;
    if (open && await content.hasLocal(seedHashHex, signal)) {
      verifyCurrent();
      await update?.({ phase: "available" });
      return;
    }
    let result = open ? undefined : await content.readLocal(seedHashHex, signal);
    verifyCurrent();
    diagnostic("read.start", { local: Boolean(result) });
    if (result) {
      await update?.({ phase: "available" });
      return result;
    }
    await update?.({ phase: "discovering" });
    let request = await content.discover(seedHashHex, approvedSignal());
    // On testnet an online seller quoted within a few seconds in the Publish E2E.
    // Give discovery headroom without applying this limit to approvals or downloads.
    const quoteDeadline = Date.now() + 30_000;
    let purchaseRequested = false;
    let followedOtherWindow = false;
    let lastProgress: string | undefined;
    while (true) {
      verifyCurrent();
      const purchase = request.purchase;
      followedOtherWindow ||= request.downloadReadOnly === true;
      if (request.downloadReadOnly && !purchaseRequested) {
        await update?.({ phase: "downloading", taskId: request.existingPurchaseSessionId ?? undefined });
        purchaseRequested = true;
      }
      const otherWindowStopped = followedOtherWindow && !request.downloadReadOnly && !request.requestMessageId;
      const phase = purchase?.phase;
      const stopped = phase !== undefined && ["failed", "cancelled", "connection-closed", "refunded"].includes(phase);
      const allBlocksVerified = purchase?.totalBlockCount != null && purchase.totalBlockCount > 0 &&
        purchase.verifiedBlockCount === purchase.totalBlockCount;
      const progress = `${phase}:${request.quotes.length}:${purchase?.verifiedBlockCount}:${Boolean(request.completedPurchase)}`;
      if (progress !== lastProgress) {
        lastProgress = progress;
        diagnostic("read.progress", { phase, quotes: request.quotes.length, verifiedBlockCount: purchase?.verifiedBlockCount,
          totalBlockCount: purchase?.totalBlockCount, completedPurchase: Boolean(request.completedPurchase) });
      }
      // Read the verified durable file independently of pool settlement. Reading it
      // neither changes the purchase journal nor releases the scheduler's slot.
      if (request.completedPurchase || phase === "closing-pool" || phase === "close-unknown" || allBlocksVerified || stopped || otherWindowStopped) {
        if (open && await content.hasLocal(seedHashHex, signal)) {
          verifyCurrent();
          await update?.({ phase: "available" });
          return;
        }
        if (!open) result = await content.readLocal(seedHashHex, signal);
        verifyCurrent();
        if (result) {
          diagnostic("read.return", { phase, completedPurchase: Boolean(request.completedPurchase), bytes: result.content.bytes.byteLength });
          await update?.({ phase: "available" });
          return result;
        }
      }
      if (request.failure === "insufficient-funds") {
        throw protocolError("internal_error", "钱包可用余额不足，无法购买此文件。");
      }
      if (phase === "funding-unknown" || request.failure === "funding-unknown") {
        throw protocolError("internal_error", "开池交易结果待核对，请在钱包购买历史中查看资金状态。");
      }
      if (stopped || request.failure === "purchase-interrupted" || request.interrupted || otherWindowStopped) {
        diagnostic("read.stopped", { phase, message: purchase?.message });
        if (request.taskEndReason === "cancelled" || phase === "cancelled") throw msfileReadCancelled;
        if (request.taskEndReason === "failed" || phase === "failed" || phase === "refunded") {
          throw protocolError("internal_error", "读取失败，请查看钱包购买历史。");
        }
        throw msfileReadInterrupted;
      }
      if (open && (request.downloadReadOnly || request.purchase || purchaseRequested)) {
        const taskId = request.existingPurchaseSessionId ?? request.completedPurchase?.taskId;
        await update?.({ phase: "downloading", ...(taskId ? { taskId } : {}) });
        return;
      }
      const quote = request.quotes.find(offer => maxFullBlockPriceSatoshis === undefined ||
        BigInt(offer.fullBlockPriceSatoshis) <= BigInt(maxFullBlockPriceSatoshis));
      if (!request.purchase && !purchaseRequested && quote) {
        const describe = `卖方 ${quote.sellerPublicKeyHex}，${quote.fileSizeBytes} 字节，种子 ${quote.seedPriceSatoshis} 聪，完整块 ${quote.fullBlockPriceSatoshis} 聪，末块 ${quote.tailPriceSatoshis} 聪。钱包将按买方设置处理费用池与费用。`;
        rec.approvalSummary = maxFullBlockPriceSatoshis === undefined ? describe :
          `${describe} 初始完整块上限 ${maxFullBlockPriceSatoshis} 聪，允许此应用在 1 至 ${walletPriceMax} 聪内调整。`;
        await update?.({ phase: "awaiting-approval" });
        await this.askForExecutionApproval(rec, keepPurchaseAfterApproval);
        await update?.({ phase: "downloading", taskId: request.taskId ?? request.existingPurchaseSessionId ?? quote.sessionId });
        request = await content.purchase(seedHashHex, quote, approvedSignal(), maxFullBlockPriceSatoshis);
        purchaseRequested = true;
        if (request.existingPurchaseSessionId) await update?.({ taskId: request.existingPurchaseSessionId,
          ...(maxFullBlockPriceSatoshis === undefined ? {} : {
            priceAdjustable: true, currentMaxFullBlockPriceSatoshis: maxFullBlockPriceSatoshis,
          }) });
        diagnostic("purchase.started", { sessionId: quote.sessionId, phase: request.purchase?.phase });
        continue;
      }
      const discoveryExpired = request.expiresAtMs === null || Date.now() >= request.expiresAtMs;
      if ((!request.downloadReadOnly && !request.purchase &&
          (discoveryExpired || (!purchaseRequested && !quote && Date.now() >= quoteDeadline))) ||
          (!request.requestMessageId && !request.downloadReadOnly)) {
        diagnostic("read.unavailable", { phase, purchaseRequested, discoveryExpired });
        throw protocolError("internal_error", request.quotes.length && maxFullBlockPriceSatoshis !== undefined
          ? "没有符合完整块价格上限的卖家报价。"
          : "未收到 BitFS 卖家报价。请确认卖家的钱包在线，再重试读取。");
      }
      const poll = async () => {
        await new Promise<void>(resolve => setTimeout(resolve, 750));
        verifyCurrent();
        return content.snapshot(seedHashHex, signal);
      };
      request = await (rec.executionLease ? rec.executionLease.waitForUser(poll) : poll());
    }
  }

  private async executeMsfileStat(rec: RequestRecord): Promise<MsFileStatResult> {
    const params = rec.params as import("@keymaster/contracts").MsFileStatParams;
    const { service, context } = await this.requireMsfileContext(rec, params.walletPublicKeyHex);
    return service.connect.stat(context, { seedHashHex: params.seedHashHex, signal: rec.abortController?.signal });
  }

  private async executeMsfileSeedRead(rec: RequestRecord): Promise<MsFileReadResult> {
    const params = rec.params as import("@keymaster/contracts").MsFileSeedReadParams;
    const { service, context } = await this.requireMsfileContext(rec, params.walletPublicKeyHex);
    return service.connect.readSeed(context, {
      sourceId: params.sourceId,
      seedHashHex: params.seedHashHex,
      signal: rec.abortController?.signal
    });
  }

  private async executeMsfileBlockRead(rec: RequestRecord): Promise<MsFileReadResult> {
    const params = rec.params as import("@keymaster/contracts").MsFileBlockReadParams;
    const { service, context } = await this.requireMsfileContext(rec, params.walletPublicKeyHex);
    return service.connect.readBlock(context, {
      sourceId: params.sourceId,
      seedHashHex: params.seedHashHex,
      blockHashHex: params.blockHashHex,
      signal: rec.abortController?.signal
    });
  }

  /* ============== 执行身份 / 签名 / 加解密 ============== */

  private async executeIdentityGet(rec: RequestRecord): Promise<IdentityGetResult> {
    const params = rec.params as IdentityGetParams;
    if (params.aud !== rec.origin) {
      throw protocolError("invalid_origin", "aud does not match event origin");
    }
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Verified app identity is required");
    const publicKeyBytes = await this.fetchPublicKeyBytesWithSession(session);
    // 固定身份声明：来源、主体、说明与时间范围全部由钱包可信上下文产生；
    // App 自由文本与时间不进入信封，不披露未许可 claim（包括 key.label）。
    const iat = Math.floor(Date.now() / 1000);
    const envelopeCbor = buildConnectEnvelope({
      purpose: "identity",
      appPublicKeyHex: session.appPublicKeyHex,
      origin: rec.origin,
      walletPublicKeyHex: session.ownerPublicKeyHex,
      network: session.networkIdentity.bsvNetwork,
      requestId: rec.transportRequestId,
      nonceHex: randomNonceHex(),
      iat,
      exp: iat + 300,
      fields: ["Keymaster identity", []],
    });
    const signature = await this.signWithSessionOwner(session, envelopeCbor, "identity");
    rec.authorizationAudit = { basis: "fixed-auto", envelopeDigest: bytesToHex(sha256Bytes(envelopeCbor)) };

    return {
      identityEnvelope: toBinaryField(envelopeCbor, "application/cbor"),
      signature: toBinaryField(signature),
      subject: { publicKey: toBinaryField(publicKeyBytes) },
      resolvedClaims: {}
    };
  }

  private async executeIntentSign(rec: RequestRecord): Promise<IntentSignResult> {
    const params = rec.params as IntentSignParams;
    if (params.aud !== rec.origin) {
      throw protocolError("invalid_origin", "aud does not match event origin");
    }
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Verified app identity is required");
    await this.fetchPublicKeyBytesWithSession(session);
    const contentBytes = new Uint8Array(params.content.bytes);
    const contentSha256 = sha256Bytes(contentBytes);
    // 已知类型仅限域名服务指令：复核严格分类；解释优先复用审批前冻结文本。
    const domainIntent = params.contentType === DOMAIN_INTENT_CONTENT_TYPE ? parseDomainIntent(contentBytes) : null;
    const classification = domainIntent ? classifyDomainIntent(domainIntent, session.networkIdentity.bsvNetwork, await this.trustedServiceOriginsFor(rec)) : null;
    if (classification?.kind === "invalid") throw protocolError("invalid_request", classification.reason);
    const known = classification?.kind === "known" ? classification : null;
    const explanationText = known ? known.explanation : "Keymaster intent signature";
    if (classification?.kind === "unknown" && classification.business) {
      // 服务归属无法确认（或执行前发生降级）：重新生成警告文案；
      // 已人工批准过且文案已变化时必须重新审批，不沿用原来的可信说明。
      const warning = this.formatUntrustedIntentSummary(rec, classification.business);
      if (rec.approvalSummary !== warning) {
        const wasManual = !!rec.manualApprovedAt;
        rec.approvalSummary = warning;
        rec.intentExplanation = "Keymaster intent signature";
        if (wasManual && !rec.intentReapproved) {
          rec.intentReapproved = true;
          await this.askForExecutionApproval(rec);
        }
      }
    } else if (!rec.approvalSummary) {
      rec.approvalSummary = known
        ? `${known.action}：${known.explanation}`
        : `未知签名，钱包无法判断签署后的业务责任。内容类型 ${params.contentType}，${contentBytes.byteLength} 字节，摘要 ${bytesToHex(contentSha256)}。`;
    }
    // 执行前复核最新永久签名策略：已开启且已知才自动，其余转人工。
    let basis: ConnectAuthorizationAudit["basis"] = "manual";
    let settingsRevision: number | undefined;
    if (rec.autoApproved && known) {
      let permanent = false;
      try {
        const effective = await this.loadEffectiveAuthorizationSettings(this.authorizationPartsForSession(session));
        permanent = effective.settings.permanentIntentSignEnabled;
        settingsRevision = effective.settings.revision;
      } catch {
        permanent = false;
      }
      if (permanent) {
        basis = "permanent-intent";
      } else {
        await this.askForExecutionApproval(rec);
      }
    } else if (!rec.manualApprovedAt) {
      await this.askForExecutionApproval(rec);
    }
    const iat = Math.floor(Date.now() / 1000);
    const envelopeCbor = buildConnectEnvelope({
      purpose: "intent",
      appPublicKeyHex: session.appPublicKeyHex,
      origin: rec.origin,
      walletPublicKeyHex: session.ownerPublicKeyHex,
      network: session.networkIdentity.bsvNetwork,
      requestId: rec.transportRequestId,
      nonceHex: randomNonceHex(),
      iat,
      exp: iat + 300,
      fields: [params.contentType, contentSha256, explanationText],
    });
    const signature = await this.signWithSessionOwner(session, envelopeCbor, "intent", contentBytes);
    rec.authorizationAudit = {
      basis,
      ...(settingsRevision !== undefined ? { settingsRevision } : {}),
      envelopeDigest: bytesToHex(sha256Bytes(envelopeCbor)),
      known: known !== null,
    };
    return {
      signedEnvelope: toBinaryField(envelopeCbor, "application/cbor"),
      signature: toBinaryField(signature)
    };
  }

  private async executeCipherEncrypt(rec: RequestRecord): Promise<CipherEncryptResult> {
    const params = rec.params as CipherEncryptParams;
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    const siteKey = await this.deriveSiteKeyWithSession(session, rec.origin);
    const inner = cborEncode([
      PROTOCOL_VERSION,
      params.contentType,
      new Uint8Array(params.content.bytes)
    ]);
    const { nonce, cipherbytes } = aesGcmEncrypt(siteKey, inner);
    rec.authorizationAudit = { basis: "fixed-auto" };
    await this.touchConnectSession(session);
    return {
      nonce: toBinaryField(nonce),
      cipherbytes: toBinaryField(cipherbytes)
    };
  }

  private async executeCipherDecrypt(rec: RequestRecord): Promise<CipherDecryptResult> {
    const params = rec.params as CipherDecryptParams;
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    let siteKey: Uint8Array;
    try {
      siteKey = await this.deriveSiteKeyWithSession(session, rec.origin);
    } catch {
      throw protocolError("decrypt_failed", "Decrypt failed");
    }
    let plain: Uint8Array;
    try {
      plain = aesGcmDecrypt(
        siteKey,
        new Uint8Array(params.nonce.bytes),
        new Uint8Array(params.cipherbytes.bytes)
      );
    } catch {
      throw protocolError("decrypt_failed", "Decrypt failed");
    }
    let decoded: CborValue;
    try {
      decoded = cborDecode(plain);
    } catch {
      throw protocolError("decrypt_failed", "Decrypt failed");
    }
    if (!Array.isArray(decoded) || decoded.length !== 3) {
      throw protocolError("decrypt_failed", "Decrypt failed");
    }
    const [v, contentType, contentBytes] = decoded;
    if (
      v !== PROTOCOL_VERSION ||
      typeof contentType !== "string" ||
      !(contentBytes instanceof Uint8Array)
    ) {
      throw protocolError("decrypt_failed", "Decrypt failed");
    }
    rec.authorizationAudit = { basis: "fixed-auto" };
    await this.touchConnectSession(session);
    return {
      contentType,
      content: toBinaryField(contentBytes)
    };
  }

  /* ============== connect.login / connect.logout（施工单 2026-06-28 001） ============== */

  /**
   * 校验所有业务方法 / connect.* 用的 connect session 真值。
   *
   * 校验项（缺一不可）：
   *   - sessionId 对应的 ConnectSessionRecord 必须存在；
   *   - session.origin === rec.origin（不允许跨 origin 复用 session）；
   *   - session.revokedAt === null（已吊销 session 立即拒掉）；
   *   - session.ownerPublicKeyHex 对应的 key 必须仍存在且 identityStatus
   *     === "ready"（已删 / failed / uninitialized 一律拒掉）。
   *
   * 失败语义：
   *   - session 不存在 / 跨 origin / 已 revoked / owner 不 ready 一律对外
   *     回 `user_rejected`；本地 reason 写 `internal_error`（具体原因
   *     不对外暴露，避免 site 通过 result 反推本地状态）。
   *   - 业务文档 不可用时也按 internal_error 拒掉——cipher / connect.* / 业务
   *     方法路径不接受"session 不可查"的中间态。
   *   - 跨 origin 单独走 `invalid_origin`（与 identity.get 同语义），
   *     其它失败统一 `user_rejected`。
   *
   * 关键不变量（施工单 2026-06-28 002 硬切换）：
   *   - accept 阶段已校验过 session 真值；执行阶段再校验一次防"中段时间
   *     窗"内 session 被 logout / key 被删除——"旧请求漂进新 session" /
   *     "session 失效但旧 request 继续跑"都是不允许的。
   */
  private async requireConnectSession(
    rec: RequestRecord,
    sessionId: string
  ): Promise<ConnectSessionRecord> {
    if (!this.deps.storageRepository) {
      throw localFailure("internal_error", "connect session storage unavailable");
    }
    if (!sessionId) {
      throw localFailure("internal_error", "connect session id missing");
    }
    let session: ConnectSessionRecord | null = null;
    try {
      session = await this.fetchSessionForBinding({ ...rec.networkIdentity, publicKeyHex: sessionId }, rec.origin);
    } catch (err) {
      throw protocolError("internal_error", "connect session storage unavailable");
    }
    if (!session) {
      // 重新做一次更精确的区分：可能是被删 / 被 revoke / 跨 origin。
      // 跨 origin 必须给 caller `invalid_origin` 让其能定位问题；
      // 其它统一 `user_rejected`。
      let raw: ConnectSessionRecord | null = null;
      try {
        raw = await this.deps.storageRepository.getConnectSession(rec.networkIdentity, rec.origin,this.currentAuthorizationId);
      } catch {
        throw localFailure("internal_error", "connect session storage unavailable");
      }
      if (raw && raw.origin !== rec.origin) {
        throw protocolError("invalid_origin", "connect session origin mismatch");
      }
      throw localFailure("internal_error", "connect session not found / revoked");
    }
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    // 施工单 2026-06-30 002 硬切换：session 真值上不再带 runtime 来源。
    if (!session.networkIdentity || session.networkIdentity.publicKeyHex.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase() || !sameNetworkIdentity(session.networkIdentity, rec.networkIdentity)) throw localFailure("session_owner_mismatch", "Connect network identity mismatch");
    // 业务路径一律走 `resolveOwnerRuntime(session)`；accept 阶段
    // 不再为 `runtimeBinding === "vault"` 这条已删除的旧路径预校验
    // owner key——执行阶段 `resolveOwnerRuntime` 走 `bootstrap_runtime`
    // → `vault_runtime` 顺序按当前窗口状态决定能不能拿到 runtime。
    return session;
  }

  /**
   * 硬切换 002 收尾：protocol 层显式校验 session owner == 当前
   * active key。硬门禁（`Storage 身份绑定` 要求
   * `active === input.publicKeyHex`）会在底层挡掉，但「Key storage
   * is not ready」是偶发底层错误，**不**适合作为协议失败语义。
   * 提前在协议层以 `user_rejected / session_owner_mismatch` 显式
   * fail-closed，让 caller / UI 拿到明确错误。
   *
   * 边界：
   *   - 任何用到 `session.ownerPublicKeyHex` 调
   *     `p2pkh.transfer` / `feepool.prepare` 走 P2PKH value 的入口
   *     都必须先过这个断言。
   *   - 「不依赖 owner」的命令（不需要 P2PKH value 的命令）**不**
   *     走这个断言。
   */
  private assertSessionOwnerIsActive(session: ConnectSessionRecord): void {
    const active = this.deps.walletState.snapshot().activePublicKeyHex;
    if (!active) {
      throw localFailure(
        "session_owner_mismatch",
        "connect session owner is not bound to current active key: no active key"
      );
    }
    if (active !== session.ownerPublicKeyHex || !this.deps.walletState.snapshot().activeKeyIdentity || !sameNetworkIdentity(this.deps.walletState.snapshot().activeKeyIdentity!, session.networkIdentity)) {
      throw localFailure(
        "session_owner_mismatch",
        `connect session owner is not bound to current active key: session=${session.ownerPublicKeyHex}, active=${active}`
      );
    }
  }

  /**
   *
   * 设计缘由（施工单 2026-06-28 002 硬切换）：`ownerKeyId` **不**允许
   * 落 session 持久化；执行时按 `ownerPublicKeyHex` → walletState.getKey() →
   *
   * 施工单 2026-06-30 002 硬切换：本方法仅在 `resolveOwnerRuntime`
   * 走 `vault_runtime` 来源时调用；`bootstrap_runtime` 来源直接拿
   * `sessionRuntimeBootstrap.crypto`。
   */
  private async resolveOwnerKeyMaterial(
    ownerPublicKeyHex: string
  ): Promise<{ publicKeyHex: string; label: string } | null> {
    const key = this.requireCurrentOwnerKey(ownerPublicKeyHex);
    if (!key) return null;
    return { publicKeyHex: key.publicKeyHex, label: key.label };
  }

  /**
   * 单 Key 本地钱包下的 owner 身份解析（docs/存储.md）。
   *
   * 系统里只有一把 Key，所以 `walletState` 不再提供 `getKey(hex)`：这里的
   * 「按公钥查 Key」退化为「这个公钥就是当前唯一 Key 吗」。业务对象与 Connect
   * session 里的 `ownerPublicKeyHex` 仍然是证据与身份核对字段，必须与当前
   * 身份严格比对，但它们不能用来列举或切换第二把 Key。
   *
   * 返回 undefined 表示：当前没有已解锁的 Key，或者该公钥不是当前唯一 Key。
   */
  private requireCurrentOwnerKey(ownerPublicKeyHex: string): KeyIdentity | undefined {
    const active = this.deps.walletState.snapshot().activePublicKeyHex;
    if (!active || active.toLowerCase() !== ownerPublicKeyHex.toLowerCase()) return undefined;
    try {
      return requireUnlockedWalletIdentity(this.deps.walletState.snapshot());
    } catch {
      // active() 已投影但 requireUnlockedWalletIdentity() 失败 = 锁定过渡态：同样 fail closed。
      return undefined;
    }
  }

  /**
   * 统一 owner execution runtime resolver（施工单 2026-06-30 002 硬切换）。
   *
   * 设计缘由：
   *   - 业务方法（`identity.*` / `intent.sign` / `cipher.*` / `p2pkh.transfer` /
   *     `feepool.*`）**统一**走这一个入口解析 owner 执行
   *     材料；**不**再各自手写：
   *       - `walletState.getKey(...)`
   *       - `vault.createActiveKeyCrypto(...)`
   *       - 直接读 `walletState.snapshot()` 的 active key
   *   - 解析顺序固定为：
   *       1. **`bootstrap_runtime`**：当前 Session Window 内存里已
   *          bootstrap 注入的 owner runtime；命中后直接拿私钥 hex，
   *          **不**再读 walletState / vault。这是 launcher 启动早期
   *          与 `vault.locked` 态下的主要来源。
   *       2. `connect` mode 下，若 bootstrap 不存在，才允许走
   *          `vault_runtime`：当前窗口 vault 已 unlocked 且
   *          `ownerPublicKeyHex` 对应的 key 可读 → 用
   *          `vault.createActiveKeyCrypto(publicKeyHex)` 取 capability。
   *       3. `appView` mode 下，bootstrap 缺失即 fail-closed，不再回退
   *          到 `vault_runtime`。
   *       4. 解析失败：抛 `runtime_missing`（对外 `user_rejected`）。
   *   - 业务方法拿到的 `OwnerKeyResolution` 与签名 / 加解密链路
   *     共享同一份 owner 真值——cipher / intent.sign / p2pkh / feepool
   *     走同一条 owner 解析路径。
   */
  private async resolveOwnerRuntime(
    session: ConnectSessionRecord
  ): Promise<OwnerExecutionRuntime> {
    // 1) bootstrap_runtime 来源：拿当前窗口已注入的 owner runtime。
    const bootEntry = this.ownerRuntimesBySessionId.get(session.ownerPublicKeyHex);
    if (bootEntry) {
      const runtime = bootEntry.runtime;
      // 公钥比较统一 toLowerCase：launcher 端可能用大小写不一。
      if (runtime.ownerPublicKeyHex.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase() || !sameNetworkIdentity(runtime.networkIdentity, session.networkIdentity)) {
        throw localFailure(
          "internal_error",
          "owner runtime ownerPublicKeyHex mismatch"
        );
      }
      return {
        ownerPublicKeyHex: session.ownerPublicKeyHex,
        source: "bootstrap_runtime",
        crypto: runtime.crypto
      };
    }
    if (this.bootModeValue === "appView") {
      throw localFailure(
        "runtime_missing",
        "appView bootstrap runtime missing: session was started without launcher capability"
      );
    }
    // 2) vault_runtime 来源：仅 connect mode 下才允许本窗口 vault 解锁后从本地 vault 重建。
    let crypto;
    try {
      crypto = await this.deps.vault.createActiveKeyCrypto();
    } catch {
      throw localFailure(
        "runtime_missing",
        "owner runtime not available in current window: please reopen the app from Keymaster"
      );
    }
    return {
      ownerPublicKeyHex: session.ownerPublicKeyHex,
      source: "vault_runtime",
      crypto
    };
  }

  /**
   * 用 session 绑定的 owner 受控能力派生站点密钥（HKDF，私钥不出 Worker）。
   *
   * 设计缘由：cipher.* 必须基于 session 绑定的 key；**不**读取钱包全局
   * active key；**不**使用签名派生，不静默回退。
   *
   * 统一 HKDF：`resolveOwnerRuntime(session)` 统一入口；无论 runtime 来源
   * （`bootstrap_runtime` / `vault_runtime`），Worker 内同一纯函数派生。
   */
  private async deriveSiteKeyWithSession(
    session: ConnectSessionRecord,
    exactOrigin: string
  ): Promise<Uint8Array> {
    const runtime = await this.resolveOwnerRuntime(session);
    // 已验证 App 身份的会话按 App 公钥派生（origin 不进入派生）；
    // 未验证会话沿用来源派生保持旧行为（过渡行为，见 permissionKeyFor）。
    // appPublicKeyHex 来自钱包已验证的 session 快照，不接受业务请求自带。
    const result = await runtime.crypto.deriveCipherSiteKey({
      origin: exactOrigin,
      bsvNetwork: session.networkIdentity.bsvNetwork,
      appPublicKeyHex: permissionKeyFor(session.origin,session.appPublicKeyHex),

    });
    if (result.publicKeyHex.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase()) {
      throw new Error("Cipher derivation identity mismatch");
    }
    const key = new Uint8Array(result.siteKey.slice(0));
    if (key.length !== 32) {
      throw new Error("Cipher derivation failed");
    }
    return key;
  }

  /**
   * 从 `rec` 上拿 connect session 真值（施工单 2026-06-30 002）。
   *
   * `vault.createActiveKeyCrypto(publicKeyHex)`；本单让所有业务方法统一走
   * `resolveOwnerRuntime` 后，session 真值通过 `rec.walletPublicKeyHex`
   * + `fetchSessionForBinding` 取出。
   */
  private async requireSessionFromRec(
    rec: RequestRecord
  ): Promise<ConnectSessionRecord> {
    if (!rec.walletPublicKeyHex) {
      throw localFailure("internal_error", "rec.walletPublicKeyHex missing");
    }
    const session = await this.fetchSessionForBinding({ ...rec.networkIdentity, publicKeyHex: rec.walletPublicKeyHex }, rec.origin);
    if (!session) {
      throw localFailure("internal_error", "connect session not found");
    }
    return session;
  }

  /**
   * 在 session 绑定的 owner 私钥上做 secp256k1 签名（compact 64 字节）。
   *
   * 施工单 001 硬切换：显式请求 compact 格式。
   */
  private async signWithSessionOwner(
    session: ConnectSessionRecord,
    bytes: Uint8Array,
    kind: "identity" | "intent",
    content?: Uint8Array
  ): Promise<Uint8Array> {
    // 签名前严格验证域、版本、用途、主体、会话绑定与内容承诺；只签钱包构造的冻结信封。
    const envelope = decodeConnectEnvelope(bytes);
    if (!envelope) throw protocolError("internal_error", "Invalid Connect envelope");
    const purposeMatches = kind === "intent"
      ? envelope.purpose === "intent"
      : envelope.purpose === "identity" || envelope.purpose === "login-proof";
    if (!purposeMatches
      || envelope.walletPublicKeyHex.toLowerCase() !== session.ownerPublicKeyHex.toLowerCase()
      || envelope.network !== session.networkIdentity.bsvNetwork
      || envelope.origin !== session.origin
      || !session.appPublicKeyHex
      || envelope.appPublicKeyHex.toLowerCase() !== session.appPublicKeyHex.toLowerCase()) {
      throw protocolError("internal_error", "Connect envelope binding mismatch");
    }
    if (envelope.purpose === "intent" && content) {
      const hash = envelope.fields[1];
      if (!(hash instanceof Uint8Array) || bytesToHex(hash) !== bytesToHex(sha256Bytes(content))) {
        throw protocolError("internal_error", "Connect envelope content commitment mismatch");
      }
    }
    const resolution = await this.resolveOwnerRuntime(session);
    if(resolution.crypto.signConnectEnvelope) {
      resolution.crypto.getIdentity();
      // cborg can return Node Buffer in the native host; Buffer.slice() aliases a larger slab.
      // Construct an ordinary Uint8Array so only the exact envelope enters the capability.
      const result=await resolution.crypto.signConnectEnvelope({ kind, envelope:new Uint8Array(bytes).buffer as ArrayBuffer, ...(content ? {content:new Uint8Array(content).buffer as ArrayBuffer} : {}), appSessionId:session.sessionId, appPublicKeyHex:session.appPublicKeyHex });
      resolution.crypto.getIdentity();
      if(result.format!=="compact"||result.signature.byteLength!==64||result.publicKeyHex!==resolution.ownerPublicKeyHex)throw new Error("Invalid Connect signature result");
      return new Uint8Array(result.signature);
    }
    return signCompactSecp256k1(async (digest) => {
      const result = await resolution.crypto.signDigest({ digest: digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength) as ArrayBuffer, format: "compact", appPublicKeyHex: session.appPublicKeyHex });
      // P0: 校验回包 format 为 compact
      if (result.format !== "compact") {
        throw new Error(
          `signWithSessionOwner format mismatch: requested "compact", got "${result.format}"`
        );
      }
      return new Uint8Array(result.signature);
    }, bytes);
  }

  /**
   * 取 session 绑定的 owner 压缩公钥字节（envelope / subject 字段用）。
   *
   */
  private async fetchPublicKeyBytesWithSession(
    session: ConnectSessionRecord
  ): Promise<Uint8Array> {
    const resolution = await this.resolveOwnerRuntime(session);
    return hexToBytes(resolution.ownerPublicKeyHex);
  }

  /**
   * 更新 session.lastUsedAt。该写入属于授权 session 的用户可见真值，
   * 因此主路径必须等待并传播存储错误。
   */
  private async touchConnectSession(session: ConnectSessionRecord): Promise<void> {
    if (!this.deps.storageRepository) {
      throw new Error("connect session storage unavailable");
    }
    const next: ConnectSessionRecord = { ...session, lastUsedAt: Date.now() };
    await this.deps.storageRepository.putConnectSession(next);
    session.lastUsedAt = next.lastUsedAt;
  }

  /**
   * 执行 connect.login。
   *
   * 关键不变量（施工单 2026-06-28 002 硬切换）：
   *   - ownerPublicKeyHex 必须是用户在 UI 上选定的那把 key 公钥 hex
   *     （来自当前钱包；用户在 confirmConnectLogin 时确认）；
   *   - owner 唯一真值 = `ownerPublicKeyHex`；`ownerKeyId` **不**落
   *   - owner key 必须在 walletState 内可查，且 identityStatus === "ready"；
   *   - 业务文档 不可用时直接拒掉（fail-closed）。
   */
  private async createLoginProof(session: ConnectSessionRecord, challenge: string | undefined, requestId: string) {
    if (challenge === undefined) return {};
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Verified app identity is required");
    const iat = Math.floor(Date.now() / 1000);
    const envelope = buildConnectEnvelope({
      purpose: "login-proof",
      appPublicKeyHex: session.appPublicKeyHex,
      origin: session.origin,
      walletPublicKeyHex: session.ownerPublicKeyHex,
      network: session.networkIdentity.bsvNetwork,
      requestId,
      nonceHex: randomNonceHex(),
      iat,
      exp: iat + 300,
      fields: [challenge.toLowerCase()],
    });
    const signature = await this.signWithSessionOwner(session, envelope, "identity");
    return { loginProof: { envelope: toBinaryField(envelope, "application/cbor"), signature: toBinaryField(signature) } };
  }

  /**
   * 版本下限检查：已验证签名版本低于钱包本地下限时拒绝建连/执行。
   * 仓储方法缺失（测试替身）时跳过；生产仓储读取失败按错误上报不放行
   * （由调用方 fail-fast）。返回 true 表示违反下限。
   */
  private async launchFloorViolated(appPublicKeyHex: string, version: string, networkIdentity: NetworkIdentity): Promise<boolean> {
    const repo = this.deps.storageRepository;
    if (!repo?.getLaunchRecordByPubkey || !repo.upsertLaunchRecord) return false;
    const existing = await repo.getLaunchRecordByPubkey(networkIdentity.bsvNetwork, networkIdentity.publicKeyHex, appPublicKeyHex);
    if (!existing?.floorVersion) return false;
    try {
      return compareAppVersions(version, existing.floorVersion) < 0;
    } catch {
      return true;
    }
  }

  /**
   * 记录一次真实启动成功：同公钥一张卡，只保留最高成功版本的渠道资料，
   * 同版本合并渠道并更新默认渠道；频次/最近时间只在此处增加（同一绑定
   * 建立只调用一次）。写失败只记日志，不关闭已运行实例。
   */
  /**
   * 记录一次真实启动成功并返回是否落盘成功。Files 实例由 Sandbox Runtime
   * 宿主唯一提交，登录路径不写启动记录；
   * 仓储缺失（测试替身）视为跳过成功，真实写入失败返回 false。
   */
  private async recordLaunchSuccess(rec: RequestRecord): Promise<boolean> {
    const repo = this.deps.storageRepository;
    const appHex = rec.verifiedAppPublicKeyHex;
    const version = rec.verifiedPublication?.appVersion;
    if (!repo?.getLaunchRecordByPubkey || !repo.upsertLaunchRecord || !appHex || !version) return true;
    const sandbox = this.bootModeValue === "sandbox" ? this.deps.sandboxIdentity : undefined;
    if (!sandbox && this.bootModeValue === "sandbox") return false;
    if (sandbox) {
      // Files 启动成功的唯一写入者是 Sandbox Runtime 宿主（入口求值完成后提交）；
      // Connect 登录只做授权，不单独写启动成功、频次与版本下限。
      return true;
    }
    const channel = "url" as const;
    const display = rec.verifiedDisplay ?? { name: "", description: "", icon: "" };
    // 已验证入口只取签名列表中来源匹配条目（保留完整路径）；无匹配不产生启动 URL。
    const signedUrl = rec.verifiedPublication?.urls.find((u) => u.origin === rec.origin)?.url ?? "";
    const url = { url: signedUrl, display };
    // 首次绑定：钱包启动看令牌的内置提示（精确入口命中签名列表才合并），
    // 外部反向登录看签名入口与内置配置的精确匹配；仅同源不认领内置行。
    let builtinId: string | undefined;
    const tokenParam = (rec.params as { launchToken?: string } | undefined)?.launchToken;
    const launchTokenRecord = tokenParam ? this.launchTokensByToken.get(tokenParam) : undefined;
    const entryEq = (a: string, b: string): boolean => {
      try { return new URL(a).href === new URL(b).href; } catch { return false; }
    };
    if (launchTokenRecord?.builtinId && launchTokenRecord.directoryUrl) {
      if (signedUrl && entryEq(signedUrl, launchTokenRecord.directoryUrl)) builtinId = launchTokenRecord.builtinId;
    } else if (!launchTokenRecord && signedUrl) {
      try {
        const hit = builtinApps(rec.networkIdentity.bsvNetwork).find((entry) => entryEq(entry.url, signedUrl));
        if (hit) builtinId = hit.id;
      } catch { /* 配置无效时按普通记录处理，启动本身已验签 */ }
    }
    try {
      if (repo.commitSuccessfulLaunch) {
        await repo.commitSuccessfulLaunch({
          network: rec.networkIdentity.bsvNetwork,
          walletPublicKeyHex: rec.networkIdentity.publicKeyHex,
          appPublicKeyHex: appHex,
          version,
          channel,
          ...(builtinId ? { builtinId } : {}),
          ...(url.url ? { url } : {}),
        });
        return true;
      }
      // 无原子提交能力的仓储替身：两步写路径（生产仓储恒提供原子入口）。
      const existing = await repo.getLaunchRecordByPubkey!(rec.networkIdentity.bsvNetwork, rec.networkIdentity.publicKeyHex, appHex);
      const now = Date.now();
      const floorVersion = existing?.floorVersion && compareAppVersions(existing.floorVersion, version) > 0 ? existing.floorVersion : version;
      let currentVersion = existing?.currentVersion;
      let mergedUrl = existing?.url;
      let mergedFiles = existing?.files;
      if (!currentVersion || compareAppVersions(version, currentVersion) > 0) {
        currentVersion = version;
        mergedUrl = undefined;
        mergedFiles = undefined;
      }
      if (url?.url) mergedUrl = url;
      await repo.upsertLaunchRecord({
        ...(existing ? {
          id: existing.id, type: existing.type,
          ...(existing.builtinId ? { builtinId: existing.builtinId } : {}),
          ...(existing.configName ? { configName: existing.configName } : {}),
          ...(existing.configUrl ? { configUrl: existing.configUrl } : {}),
        } : { id: usedRecordId(appHex), type: "used" as const }),
        appPublicKeyHex: appHex.toLowerCase(),
        network: rec.networkIdentity.bsvNetwork,
        walletPublicKeyHex: rec.networkIdentity.publicKeyHex.toLowerCase(),
        currentVersion,
        floorVersion,
        lastChannel: channel,
        ...(mergedUrl ? { url: mergedUrl } : {}),
        ...(mergedFiles ? { files: mergedFiles } : {}),
        successCount: (existing?.successCount ?? 0) + 1,
        lastSuccessAt: now,
        ...(existing?.lastCommitInstanceId ? { lastCommitInstanceId: existing.lastCommitInstanceId } : {}),
      });
      return true;
    } catch (error) {
      console.error("Connect launch record write failed", error);
      return false;
    }
  }

  private async executeAppsLaunch(rec: RequestRecord): Promise<ConnectPublic.AppsLaunchResult> {
    const params = rec.params as ConnectPublic.AppsLaunchParams;
    const browserVerdict = rec.protocol.userActivation;
    if (params.userActivation?.isActive !== true || (browserVerdict && browserVerdict.isActive !== true)) {
      throw protocolError("apps_launch_gesture_required", "apps.launch requires a user gesture");
    }
    if (!this.deps.sandboxLaunch) {
      throw protocolError("apps_launch_unavailable", "Sandbox launching is unavailable in this wallet");
    }
    const manifestRaw = params.manifest ? new Uint8Array(params.manifest.bytes) : undefined;
    try {
      return await this.deps.sandboxLaunch({
        ...(manifestRaw ? { manifestRaw } : {}),
        ...(params.manifestSeedHashHex ? { manifestSeedHashHex: params.manifestSeedHashHex } : {}),
        callerAppPublicKeyHex: rec.verifiedAppPublicKeyHex ?? rec.applicationKey,
        signal: rec.protocol.signal,
      });
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === "apps_launch_no_seller" || code === "apps_launch_invalid_manifest" || code === "apps_launch_gesture_required" || code === "apps_launch_unavailable" || code === "app_version_downgrade") {
        throw protocolError(code, error instanceof Error ? error.message : "apps.launch failed");
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw protocolError("user_rejected", "apps.launch cancelled");
      }
      throw error;
    }
  }

  private async executeConnectLogin(rec: RequestRecord): Promise<ConnectLoginResult> {
    const params = rec.params as ConnectLoginParams;
    const ownerPublicKeyHex = rec.ownerPublicKeyHex;
    if (!ownerPublicKeyHex) {
      throw localFailure("internal_error", "connect.login: no owner selected");
    }
    const key = this.requireCurrentOwnerKey(ownerPublicKeyHex);
    if (!key) {
      throw localFailure("internal_error", "connect.login: owner key not found");
    }
    // 硬切换 002 收尾：identityStatus 已删除，KeyIdentity 必 ready。
    if (!this.deps.storageRepository) {
      throw localFailure("internal_error", "connect.login: session storage unavailable");
    }
    // 登录回执只返回固定身份字段；请求索要的自定义 claim（如 key.label）不披露。
    const resolvedClaims: Record<string, never> = {};
    // 可信来源属于 Receiver 上下文；login 只需文本及实际 claims，不做 proof/requirements 门禁。
    const now = Date.now();
    const sessionId = await this.connectBindingKey(key, rec.origin);
    const record: ConnectSessionRecord = {
      authorizationId: crypto.randomUUID(),
      sessionId,
      origin: rec.origin,
      networkIdentity: projectNetworkIdentity(key),
      ownerPublicKeyHex: key.publicKeyHex,
      ownerLabel: key.label,
      claimsSnapshot: resolvedClaims,
      // 建连时已验证的发布身份快照；后续业务沿用，不重复发布验签。
      ...(rec.verifiedAppPublicKeyHex ? { appPublicKeyHex: rec.verifiedAppPublicKeyHex,appDisplay:rec.verifiedDisplay } : {}),
      // 施工单 2026-06-30 002 硬切换：session 真值收口为三元组
      // （sessionId + origin + ownerPublicKeyHex），**不**写
      // `runtimeBinding`——执行路径走统一 owner runtime resolver，
      // 不再依赖 session 真值上的分叉。
      createdAt: now,
      lastUsedAt: now,
      revokedAt: null
    };
    // 目录身份与版本检查先于授权提交：applicationIdentified 只做发布验证与目录
    // 归并，抛错时不创建会话、不设置当前授权，也不登记连接。
    this.deps.assertAppLoginAllowed?.(record.appPublicKeyHex!, this.bootModeValue === "sandbox" ? this.deps.sandboxIdentity?.instanceId : undefined);
    try {
    await this.deps.applicationIdentified?.(rec.origin,permissionKeyFor(rec.origin,record.appPublicKeyHex),undefined,record.appDisplay,rec.verifiedPublication);
    const loginProof = await this.createLoginProof(record, params.loginChallenge, rec.transportRequestId);
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    await this.deps.storageRepository.putConnectSession(record);
    this.currentAuthorizationId = record.authorizationId;
    if (!await this.recordLaunchSuccess(rec)) {
      // 必需状态落盘失败：撤销刚建立的会话，不返回成功授权。
      await this.deps.storageRepository.putConnectSession({ ...record, revokedAt: Date.now() }).catch(() => undefined);
      this.currentAuthorizationId = undefined;
      throw protocolError("internal_error", "Launch record persistence failed");
    }
    // 启动记录落盘后再通知会话已建立：宿主登记会立即刷新启动记录缓存，
    // 先通知会读到尚未提交的空列表并在本次会话内一直滞后。
    this.deps.applicationSessionEstablished?.(rec.origin, record.appPublicKeyHex!, undefined, record.appDisplay, rec.verifiedPublication);
    return {
      ...loginProof,
      authorizationId: record.authorizationId!,
      walletPublicKeyHex: key.publicKeyHex,
      networkIdentity: projectNetworkIdentity(key),
      ownerPublicKeyHex: key.publicKeyHex,
      resolvedClaims: resolvedClaims,
      resolvedAt: now
    };
    } catch (error) {
      // 认证失败：释放本次临时占用（失败页面不关闭也不残留公钥占用）。
      this.deps.releaseAppLoginClaim?.(record.appPublicKeyHex!, this.bootModeValue === "sandbox" ? this.deps.sandboxIdentity?.instanceId : undefined);
      throw error;
    }
  }

  /**
   * 执行 connect.logout。
   *
   * 关键不变量（施工单 2026-06-28 001 硬切换 4.4 / 5.1.3）：
   *   - 找不到 session 不算错——返回 ok=true，revokedAt 取当前时刻
   *     （幂等 logout）；
   *   - 跨 origin 的 sessionId 直接拒掉（`requireConnectSessionForCipher`
   *     的 origin 校验一致语义）；
   *   - 写 revokedAt 失败时按 internal_error 拒掉——caller 必须能感知
   *     logout 没真正生效，否则原授权仍可能被误用。
   *   - **执行成功后**清掉 popup 当前 unlock runtime：调 `vault.lock()`。
   *     这是施工单 4.4 + 5.1.3 明确要求的"清掉 popup unlock runtime"。
   *     `vault.locked` 事件触发 popup 顶层 `vault.onStatusChange` 监听，
   *     调用 `syncWalletState()`：
   *       - 当前 executing 的 logout request 走完，结果照常发；
   *       - 其它 confirming / queued request 进入 waiting_unlock_manual
   *         （与现有 relock 行为一致）；
   *       - vault.lock 内部还会 publish `vault.locked` 事件，业务插件
   *         释放 namespace 资源。
   *   - logout 在 locked 路径上的"幂等成功"也调 vault.lock——只要 caller
   *     显式 logout，就清 unlock runtime；不允许"logout 成功但 vault 还
   *     unlocked"的中间态。
   */
  private async executeConnectLogout(rec: RequestRecord): Promise<ConnectLogoutResult> {
    const params = rec.params as ConnectLogoutParams;
    if (!this.deps.storageRepository) {
      throw localFailure("internal_error", "connect.logout: session storage unavailable");
    }
    const existing = await this.deps.storageRepository.getConnectSession(rec.networkIdentity, rec.origin,this.currentAuthorizationId);
    const now = Date.now();
    let result: ConnectLogoutResult;
    if (!existing) {
      // 幂等：session 不存在也直接回 ok=true。site 自己应当处理
      // "sessionId 本地丢失 → 不需要 logout"的情况，但即使重复 logout
      // 也不报错。
      result = {
        walletPublicKeyHex: params.walletPublicKeyHex,
        revokedAt: now
      };
    } else if (existing.origin !== rec.origin) {
      throw protocolError("invalid_origin", "connect.logout: session origin mismatch");
    } else if (existing.revokedAt !== null) {
      // 已 revoke 视为幂等成功。
      result = {
        walletPublicKeyHex: existing.ownerPublicKeyHex,
        revokedAt: existing.revokedAt
      };
    } else {
      const next: ConnectSessionRecord = { ...existing, revokedAt: now };
      await this.deps.storageRepository.putConnectSession(next);
      result = {
        walletPublicKeyHex: existing.ownerPublicKeyHex,
        revokedAt: now
      };
    }
    // revoke 成功后，立刻清掉当前窗口内该 session 的 bootstrap runtime。
    // 这一步不依赖 vault.lock 成功与否：session 一旦 logout，旧 owner
    // capability 就不应继续常驻内存。
    this.clearSessionRuntimeBootstrap(result.walletPublicKeyHex, "logout");
    this.releaseStreamFollows();
    await this.currentMsfileService()?.abortSession(result.walletPublicKeyHex);
    // 清掉 popup 当前 unlock runtime。**同步** await：施工单 4.4 + 5.1.3
    // 要求 logout 同时"吊销 session + 清 popup unlock runtime"——
    // 任意一步失败即视为 logout 不完整；fire-and-forget 会让 caller 在
    // vault.lock 抛出（例如 walletState.onVaultLocked 失败 / 业务订阅者抛
    // 错）时仍收到 ok=true，导致"session 已吊销但 unlock runtime 还在"
    // 的状态错位。
    //
    // 副作用：业务文档 里 session.revokedAt 已被本次写入；即使 vault.lock
    // 抛错、对外回 ok=false，session 真值层面 logout 已生效——下次
    // cipher.* 仍会按 fail-fast 路径失败（session
    // revoked）。这是 fail-closed 的安全语义，不是 bug。
    // App logout revokes its own connection, never locks the shared main wallet.
    if (!this.deps.hostedApplication) {
      try {
        requireVaultCommandAccepted(await this.deps.vault.lock(), "lock");
      } catch {
        throw localFailure("internal_error", "connect.logout: vault lock failed");
      }
    }
    return result;
  }

  /* ============== connect.login 钱包启动分支 ============== */

  /**
   * 执行 connect.login 的钱包启动分支（SDK 注入 launchToken）。
   *
   * 设计缘由（施工单 2026-06-29 001 硬切换）：
   *   - 钱包启动登录是 `appView`/`iframe` 启动下 client app 的首登入口，与普通登录同为 `connect.login`；
   *     消费 launcher 在 bootstrap 阶段交给 Session Window 的 launchToken。
   *   - 不在 `connect` mode 下使用；非 appView mode 一律 fail-closed。
   *   - launchToken 必须存在、未消费；caller origin 必须与 bootstrap 期
   *     launcher 给的 `app.appOrigin` 一致。
   *   - launchToken 一次性消费；成功立即标记 consumed=true。
   *   - 成功结果与 `connect.login` 对齐：返回 sessionId + owner + claims
   *     快照。后续 caller 走同一套 cipher.*。
   */
  private async executeConnectLaunch(rec: RequestRecord): Promise<ConnectLoginResult> {
    if (this.bootModeValue !== "appView") {
      throw localFailure(
        "internal_error",
        "connect.login launch only allowed in appView mode"
      );
    }
    const params = rec.params as { launchToken: string; loginChallenge?: string };
    if (!params.launchToken) {
      throw protocolError("invalid_request", "connect.login launch: missing launchToken");
    }
    // launch 只需一次性 token 及现有传输必要信息；由钱包已确认的目标 URL 推导 origin，
    // 绑定原钱包、来源、启动窗口和运行生命周期，保留期限、单次消费及防重放。跨 origin 不能消费。
    const record = this.launchTokensByToken.get(params.launchToken);
    if (!record) {
      throw localFailure("internal_error", "connect.login launch: unknown launchToken");
    }
    if (record.consumed) {
      throw localFailure("internal_error", "connect.login launch: launchToken already consumed");
    }
    if (record.appOrigin !== rec.origin) {
      throw protocolError(
        "invalid_origin",
        "connect.login launch: caller origin does not match bootstrap app origin"
      );
    }
    // 校验 Session Window 当前 appViewContext 与 token 记录一致——避免
    // "token 与当前 app 不匹配" 的中间态。
    const ctx = this.currentAppViewContext;
    if (!ctx || ctx.appOrigin !== record.appOrigin) {
      throw localFailure(
        "internal_error",
        "connect.login launch: appViewContext not aligned with launchToken"
      );
    }
    if (!this.deps.storageRepository) {
      throw localFailure(
        "internal_error",
        "connect.login launch: session storage unavailable"
      );
    }
    // 已 revoke / origin 不匹配 / owner 不 ready 都拒掉。
    const session = {...record.stagedSession};
    if (!session) {
      throw localFailure(
        "internal_error",
        "connect.login launch: connect session not found"
      );
    }
    if (session.revokedAt !== null) {
      throw localFailure(
        "internal_error",
        "connect.login launch: connect session revoked"
      );
    }
    if (session.origin !== record.appOrigin) {
      throw protocolError(
        "invalid_origin",
        "connect.login launch: session origin mismatch"
      );
    }
    const verifiedAppHex = rec.verifiedAppPublicKeyHex;
    if (!verifiedAppHex || (record.expectedAppPublicKeyHex && record.expectedAppPublicKeyHex !== verifiedAppHex)) throw protocolError("invalid_request","App public key differs from directory target");
    if (session.appPublicKeyHex && session.appPublicKeyHex !== verifiedAppHex) throw protocolError("invalid_request","App identity changed");
    session.appPublicKeyHex = verifiedAppHex;
    session.appDisplay=rec.verifiedDisplay;
    rec.applicationKey = verifiedAppHex;
    // 跨 origin 不能消费：旧 origin 的启动令牌、授权、数据均不可沿用。
    // 施工单 2026-06-30 002 硬切换：session 真值上不再带 runtime 来源；
    // 启动分支校验的不是 `runtimeBinding`，而是
    // `sessionId + origin + ownerPublicKeyHex` 三元组 + 当前窗口能
    // 解析到 owner runtime。具体说来：
    //   - launchToken 必须存在、未消费；
    //   - 上面已经校过 token 与 appViewContext 一致；
    //   - 上面已经校过 session 的 origin 与 owner 与 bootstrap 同源；
    //   - `resolveOwnerRuntime(session)` 应在 `drainExecutionQueue` 阶段
    //     通过 probe 验证过；如果到这里仍然解析不到，再单独做一次
    //     兜底校验，明确告诉用户"runtime 丢失请重新打开 app"。
    await this.resolveOwnerRuntime(session);
    // 目录身份与版本检查先于会话提交：applicationIdentified 只做发布验证与目录
    // 归并，抛错时不写入会话、不消费一次性启动令牌、不设置当前授权，
    // 也不登记连接。
    this.deps.assertAppLoginAllowed?.(verifiedAppHex);
    try {
    await this.deps.applicationIdentified?.(rec.origin,verifiedAppHex,record.directoryUrl,rec.verifiedDisplay,rec.verifiedPublication);
    const now = Date.now();
    const loginProof = await this.createLoginProof(session, params.loginChallenge, rec.transportRequestId);
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    const next: ConnectSessionRecord = { ...session, lastUsedAt: now };
    await this.deps.storageRepository.putConnectSession(next);
    this.launchTokensByToken.set(params.launchToken, { ...record, consumed: true });
    this.currentAuthorizationId = session.authorizationId;
    if (!await this.recordLaunchSuccess(rec)) {
      await this.deps.storageRepository.putConnectSession({ ...next, revokedAt: Date.now() }).catch(() => undefined);
      this.currentAuthorizationId = undefined;
      throw protocolError("internal_error", "Launch record persistence failed");
    }
    // 启动记录落盘后再通知会话已建立：宿主登记会立即刷新启动记录缓存，
    // 先通知会读到尚未提交的空列表并在本次会话内一直滞后。
    this.deps.applicationSessionEstablished?.(rec.origin, verifiedAppHex, record.directoryUrl, rec.verifiedDisplay, rec.verifiedPublication);
    return {
      ...loginProof,
      authorizationId: session.authorizationId!,
      walletPublicKeyHex: session.ownerPublicKeyHex,
      networkIdentity: session.networkIdentity,
      ownerPublicKeyHex: session.ownerPublicKeyHex,
      resolvedClaims: session.claimsSnapshot,
      resolvedAt: now,
      ...(session.origin ? { origin: session.origin } : {})
    };
    } catch (error) {
      this.deps.releaseAppLoginClaim?.(verifiedAppHex);
      throw error;
    }
  }

  /* ============== channel.*（施工单 2026-09-02） ==============

   * Connect App 的 Channel 请求只使用 Session Window 已验证的 transport
   * context。owner、公钥签名、消息编号、时间和 SSP 投递全部由 Coordinator
   * 完成；协议页不接触私钥、Supplier、Wire 或远端历史。
   */

  private channelCallerFor(context: {
    networkIdentity: NetworkIdentity;
    origin: string;
    sessionId: string;
    authorizationId: string;
    ownerPublicKeyHex: string;
  }): import("@keymaster/contracts").ConnectChannelCaller {
    return {
      ...context.networkIdentity,
      walletPublicKeyHex: context.ownerPublicKeyHex,
      authorizationId: context.authorizationId,
      origin: context.origin,
      ownerPublicKeyHex: context.ownerPublicKeyHex
    };
  }

  private async rememberChannelSessionFromResult(
    rec: RequestRecord,
    result: MethodResult | null
  ): Promise<void> {
    if (rec.method !== "connect.login") {
      return;
    }
    if (!result || typeof result !== "object") return;
    const value = result as {
      walletPublicKeyHex?: unknown;
      ownerPublicKeyHex?: unknown;
    };
    if (
      typeof value.walletPublicKeyHex !== "string" ||
      value.walletPublicKeyHex.length === 0 ||
      typeof value.ownerPublicKeyHex !== "string" ||
      value.ownerPublicKeyHex.length === 0
    ) {
      return;
    }
    const epoch = this.channelRunGeneration;
    const session = await this.deps.storageRepository?.getConnectSession(rec.networkIdentity, rec.origin,this.currentAuthorizationId);
    if (!session?.authorizationId || epoch !== this.channelRunGeneration) return;
    const previous = this.channelSessionBySource.get(rec.source);
    if (previous && previous.sessionId !== session.sessionId) {
      this.deps.connectChannelRuntime?.release(this.channelCallerFor(previous));
      this.channelSubscriptionsBySessionId.delete(previous.sessionId);
      this.channelQuotaBySessionId.delete(previous.sessionId);
    }
    this.channelSessionBySource.set(rec.source, {
      networkIdentity: rec.networkIdentity,
      origin: rec.origin,
      sessionId: session.sessionId,
      authorizationId: session.authorizationId,
      ownerPublicKeyHex: value.ownerPublicKeyHex,
      epoch: this.channelRunGeneration
    });
  }

  private releaseAllChannelSessions(): void {
    for (const context of this.channelSessionBySource.values()) {
      try {
        this.deps.connectChannelRuntime?.release(this.channelCallerFor(context));
      } catch {
      }
    }
    this.channelSubscriptionsBySessionId.clear();
    this.channelQuotaBySessionId.clear();
  }

  private async requireChannelContext(rec: RequestRecord): Promise<{
    authorizationId: string;
    networkIdentity: NetworkIdentity;
    sessionId: string;
    origin: string;
    ownerPublicKeyHex: string;
  }> {
    const context = this.channelSessionBySource.get(rec.source);
    if (
      !context ||
      context.epoch !== this.channelRunGeneration ||
      context.origin !== rec.origin ||
      context.ownerPublicKeyHex !== rec.walletPublicKeyHex ||
      context.ownerPublicKeyHex !== rec.ownerPublicKeyHex
    ) {
      throw localFailure("runtime_missing", "Channel transport session is no longer valid");
    }
    const session = await this.requireConnectSession(rec, context.ownerPublicKeyHex);
    if (
      session.origin !== context.origin ||
      session.ownerPublicKeyHex !== context.ownerPublicKeyHex ||
      session.revokedAt !== null
    ) {
      throw localFailure("runtime_missing", "Channel Connect session is no longer valid");
    }
    return context;
  }

  private reserveChannelPublish(sessionId: string, content: ChannelPublishParams["content"]): () => void {
    const now = Date.now();
    const bucket = this.channelQuotaBySessionId.get(sessionId) ?? {
      publishes: [],
      bytes: [],
      inFlight: 0
    };
    bucket.publishes = bucket.publishes.filter((at) => now - at < 10_000);
    bucket.bytes = bucket.bytes.filter((entry) => now - entry.at < 10_000);
    const encoded = JSON.stringify(content);
    const size = new TextEncoder().encode(encoded ?? "null").byteLength;
    if (bucket.publishes.length >= 32) {
      throw protocolError("invalid_request", "channel.publish frequency limit exceeded");
    }
    if (bucket.bytes.reduce((total, entry) => total + entry.size, 0) + size > 512 * 1024) {
      throw protocolError("invalid_request", "channel.publish byte limit exceeded");
    }
    if (bucket.inFlight >= 4) {
      throw protocolError("invalid_request", "channel.publish concurrency limit exceeded");
    }
    bucket.publishes.push(now);
    bucket.bytes.push({ at: now, size });
    bucket.inFlight++;
    this.channelQuotaBySessionId.set(sessionId, bucket);
    return () => {
      const current = this.channelQuotaBySessionId.get(sessionId);
      if (current) current.inFlight = Math.max(0, current.inFlight - 1);
    };
  }

  private async executeChannelPublish(rec: RequestRecord): Promise<ChannelPublishResult> {
    const params = rec.params as ChannelPublishParams;
    const context = await this.requireChannelContext(rec);
    if (isReservedInboxChannel(params.channel)) {
      throw protocolError("invalid_request", "bsv8.inbox.* is a reserved private channel");
    }
    const runtime = this.deps.connectChannelRuntime;
    if (!runtime) throw localFailure("runtime_missing", "Channel runtime is unavailable");
    const release = this.reserveChannelPublish(context.sessionId, params.content);
    try {
      return await runtime.publish(this.channelCallerFor(context), params);
    } finally {
      release();
    }
  }

  private async executeChannelSubscriptionSet(
    rec: RequestRecord
  ): Promise<ChannelSubscriptionSetResult> {
    const params = rec.params as ChannelSubscriptionSetParams;
    const context = await this.requireChannelContext(rec);
    if (params.channels.length > 64) {
      throw protocolError("invalid_request", "channel.subscription_set exceeds 64 channels");
    }
    for (const channel of params.channels) {
      validateExactChannel(channel);
      if (isReservedInboxChannel(channel)) {
        throw protocolError("invalid_request", "bsv8.inbox.* is a reserved private channel");
      }
    }
    const runtime = this.deps.connectChannelRuntime;
    if (!runtime) throw localFailure("runtime_missing", "Channel runtime is unavailable");
    const result = await runtime.subscriptionSet(
      this.channelCallerFor(context),
      [...params.channels]
    );
    if (result.channels.length === 0) {
      this.channelSubscriptionsBySessionId.delete(context.sessionId);
    } else {
      this.channelSubscriptionsBySessionId.set(context.sessionId, [...result.channels]);
    }
    return result;
  }

  private dispatchChannelMessageReceived(event: ChannelMessageReceivedEvent): void {
    const message = event;
    for (const [source, context] of this.channelSessionBySource) {
      if (context.epoch !== this.channelRunGeneration) continue;
      if (!this.channelSubscriptionsBySessionId.get(context.sessionId)?.includes(message.channel)) {
        continue;
      }
      const data: ChannelMessageReceivedEventData = {
        channel: message.channel,
        publisherPublicKeyHex: message.publisherPublicKeyHex,
        messageId: message.messageId,
        content: message.content
      };
      this.postEventMessage(source, context.origin, {
        v: PROTOCOL_VERSION,
        type: "event",
        event: "channel.message_received",
        data
      });
    }
  }

  /* ============== payment.pay / payment.status ============== */

  private executePaymentPay(rec: RequestRecord): Promise<PaymentPayResult> {
    return this.executeNewPayment(rec, rec.params as PaymentPayParams);
  }

  private async executeNewPayment(rec: RequestRecord, params: PaymentPayParams): Promise<PaymentPayResult> {
    const p2pkhService = this.currentP2pkhService();
    if (!p2pkhService?.prepareTransfer) throw protocolError("internal_error", "p2pkh service not available");
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Connect payment requires a verified app identity");
    const repo = this.deps.storageRepository;
    if (!repo?.claimConnectPayment || !repo.putConnectPayment || !repo.getConnectPayment) {
      throw protocolError("internal_error", "Connect payment idempotency storage is unavailable");
    }
    const publicAssetId = params.assetId ?? (session.networkIdentity.bsvNetwork === "test" ? "bsv-testnet" : "bsv-mainnet");
    const normalized = normalizePaymentPayParams(params, publicAssetId);
    const identity = {
      origin: rec.origin,
      ownerPublicKeyHex: session.ownerPublicKeyHex.toLowerCase(),
      network: session.networkIdentity.bsvNetwork,
      appPublicKeyHex: permissionKeyFor(rec.origin,session.appPublicKeyHex),
    };
    const assertBoundPayment = () => {
      this.assertWalletRunCurrent(rec);
      this.receiver.assertCurrent(rec.protocol);
      this.assertSessionOwnerIsActive(session);
    };
    const requestDigest = paymentRequestDigest(identity, normalized);
    const key = paymentRequestKey(identity, params.clientRequestId);
    const now = Date.now();
    const record: ProtocolConnectPaymentRecord = {
      key,
      paymentId: this.nextRecordId(),
      clientRequestId: params.clientRequestId,
      origin: identity.origin,
      ownerPublicKeyHex: identity.ownerPublicKeyHex,
      networkIdentity: session.networkIdentity,
      appPublicKeyHex: identity.appPublicKeyHex,
      requestDigest,
      params: normalized,
      status: "pending",
      ...(rec.activityOperationId ? { activityOperationId: rec.activityOperationId } : {}),
      createdAt: now,
      updatedAt: now,
    };
    let claimed: { created: boolean; record: ProtocolConnectPaymentRecord };
    try {
      claimed = await repo.claimConnectPayment(record, { maxPending: 64 });
    } catch (error) {
      if (error instanceof Error && error.message === "payment-pending-limit") {
        throw protocolError("payment_pending_limit", "Too many pending Connect payments for this origin");
      }
      throw error;
    }
    if (!claimed.created) {
      if (claimed.record.requestDigest !== requestDigest) throw protocolError("id_conflict", "clientRequestId was already used with different payment facts");
      const existing = await this.refreshConnectPaymentFromSubmission(rec, claimed.record);
      rec.paymentStatus = existing.status;
      if (paymentFailureReason(existing.status, existing.reason) === "insufficient_balance") rec.failureReason = "insufficient_balance";
      return paymentResultFromRecord(existing);
    }
    let current = claimed.record;
    let reservation: ReturnType<PaymentPreviews["track"]> | undefined;
    let submissionStarted = false;
    try {
      assertBoundPayment();
      // 协议解释器独立复验类型化请求并具体化脚本（报价验签/买方与金额绑定在构造阶段完成，非法直接拒绝整笔）。
      const isDomainQuote = normalized.outputs.some(output => output.type === "data" && output.protocol === "keymaster.domain.registration-quote");
      const trustedPublisherPublicKeyHex = isDomainQuote
        ? await this.resolveTrustedPublisherPublicKey(session.networkIdentity.bsvNetwork, rec.origin)
        : undefined;
      const quoteHeight = () => requireQuoteHeight(this.deps.chainHeight?.get(), session.networkIdentity.bsvNetwork);
      const quoteCurrentHeight = isDomainQuote ? quoteHeight() : undefined;
      const built = buildPaymentPlan(normalized.outputs, {
        network: session.networkIdentity.bsvNetwork,
        walletPublicKeyHex: session.ownerPublicKeyHex,
        origin: rec.origin,
        ...(quoteCurrentHeight !== undefined ? { currentHeight: quoteCurrentHeight } : {}),
        ...(trustedPublisherPublicKeyHex ? { trustedPublisherPublicKeyHex } : {}),
      });
      // 报价信任事实（可信公钥、验签结论、链高度有效性）在审批等待后、记账前于串行边界内复核；
      // 变化时由 approvePayment 废弃旧决定重新展示，过期/验签失败直接拒绝。
      const revalidateQuote = isDomainQuote ? async () => {
        assertBoundPayment();
        quoteHeight();
        const tip = await this.deps.chainHeight?.readFreshTip?.(rec.protocol.signal);
        assertBoundPayment();
        if (!tip) throw protocolError("internal_error", "Fresh chain height unavailable");
        // 网络读取在额度租约之外。进入提交边界后重读配置和快照，任一读数已到期即停止。
        return async (): Promise<BuiltPayment> => {
          const freshTrusted = await this.resolveTrustedPublisherPublicKey(session.networkIdentity.bsvNetwork, rec.origin);
          assertBoundPayment();
          return buildPaymentPlan(normalized.outputs, {
            network: session.networkIdentity.bsvNetwork,
            walletPublicKeyHex: session.ownerPublicKeyHex,
            origin: rec.origin,
            currentHeight: Math.max(tip.height, quoteHeight()),
            ...(freshTrusted ? { trustedPublisherPublicKeyHex: freshTrusted } : {}),
          });
        };
      } : undefined;
      const mapPlan: BmapPlan | undefined = built.interpreterId === "bmap" ? built.plan as BmapPlan : undefined;
      if (mapPlan) rec.mapPublicationPlan = mapPlan;
      const authorHex = session.ownerPublicKeyHex.toLowerCase();
      const scriptOutputs = built.outputs.map(output => ({ amount: output.amount, script: output.scriptHex }));
      assertBoundPayment();
      const preparing = p2pkhService.prepareTransfer({
        payment: {
          ...(mapPlan ? { mapPublication: { data: mapPlan.data, authorPublicKeyHex: authorHex } } : {}),
          paymentId: current.paymentId,
          clientRequestId: params.clientRequestId,
          outputs: scriptOutputs,
          appId: identity.appPublicKeyHex,
          appName: session.origin,
          origin: identity.origin,
          publisherPublicKeyHex: identity.appPublicKeyHex,
        },
      });
      reservation = (this.deps.paymentPreviews ?? new PaymentPreviews()).track(identity.appPublicKeyHex, preparing,
        async id => await p2pkhService.cancelTransfer?.(id) ?? false);
      const preview = await preparing;
      assertBoundPayment();
      const payment = (preview as { payment?: import("@keymaster/contracts").P2pkhConnectPaymentPreview }).payment;
      if (!payment) throw new Error("Connect payment preview is missing its frozen plan");
      current = {
        ...current,
        allocationId: preview.managerAllocationId,
        previewId: preview.previewId,
        feeSatoshis: Number(payment.feeSats),
        changeSatoshis: Number(payment.changeAmountSats),
        activityTotalSats: (() => { try { return (BigInt(payment.businessTotalSats) + BigInt(payment.feeSats)).toString(); } catch { return current.activityTotalSats; } })(),
        updatedAt: Date.now(),
      };
      current = await this.storePayment(repo, current);
      assertBoundPayment();
      await this.approvePayment(rec, payment, assertBoundPayment, session, current.key, built, revalidateQuote);
      assertBoundPayment();
      reservation.submit();
      submissionStarted = true;
      const completion = mapPlan ? {
        signMapPublication: async (digestHex: string): Promise<string> => {
          assertBoundPayment();
          const signer = await this.deps.vault.createActiveKeyCrypto();
          try {
            if (signer.getIdentity().publicKeyHex.toLowerCase() !== authorHex) {
              throw protocolError("internal_error", "MAP signer identity mismatch");
            }
            return await signBmapTemplateDigest(mapPlan, digestHex, payment.mapDigest, async (digest) => {
              const result = await signer.signDigest({ digest: digest.buffer as ArrayBuffer, format: "compact" });
              if (result.format !== "compact") throw new Error("Invalid MAP signature format");
              assertBoundPayment();
              return new Uint8Array(result.signature);
            });
          } finally {
            signer.dispose();
          }
        },
        persistSigned: async (txid: string): Promise<void> => {
          assertBoundPayment();
          current = await this.storePayment(repo, {
            ...current, txid, status: "signed_not_dispatched", updatedAt: Date.now(),
          });
          if (current.txid !== txid) throw new Error("Unable to persist the signed payment");
          assertBoundPayment();
        },
      } : undefined;
      const submitted = await p2pkhService.submitTransfer(preview, completion ? { completion } : undefined);
      return this.recordPaymentSubmission(rec, current, submitted);
    } catch (error) {
      let failure: unknown = error;
      if (!submissionStarted && reservation) {
        try { await reservation.release(); }
        catch (releaseError) {
          console.error("Connect payment preview release failed", releaseError);
          failure = new Error("preview_release_failed");
        }
      }
      return this.recordPaymentFailure(rec, current, submissionStarted, failure);
    }
  }

  /**
   * 付款授权（唯一计数位置）：冻结预览金额校验 + 全输出识别 + 双额度判断。
   * 自动或人工同意后，先在同一本地事务写入累计与已计入标记，再允许调用方签名；
   * 任何必要写入失败都不产生签名。策略在等待期间变化时刷新人工确认。
   */
  private async approvePayment(rec: RequestRecord, payment: import("@keymaster/contracts").P2pkhConnectPaymentPreview,
    assertBoundPayment: () => void, session: ConnectSessionRecord, paymentKey: string, built: BuiltPayment,
    revalidateQuote?: () => Promise<() => Promise<BuiltPayment>>): Promise<void> {
    rec.paymentPreview = payment;
    const parseSats = (value: string): bigint => {
      if (!/^(0|[1-9][0-9]*)$/u.test(value)) throw protocolError("internal_error", "Connect payment preview amounts are invalid");
      return BigInt(value);
    };
    const businessTotal = parseSats(payment.businessTotalSats);
    const feeSats = parseSats(payment.feeSats);
    const changeSats = parseSats(payment.changeAmountSats);
    void changeSats;
    const businessOutputs = payment.outputs.filter(output => output.role === "business");
    const businessSum = businessOutputs.reduce((sum, output) => sum + parseSats(output.valueSats), 0n);
    if (businessSum !== businessTotal) throw protocolError("internal_error", "Connect payment preview amounts are inconsistent");
    const actualSpend = businessTotal + feeSats;
    let currentBuilt = built;
    const interpretCtx = () => {
      const quotePlan = currentBuilt.interpreterId === "domain-registration-quote" ? currentBuilt.plan as DomainQuotePlan : undefined;
      return {
        network: session.networkIdentity.bsvNetwork,
        walletPublicKeyHex: session.ownerPublicKeyHex,
        origin: rec.origin,
        ...(quotePlan?.publisherPublicKeyHex ? { trustedPublisherPublicKeyHex: quotePlan.publisherPublicKeyHex } : {}),
      } as const;
    };
    let identification = interpretFrozenPayment(payment, interpretCtx(), currentBuilt);
    const refreshIdentification = () => { identification = interpretFrozenPayment(payment, interpretCtx(), currentBuilt); };
    const quoteTrustChanged = (freshBuilt: BuiltPayment): boolean => {
      if (currentBuilt.interpreterId !== "domain-registration-quote") return false;
      const prev = currentBuilt.plan as DomainQuotePlan;
      const next = freshBuilt.plan as DomainQuotePlan;
      return prev.verified !== next.verified || (prev.publisherPublicKeyHex ?? null) !== (next.publisherPublicKeyHex ?? null);
    };
    const repo = this.deps.storageRepository;
    if (!repo?.getConnectPaymentEntry || !repo.recordApplicationPaymentBudgetSpend || !repo.getApplicationAuthorizationSettings) {
      throw protocolError("internal_error", "Connect payment budget storage is unavailable");
    }
    const getPaymentEntry = repo.getConnectPaymentEntry!;
    const parts = this.authorizationPartsForSession(session);
    const settingsService = this.deps.settings;
    if (!settingsService) throw protocolError("internal_error", "Payment settings unavailable");
    const serial = <T>(fn: () => Promise<T>) => withBudgetLease(settingsService, fn);
    const recordSpend = async (
      effective: EffectiveApplicationAuthorizationSettings,
      entry: { record: ProtocolConnectPaymentRecord; revision: number },
      reset: boolean,
      automatic: boolean,
    ): Promise<void> => {
      const stored = effective.settings;
      const before = BigInt(stored.cumulativeUsedSats);
      const after = reset ? actualSpend : before + actualSpend;
      // 只从原始记录构造下一版本：额度覆盖保持原样（null 跟随不固化），仅更新累计与元数据。
      const nextSettings: ApplicationAuthorizationSettings = {
        ...stored,
        cumulativeUsedSats: after.toString(),
        updatedAt: Date.now(),
      };
      const authorization: ConnectAuthorizationAudit = {
        basis: automatic ? "payment-budget" : reset ? "manual-reset" : "manual",
        settingsRevision: stored.revision + 1,
        globalRevision: effective.globalRevision,
        singleLimitSource: effective.singleLimitSource,
        cumulativeLimitSource: effective.cumulativeLimitSource,
        actualSpendSats: actualSpend.toString(),
        cumulativeBeforeSats: before.toString(),
        cumulativeAfterSats: after.toString(),
        singleLimitSats: effective.singleLimitSats,
        cumulativeLimitSats: effective.cumulativeLimitSats,
        planDigest: payment.planDigest,
        known: identification.identified,
        identified: identification.identified,
        autoEligibleByProtocol: identification.autoEligibleByProtocol,
        hasData: identification.hasData,
        dataPublicationAllowed: effective.autoApproveDataPublication,
        dataPublicationSource: effective.autoApproveDataPublicationSource,
        signing: identification.signing,
      };
      const paymentBudget = budgetFacts(effective);
      const counted: ProtocolConnectPaymentRecord = {
        ...entry.record,
        budgetCounted: true,
        budgetDecision: { authorization, paymentBudget },
        budgetActualSpendSats: actualSpend.toString(),
        approval: automatic ? "automatic" : "manual",
        updatedAt: Date.now(),
      };
      await repo.recordApplicationPaymentBudgetSpend!({
        settings: nextSettings,
        expectedSettingsRevision: stored.revision,
        paymentRecord: counted,
        expectedPaymentRevision: entry.revision,
      });
      rec.authorizationAudit = authorization;
      rec.paymentBudgetFacts = paymentBudget;
    };
    const applyCounted = (record: ProtocolConnectPaymentRecord) => {
      if (!record.budgetDecision) throw protocolError("internal_error", "Missing payment authorization decision");
      rec.authorizationAudit = record.budgetDecision.authorization;
      rec.paymentBudgetFacts = record.budgetDecision.paymentBudget;
      rec.autoApproved = record.approval === "automatic";
    };
    const isConflict = (error: unknown) => (error as { code?: string })?.code === "storage_conflict";
    // 只比较与本决定相关的授权事实；修订号变化本身（无关设置推进）不重复审批。纯付款不纳入数据开关。
    const compositeOf = (effective: EffectiveApplicationAuthorizationSettings) => relevantBudgetFacts(effective, identification.hasData);
    const sameComposite = sameRelevantBudgetFacts;
    const evaluateFor = (effective: EffectiveApplicationAuthorizationSettings) => evaluatePaymentBudget({
      actualSpendSats: actualSpend,
      singleLimitSats: parseSats(effective.singleLimitSats),
      cumulativeLimitSats: parseSats(effective.cumulativeLimitSats),
      cumulativeUsedSats: parseSats(effective.settings.cumulativeUsedSats),
      identified: identification.identified,
      autoEligibleByProtocol: identification.autoEligibleByProtocol,
      hasData: identification.hasData,
      dataPublicationAllowed: effective.autoApproveDataPublication,
    });
    const budgetFacts = (effective: EffectiveApplicationAuthorizationSettings): ConnectPaymentBudgetFacts => {
      const evaluation = evaluateFor(effective);
      const used = BigInt(effective.settings.cumulativeUsedSats);
      return {
        actualSpendSats: actualSpend.toString(),
        businessTotalSats: businessTotal.toString(),
        feeSats: feeSats.toString(),
        changeSats: changeSats.toString(),
        singleLimitSats: effective.singleLimitSats,
        cumulativeLimitSats: effective.cumulativeLimitSats,
        cumulativeBeforeSats: used.toString(),
        cumulativeAfterApproveSats: (used + actualSpend).toString(),
        cumulativeAfterResetSats: actualSpend.toString(),
        overSingle: evaluation.overSingle,
        overCumulative: evaluation.overCumulative,
        allowReset: evaluation.allowReset,
        identified: identification.identified,
        autoEligibleByProtocol: identification.autoEligibleByProtocol,
        hasData: identification.hasData,
        dataPublicationAllowed: effective.autoApproveDataPublication,
        dataPublicationSource: effective.autoApproveDataPublicationSource,
        signing: identification.signing,
        manualReasons: [
          ...(evaluation.dataPublicationBlocked ? ["data-switch-off"] : []),
          ...(!identification.identified ? ["unidentified"] : !identification.autoEligibleByProtocol ? ["protocol-manual"] : []),
          ...(evaluation.overSingle ? ["over-single"] : []),
          ...(evaluation.overCumulative ? ["over-cumulative"] : []),
        ],
        known: identification.identified,
        unknownReasons: identification.unknownReasons,
        ...(identification.summaryKind ? { summaryKind: identification.summaryKind } : {}),
        businessType: identification.businessType,
        ...(identification.mapData ? { mapPublication: identification.mapData } : {}),
        ...(identification.domainQuote ? { domainQuote: identification.domainQuote } : {}),
        ...(identification.domainOrder ? { domainOrder: identification.domainOrder } : {}),
        settingsRevision: effective.settings.revision,
        globalRevision: effective.globalRevision,
        singleLimitSource: effective.singleLimitSource,
        cumulativeLimitSource: effective.cumulativeLimitSource,
      };
    };
    let chosen: ConnectApprovalDecision | undefined;
    let displayed: ReturnType<typeof compositeOf> | undefined;
    // 本付款一旦进入人工审批就不再回到自动分支：失效重审只能再人工确认。
    let manualReviewStarted = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      assertBoundPayment();
      let effective = await this.loadEffectiveAuthorizationSettings(parts);
      assertBoundPayment();
      let entry = await getPaymentEntry(paymentKey);
      if (!entry) throw protocolError("internal_error", "Connect payment record is missing");
      if (entry.record.budgetCounted) {
        applyCounted(entry.record);
        return;
      }
      if (chosen === undefined && shouldAutoApprove(manualReviewStarted, evaluateFor(effective).canAuto)) {
        const checkQuote = await revalidateQuote?.();
        // 自动记账在串行边界内复读两层状态后判定；全局变化使不再自动时转人工。
        const outcome = await serial(async (): Promise<
          | { kind: "recorded" }
          | { kind: "counted"; record: ProtocolConnectPaymentRecord }
          | { kind: "manual"; effective: EffectiveApplicationAuthorizationSettings }
          | { kind: "stale-trust"; built: BuiltPayment }
          | { kind: "conflict" }
        > => {
          const fresh = await this.loadEffectiveAuthorizationSettings(parts);
          assertBoundPayment();
          const freshEntry = await getPaymentEntry(paymentKey);
          if (!freshEntry) throw protocolError("internal_error", "Connect payment record is missing");
          if (freshEntry.record.budgetCounted) return { kind: "counted", record: freshEntry.record };
          if (checkQuote) {
            const freshBuilt = await checkQuote();
            if (quoteTrustChanged(freshBuilt)) return { kind: "stale-trust", built: freshBuilt };
          }
          if (!evaluateFor(fresh).canAuto) return { kind: "manual", effective: fresh };
          await recordSpend(fresh, freshEntry, false, true);
          return { kind: "recorded" };
        }).catch((error: unknown) => {
          if (isConflict(error)) return { kind: "conflict" } as const;
          throw error;
        });
        if (outcome.kind === "recorded") {
          rec.autoApproved = true;
          assertBoundPayment();
          return;
        }
        if (outcome.kind === "counted") {
          applyCounted(outcome.record);
          return;
        }
        if (outcome.kind === "stale-trust") {
          currentBuilt = outcome.built;
          refreshIdentification();
          continue;
        }
        if (outcome.kind === "manual") {
          effective = outcome.effective;
        } else {
          continue;
        }
      }
      if (chosen === undefined) {
        rec.paymentBudgetFacts = budgetFacts(effective);
        displayed = compositeOf(effective);
        manualReviewStarted = true;
        chosen = await this.askForExecutionApproval(rec);
        assertBoundPayment();
        continue;
      }
      const checkQuote = await revalidateQuote?.();
      // 人工决定记账同样在串行边界内复读：展示版本变化则废弃旧决定重新展示。
      const outcome = await serial(async (): Promise<
        | { kind: "recorded" }
        | { kind: "counted"; record: ProtocolConnectPaymentRecord }
        | { kind: "stale" }
        | { kind: "stale-trust"; built: BuiltPayment }
        | { kind: "conflict" }
      > => {
        const fresh = await this.loadEffectiveAuthorizationSettings(parts);
        assertBoundPayment();
        const freshEntry = await getPaymentEntry(paymentKey);
        if (!freshEntry) throw protocolError("internal_error", "Connect payment record is missing");
        if (freshEntry.record.budgetCounted) return { kind: "counted", record: freshEntry.record };
        if (!displayed || !sameComposite(compositeOf(fresh), displayed)) return { kind: "stale" };
        if (checkQuote) {
          const freshBuilt = await checkQuote();
          if (quoteTrustChanged(freshBuilt)) return { kind: "stale-trust", built: freshBuilt };
        }
        await recordSpend(fresh, freshEntry, chosen === "approve-reset-cumulative", false);
        return { kind: "recorded" };
      }).catch((error: unknown) => {
        if (isConflict(error)) return { kind: "conflict" } as const;
        throw error;
      });
      if (outcome.kind === "recorded") {
        rec.autoApproved = false;
        assertBoundPayment();
        return;
      }
      if (outcome.kind === "counted") {
        applyCounted(outcome.record);
        return;
      }
      if (outcome.kind === "stale-trust") {
        currentBuilt = outcome.built;
        refreshIdentification();
        chosen = undefined;
        continue;
      }
      if (outcome.kind === "stale") {
        chosen = undefined;
        continue;
      }
    }
    throw protocolError("internal_error", "Connect payment budget recording conflict");
  }

  private async askForExecutionApproval(rec: RequestRecord, onApproved?: (decision: ConnectApprovalDecision) => void): Promise<ConnectApprovalDecision> {
    this.receiver.assertCurrent(rec.protocol);
    rec.autoApproved = false;
    const ask = () => new Promise<ConnectApprovalDecision | "reject">(resolve => {
      rec.paymentApproval = approved => {
        if (approved !== "reject") onApproved?.(approved);
        resolve(approved);
      };
      this.setRecordPhase(rec.recordId, "confirming");
      const timeout = this.resolveConfirmTimeoutSnapshot(rec.origin);
      this.startConfirmTimeout(rec.recordId, timeout.initialSeconds, timeout.startedFromFallback);
      this.emit(); this.emitFeed();
    });
    const decision = await (rec.executionLease ? rec.executionLease.waitForUser(ask) : ask());
    if (decision === "reject") throw protocolError("user_rejected", "Operation was not approved");
    this.setRecordPhase(rec.recordId, "executing");
    return decision;
  }

  private async executeChainHeight(rec: RequestRecord): Promise<MethodResult<"chain.get_height">> {
    const session = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    this.assertSessionOwnerIsActive(session);
    const snapshot = this.deps.chainHeight?.get();
    if (!snapshot?.available || snapshot.network !== session.networkIdentity.bsvNetwork) {
      throw protocolError("internal_error", "Chain height has not been synchronized yet");
    }
    return { height: snapshot.height, blockHash: snapshot.blockHash };
  }

  private async withChain<T>(rec: RequestRecord, run: (woc: import("@keymaster/contracts").WocService,
    opts: import("@keymaster/contracts").WocRequestOptions, session: ConnectSessionRecord) => Promise<T>): Promise<T> {
    const session = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    const woc = this.deps.getChain?.();
    if (!woc || !sameNetworkIdentity(woc.identity, session.networkIdentity)) throw protocolError("internal_error", "Chain service unavailable");
    const result = await run(woc, { priority: "interactive", signal: rec.protocol.signal }, session);
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    this.assertSessionOwnerIsActive(session);
    return result;
  }

  private executeChainTransaction(rec: RequestRecord): Promise<ConnectPublic.ChainTransactionResult> {
    return this.withChain(rec, async (woc, opts) => {
      const { txid, observedRawTxHex } = rec.params as MethodParams<"chain.get_transaction">;
      const result = await woc.getChainTransaction(txid, opts);
      if (result.state !== "not_observed" || !observedRawTxHex) return result;
      const observed = Transaction.fromHex(observedRawTxHex);
      if (observed.id("hex") !== txid) throw protocolError("invalid_request", "Observed transaction does not match txid");
      const inputs = observed.inputs.map(input => ({ txid: input.sourceTXID!, vout: input.sourceOutputIndex }));
      for (let offset = 0; offset < inputs.length; offset += 20) {
        const evidence = await woc.getSpentOutputs(inputs.slice(offset, offset + 20), opts);
        if (evidence.some(row => row.spender?.status === "confirmed" && row.spender.txid !== txid)) return { state: "invalid" };
      }
      return result;
    });
  }

  private executeChainBroadcast(rec: RequestRecord): Promise<ConnectPublic.ChainBroadcastResult> {
    return this.withChain(rec, async (_woc, opts, session) => {
      const { rawTxHex } = rec.params as MethodParams<"chain.broadcast">;
      const tx = Transaction.fromHex(rawTxHex);
      if (tx.toHex() !== rawTxHex || !tx.inputs.length || !tx.outputs.length) throw protocolError("invalid_request", "Invalid transaction bytes");
      const txid = tx.id("hex");
      const broadcast = this.deps.getChainBroadcast?.();
      if (!broadcast) throw protocolError("internal_error", "Chain broadcast unavailable");
      const submit = async (signal: AbortSignal) => {
        await this.requireConnectSession(rec, rec.walletPublicKeyHex);
        this.assertSessionOwnerIsActive(session);
        signal.throwIfAborted();
        return broadcast.broadcast(session.networkIdentity.bsvNetwork, rawTxHex, { signal });
      };
      try {
        if (!this.deps.runChainBroadcast) throw new Error("Chain broadcast authority unavailable");
        await this.deps.runChainBroadcast(opts.signal, submit);
        return { state: "accepted", txid };
      } catch (error) {
        const code = (error as { code?: string }).code;
        traceDev("keymaster.connect", "chain.broadcast.failed", () => ({ txid, code }));
        return { state: code === "woc-tx-rejected" ? "rejected" : "unknown", txid };
      }
    });
  }

  private async executeApplicationKey(rec: RequestRecord): Promise<{ publicKeyHex: string }> {
    const session = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    this.receiver.assertCurrent(rec.protocol);
    const { purpose } = rec.params as MethodParams<"application.key">;
    return { publicKeyHex: applicationPublicKey(purpose, session.ownerPublicKeyHex) };
  }

  private async executeApplicationMessage(rec: RequestRecord): Promise<ConnectPublic.MethodResult<"application.sign_message">> {
    const { purpose, message } = rec.params as MethodParams<"application.sign_message">;
    const session = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    const digest = applicationMessageDigest(purpose, new Uint8Array(message.bytes));
    rec.approvalSummary = `应用密钥用途 ${purpose}，签署 ${message.bytes.byteLength} 字节消息，签名摘要 ${bytesToHex(digest)}。`;
    await this.askForExecutionApproval(rec);
    const [signature] = await this.signApplicationDigests(rec, session, purpose, [Uint8Array.from(digest).buffer], "compact");
    return { publicKeyHex: applicationPublicKey(purpose, session.ownerPublicKeyHex), signature: { $type: "binary", bytes: signature! } };
  }

  private async signApplicationDigests(rec: RequestRecord, session: ConnectSessionRecord, purpose: string, digests: ArrayBuffer[], format: "der" | "compact") {
    const current = await this.requireConnectSession(rec, rec.walletPublicKeyHex);
    this.assertWalletRunCurrent(rec);
    this.receiver.assertCurrent(rec.protocol);
    this.assertSessionOwnerIsActive(session);
    const signer = await this.deps.vault.createActiveKeyCrypto();
    try {
      if (!signer.signApplicationDigests || signer.getIdentity().publicKeyHex !== session.ownerPublicKeyHex) {
        throw protocolError("internal_error", "Application key signer unavailable");
      }
      // 归属只取已验证会话的 App 公钥（不接受请求参数自报），供签名记录随 App 删除。
      const signatures = await signer.signApplicationDigests(purpose, digests, format, current.appPublicKeyHex);
      this.receiver.assertCurrent(rec.protocol);
      return signatures;
    } finally {
      signer.dispose();
    }
  }

  private executeApplicationPayment(rec: RequestRecord): Promise<{ rawTxHex: string }> {
    return this.withChain(rec, async (woc, opts, session) => {
      const params = rec.params as MethodParams<"application.sign_payment">;
      const plan = await planApplicationPayment(params, session.networkIdentity, woc, opts);
      rec.approvalSummary = `应用密钥用途 ${params.purpose}，收款地址 ${params.address}，金额 ${plan.amount} 聪，矿工费 ${params.feeSatoshis} 聪，${params.inputs.length} 个输入。`;
      await this.askForExecutionApproval(rec);
      return plan.finish(await this.signApplicationDigests(rec, session, params.purpose, plan.digests, "der"));
    });
  }

  private async recordPaymentSubmission(rec: RequestRecord, current: ProtocolConnectPaymentRecord,
    submitted: Awaited<ReturnType<P2pkhProtocolAdapter["submitTransfer"]>>): Promise<PaymentPayResult> {
    const repo = this.deps.storageRepository!;
    const reason = submitted.error ?? submitted.reason ?? "";
    const status: import("@keymaster/contracts").ConnectPaymentStatus =
      submitted.status === "local-confirmed" && submitted.txid
        ? submitted.delivery === "already-known" ? "already_known" : "accepted"
        : submitted.reason === "transaction-rejected" ? "failed"
        : submitted.status === "not-dispatched" && reason === "cancelled"
          ? "not_signed"
          : "unknown";
    const candidateTxid = typeof submitted.txid === "string" && /^[0-9a-f]{64}$/iu.test(submitted.txid) ? submitted.txid.toLowerCase() : undefined;
    current = {
      ...current,
      status,
      ...(candidateTxid ? { txid: candidateTxid } : {}),
      ...(reason ? { reason: reason.slice(0, 256) } : {}),
      updatedAt: Date.now(),
    };
    current = await this.storePayment(repo, current);
    rec.paymentStatus = current.status;
    if (this.isTerminalPhase(rec.phase)) await this.persistFeedCommandFor(rec);
    return paymentResultFromRecord(current);
  }

  private async recordPaymentFailure(rec: RequestRecord, current: ProtocolConnectPaymentRecord, submissionStarted: boolean, error: unknown): Promise<PaymentPayResult> {
    current = {
      ...current,
      status: submissionStarted ? "unknown" : "not_signed",
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 256),
      updatedAt: Date.now(),
    };
    current = await this.storePayment(this.deps.storageRepository!, current);
    if (paymentFailureReason(current.status, current.reason) === "insufficient_balance") rec.failureReason = "insufficient_balance";
    rec.paymentStatus = current.status;
    if (this.isTerminalPhase(rec.phase)) await this.persistFeedCommandFor(rec);
    return paymentResultFromRecord(current);
  }

  /** Runtime transaction outcome lookup plus business CAS; no signing or chain I/O. */
  private async refreshConnectPaymentFromSubmission(rec: RequestRecord, record: ProtocolConnectPaymentRecord): Promise<ProtocolConnectPaymentRecord> {
    const assertAuthorized = async () => {
      const session = await this.requireConnectSession(rec, record.ownerPublicKeyHex);
      this.assertSessionOwnerIsActive(session);
      if (session.appPublicKeyHex !== record.appPublicKeyHex || session.ownerPublicKeyHex.toLowerCase() !== record.ownerPublicKeyHex || session.networkIdentity.bsvNetwork !== record.networkIdentity.bsvNetwork) throw localFailure("session_owner_mismatch", "Connect payment lookup identity changed");
    };
    await assertAuthorized();
    if (["accepted", "already_known", "not_signed", "failed"].includes(record.status)) return record;
    const service = this.currentP2pkhService();
    if (!service?.getPaymentStatus) return record;
    const value = await service.getPaymentStatus({ paymentId: record.paymentId });
    await assertAuthorized();
    const manager = value;
    if (manager.status === "not_found") {
      return record;
    }
    if (manager.status === "pending" && record.txid) throw protocolError("id_conflict", "Signed payment lost its transaction exact");
    if (manager.status === "not_signed" && (record.txid || record.status === "signed_not_dispatched" || record.release)) throw protocolError("id_conflict", "Unsigned release contradicts signed payment facts");
    if ((record.allocationId && manager.allocationId && manager.allocationId !== record.allocationId) || (record.txid && manager.txid && manager.txid !== record.txid.toLowerCase())) throw protocolError("id_conflict", "Payment transaction identity/exact mismatch");
    if (manager.txid && (manager.status === "unknown" || manager.status === "signed_not_dispatched")) {
      const woc = this.deps.getChain?.();
      if (woc && sameNetworkIdentity(woc.identity, record.networkIdentity)) {
        try {
          const opts = { priority: "interactive" as const, signal: rec.abortController?.signal };
          const seen = await woc.getTransactionObservation(manager.txid, opts);
          if (seen.observation && calcTxidFromRawTxHex(await woc.getRawTransaction(manager.txid, opts)) === manager.txid) {
            await assertAuthorized();
            return this.storePayment(this.deps.storageRepository!, {
              ...record, txid: manager.txid, status: "accepted", reason: undefined, updatedAt: Date.now(),
            });
          }
        } catch (error) {
          traceDev("keymaster.connect", "payment.observe.failed", () => ({ txid: manager.txid, error }));
          await assertAuthorized();
        }
      }
    }
    const updated = await this.storePayment(this.deps.storageRepository!, {
      ...record, status: manager.status,
      allocationId: manager.allocationId ?? record.allocationId,
      ...(manager.txid ? { txid: manager.txid } : {}),
      ...(manager.status === "not_signed" ? { reason: "cancelled" } : manager.status === "accepted" ? { reason: undefined } : {}),
      updatedAt: Date.now(),
    });
    await assertAuthorized();
    return updated;
  }

  private async executePaymentStatus(rec: RequestRecord): Promise<PaymentStatusResult> {
    const params = rec.params as PaymentStatusParams;
    const repo = this.deps.storageRepository;
    if (!repo?.getConnectPayment) throw protocolError("internal_error", "Connect payment storage is unavailable");
    const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
    this.assertSessionOwnerIsActive(session);
    if (!session.appPublicKeyHex) throw protocolError("identity_required", "Connect payment status requires a verified app identity");
    const identity = {
      origin: rec.origin,
      ownerPublicKeyHex: session.ownerPublicKeyHex.toLowerCase(),
      network: session.networkIdentity.bsvNetwork,
      appPublicKeyHex: permissionKeyFor(rec.origin,session.appPublicKeyHex),
    };
    let record = await repo.getConnectPayment(paymentRequestKey(identity, params.clientRequestId));
    if (!record
      || record.ownerPublicKeyHex !== identity.ownerPublicKeyHex
      || record.networkIdentity.bsvNetwork !== identity.network
      || record.appPublicKeyHex !== identity.appPublicKeyHex) {
      throw protocolError("payment_not_found", "Connect payment was not found for this identity");
    }
    if (this.currentP2pkhService()?.getPaymentStatus) {
      // Production reads caller-owned Worker transaction outcomes, not allocation state.
      // No txid is needed: paymentId locates the original allocation/outbox.
      return paymentResultFromRecord(await this.refreshConnectPaymentFromSubmission(rec, record));
    }
    // Legacy adapters without transaction lookup retain their read-only observation
    // compatibility. Production must never fall back here after lookup failure.
    // If the protocol write lost its txid, recover the exact bytes from the
    // Vault journal by paymentId. The exact is persisted before broadcast, so
    // a chain-accepted payment is still discoverable.
    void record;
    // Chain-observation reconciliation: a crash after broadcast but before
    // the terminal protocol write leaves a pending/unknown record with a
    // canonical txid. Only a trusted raw transaction with the same canonical
    // txid upgrades it; absent/unavailable observations never downgrade.
    if ((record.status === "pending" || record.status === "unknown" || record.status === "signed_not_dispatched")
      && record.txid && this.currentP2pkhService()?.getRawTransaction) {
      try {
        const raw = await this.currentP2pkhService()!.getRawTransaction!(record.txid);
        if (calcTxidFromRawTxHex(raw).toLowerCase() === record.txid.toLowerCase()) {
          record = await this.storePayment(repo, { ...record, status: "accepted" as const, updatedAt: Date.now() });
        }
      } catch {
        // Not observed yet (or WoC unavailable): keep the existing state.
      }
    }
    return paymentResultFromRecord(record);
  }

  /* ============== payment.channel.register / p2pkh.transfer 已移除 ============== */

  private async legacyPaymentOwner(session: ConnectSessionRecord): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session.origin)));
    return "connect." + Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
  }

  /* ============== feepool.prepare ============== */

  private async executeFeepoolPrepareAndFinalize(rec: RequestRecord): Promise<void> {
    const params = rec.params as FeepoolPrepareParams;
    if (!this.deps.storageRepository) {
      rec.phase = "failed";
      rec.errorCode = "user_rejected";
      rec.errorMessage = "User rejected";
      rec.failureReason = "fee_pool_db_unavailable";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, "user_rejected", "User rejected");
      return;
    }
    try {
      // 施工单 2026-06-28 002 硬切换：feepool 走 session 绑定 owner；
      // poolKey 补 ownerPublicKeyHex 维度（不再仅按 origin + counterparty）。
      const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
      const ownerPublicKeyHex = session.ownerPublicKeyHex;
      // Validate the original Connect owner before protocol processing.
      this.assertSessionOwnerIsActive(session);
      const publicAssetId = params.assetId ?? (session.networkIdentity.bsvNetwork === "test" ? "bsv-testnet" : "bsv-mainnet");
      const internalAssetId = toInternalP2pkhAssetId(publicAssetId);
      // 施工单 2026-09-18 001：池 key 带上资产维度；mainnet 保持旧 3 段
      // key 形状（不迁移历史池），testnet 追加 `::bsv-testnet`。
      const poolKey = feePoolKeyFor(
        rec.origin,
        ownerPublicKeyHex,
        params.counterpartyPublicKeyHex,
        publicAssetId
      );
      const prior = await this.deps.storageRepository.getFeePool(poolKey);
      // 旧记录没有 assetId 字段，按 mainnet 归一化后再比较。
      const priorAssetId =
        (prior as { assetId?: P2pkhTransferAssetId } | null)?.assetId ?? "bsv-mainnet";
      if (prior && priorAssetId !== publicAssetId) {
        throw localFailure(
          "internal_error",
          "fee pool record assetId does not match the requested asset"
        );
      }
      const originSettings = await this.getOriginSettingsCached(rec.origin);

      let action: ProtocolFeePoolAction;
      let nextServerAmount: number;
      if (!prior) {
        action = "create";
        nextServerAmount = params.amountSatoshis;
      } else if (prior.serverAmount + params.amountSatoshis <= prior.totalAmount) {
        action = "spend";
        nextServerAmount = prior.serverAmount + params.amountSatoshis;
      } else {
        action = "close_and_recreate";
        nextServerAmount = params.amountSatoshis;
      }

      // 施工单 2026-06-30 002 硬切换：feepool 走统一 owner runtime
      // resolver；`bootstrap_runtime` / `vault_runtime` 两条来源对外
      // 行为一致，都返回同一份 owner capability。
      const resolution = await this.resolveOwnerRuntime(session);
      const clientPublicKeyHex = resolution.ownerPublicKeyHex;
      const sourceCache=new Map<string,string>();
      const network=publicAssetId==='bsv-testnet'?'test':'main';
      const source=async(txid:string)=>{
        const cached=sourceCache.get(txid);if(cached)return cached;
        const adapter=this.currentP2pkhService();
        if(!adapter?.getRawTransaction)throw new Error('Fee pool previous transaction evidence unavailable');
        const raw=await adapter.getRawTransaction(txid);sourceCache.set(txid,raw);return raw;
      };
      const paymentOwner=await this.legacyPaymentOwner(session);
      const channelId=params.channelId;
      void paymentOwner; void channelId; void session;
      const signTransaction=(stage:'fund'|'state'):FeePoolTransactionSigner=>async rawTxHex=>{
        void stage; void rawTxHex;
        throw new Error("Connect fee-pool signing removed (approval deleted)");
      };
      const operationId = this.nextRecordId();
      const preparedAt = Date.now();
      // 交付给站点的钱包 UTXO（A-Tx 的真实输入）。它们的责任必须先落盘，
      // 再把签名字节交出去（E01）。
      const baseTxInputs: Array<{ txid: string; vout: number; value: number }> = [];

      const priorPoolSnapshot = prior
        ? {
            baseTxid: prior.baseTxid,
            totalAmount: prior.totalAmount,
            serverAmount: prior.serverAmount,
            draftSpendTxHex: prior.draftSpendTxHex
          }
        : null;

      let draftSpendTxHex = "";
      let draftClientSignBytes: Uint8Array = new Uint8Array(0);
      let draftTotalAmount = 0;
      let closeDraftTxHex: string | undefined;
      let closeClientSignBytes: Uint8Array | undefined;
      let baseTxHex: string | undefined;
      let baseTxOutputIndex: number | undefined;

      if (action === "create") {
        const poolAmount = originSettings?.feePoolDefaultFundSatoshis ?? 0;
        if (poolAmount <= 0) {
          throw localFailure("internal_error", "origin feePoolDefaultFundSatoshis not configured");
        }
        if (params.amountSatoshis > poolAmount) {
          throw localFailure(
            "internal_error",
            `amountSatoshis (${params.amountSatoshis}) exceeds pool size (${poolAmount})`
          );
        }
        const baseResp = await this.buildAndMaybeBuildBaseTx(
          prior,
          signTransaction('fund'),
          clientPublicKeyHex,
          params.counterpartyPublicKeyHex,
          poolAmount,
          ownerPublicKeyHex,
          internalAssetId
        );
        sourceCache.set(baseResp.baseTxid,baseResp.baseTxHex);
        baseTxHex = baseResp.baseTxHex;
        baseTxOutputIndex = baseResp.baseTxOutputIndex;
        draftTotalAmount = baseResp.amount;
        baseTxInputs.push(...baseResp.inputs);
        const initialDraft = await sdkBuildInitialDraftSpendTx({
          prevTxId: baseResp.baseTxid,
          totalAmount: draftTotalAmount,
          serverAmount: params.amountSatoshis,
          endHeight: 0,
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          feeRate: 1
        });
        const clientSig = await sdkClientSignInitialSpendTx({
          txHex: initialDraft.txHex,
          totalAmount: draftTotalAmount,
          signTransaction: signTransaction('state'),
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex
        });
        draftSpendTxHex = initialDraft.txHex;
        draftClientSignBytes = clientSig;
      } else if (action === "spend") {
        if (!prior) throw localFailure("internal_error", "prior missing for spend");
        const loaded = await sdkLoadDraftSpendTx({
          prevDraftHex: prior.draftSpendTxHex,
          locktime: undefined,
          sequenceNumber: 0xfffffffe,
          serverAmount: nextServerAmount,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          targetAmount: prior.totalAmount
        });
        const clientSig = await sdkClientSignUpdatedSpendTx({
          txHex: loaded.txHex,
          sourceSatoshis: prior.totalAmount,
          signTransaction: signTransaction('state'),
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex
        });
        draftSpendTxHex = loaded.txHex;
        draftClientSignBytes = clientSig;
        draftTotalAmount = prior.totalAmount;
      } else {
        if (!prior) throw localFailure("internal_error", "prior missing for close_and_recreate");
        const newPoolAmount = originSettings?.feePoolDefaultFundSatoshis ?? 0;
        if (newPoolAmount <= 0) {
          throw localFailure("internal_error", "origin feePoolDefaultFundSatoshis not configured");
        }
        if (params.amountSatoshis > newPoolAmount) {
          throw localFailure(
            "internal_error",
            `amountSatoshis (${params.amountSatoshis}) exceeds new pool size (${newPoolAmount})`
          );
        }
        const closeLoaded = await sdkLoadDraftSpendTx({
          prevDraftHex: prior.draftSpendTxHex,
          locktime: FINAL_LOCKTIME,
          sequenceNumber: 0xffffffff,
          serverAmount: prior.serverAmount,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          targetAmount: prior.totalAmount
        });
        const closeClientSig = await sdkClientSignUpdatedSpendTx({
          txHex: closeLoaded.txHex,
          sourceSatoshis: prior.totalAmount,
          signTransaction: signTransaction('state'),
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex
        });
        closeDraftTxHex = closeLoaded.txHex;
        closeClientSignBytes = closeClientSig;
        const baseResp = await this.buildAndMaybeBuildBaseTx(
          prior,
          signTransaction('fund'),
          clientPublicKeyHex,
          params.counterpartyPublicKeyHex,
          newPoolAmount,
          ownerPublicKeyHex,
          internalAssetId
        );
        sourceCache.set(baseResp.baseTxid,baseResp.baseTxHex);
        baseTxHex = baseResp.baseTxHex;
        baseTxOutputIndex = baseResp.baseTxOutputIndex;
        draftTotalAmount = baseResp.amount;
        baseTxInputs.push(...baseResp.inputs);
        const newInitialDraft = await sdkBuildInitialDraftSpendTx({
          prevTxId: baseResp.baseTxid,
          totalAmount: draftTotalAmount,
          serverAmount: params.amountSatoshis,
          endHeight: 0,
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          feeRate: 1
        });
        const newClientSig = await sdkClientSignInitialSpendTx({
          txHex: newInitialDraft.txHex,
          totalAmount: draftTotalAmount,
          signTransaction: signTransaction('state'),
          clientPublicKeyHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex
        });
        draftSpendTxHex = newInitialDraft.txHex;
        draftClientSignBytes = newClientSig;
      }

      // 关键（施工单 2026-06-28 002 硬切换）：pending op 必须绑定
      // walletPublicKeyHex + ownerPublicKeyHex。commit 阶段按 origin +
      // walletPublicKeyHex + ownerPublicKeyHex + counterpartyPublicKeyHex
      // 四元组校验 op，禁止跨 session / 跨 owner 复用 operationId。
      this.pendingOps.set(operationId, {
        operationId,
        channelId: params.channelId,
        origin: rec.origin,
        walletPublicKeyHex: rec.walletPublicKeyHex,
        ownerPublicKeyHex,
        counterpartyPublicKeyHex: params.counterpartyPublicKeyHex,
        assetId: publicAssetId,
        action,
        preparedAt,
        baseTxHex,
        baseTxOutputIndex,
        draftSpendTxHex,
        draftClientSignBytes,
        draftTotalAmount,
        amountSatoshis: params.amountSatoshis,
        nextServerAmount,
        closeDraftTxHex,
        closeClientSignBytes,
        priorPool: prior
      });

      const card = this.feedCommands.find((c) => c.id === rec.recordId);
      if (card) {
        card.action = action;
        card.operationId = operationId;
        card.counterpartyPublicKeyHex = params.counterpartyPublicKeyHex;
        card.amountSatoshis = params.amountSatoshis;
        card.assetId = publicAssetId;
        card.updatedAt = Date.now();
      }

      // E01：签名字节交给站点之前，先把「可能已外露」的责任落盘。写失败
      // 必须拒绝交付（站点收不到签名原文）；落盘后、回复前崩溃时保守留责。
      await this.recordFeePoolDeliveries({
        operationId,
        origin: rec.origin,
        ownerPublicKeyHex,
        counterpartyPublicKeyHex: params.counterpartyPublicKeyHex,
        assetId: publicAssetId,
        channelId: params.channelId,
        sessionId: session.sessionId,
        action,
        baseTxHex,
        baseTxInputs,
        draftSpendTxHex,
        draftClientSignBytes,
        closeDraftTxHex,
        closeClientSignBytes,
        source,
      });

      const result: FeepoolPrepareResult = {
        operationId,
        action,
        assetId: publicAssetId,
        counterpartyPublicKeyHex: params.counterpartyPublicKeyHex,
        amountSatoshis: params.amountSatoshis,
        draftSpendTxHex,
        draftClientSignBytes: bytesToBinaryField(draftClientSignBytes),
        priorPoolRecord: priorPoolSnapshot
      };
      if (action === "create" || action === "close_and_recreate") {
        result.baseTxHex = baseTxHex;
        result.baseTxOutputIndex = baseTxOutputIndex;
      }
      if (action === "close_and_recreate" && closeDraftTxHex) {
        result.closeDraftTxHex = closeDraftTxHex;
        if (closeClientSignBytes) {
          result.closeClientSignBytes = bytesToBinaryField(closeClientSignBytes);
        }
      }

      rec.phase = "approved";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyResultToRec(rec, result);
    } catch (err) {
      let reason: ProtocolFailureReason = "internal_error";
      if (err && typeof err === "object" && "localReason" in err) {
        reason = (err as { localReason?: unknown }).localReason as ProtocolFailureReason ?? "internal_error";
      }
      rec.phase = "failed";
      rec.errorCode = "user_rejected";
      rec.errorMessage = "User rejected";
      rec.failureReason = reason;
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, "user_rejected", "User rejected");
    }
  }

  /**
   * E03/E04：可信观察结算。
   *
   * 只有当链上能取到**同一笔** exact 交易原文时，才把该交付责任标记为已
   * 结算。站点承诺、404、session 结束、popup 关闭都不是证据；观察不到就
   * 继续保留责任。
   */
  private async settleObservedFeePoolDeliveries(origin: string): Promise<void> {
    const repository = this.deps.storageRepository;
    if (!repository) return;
    const p2pkhService = this.currentP2pkhService();
    if (!p2pkhService?.getRawTransaction) return;
    const records = await repository.listFeePoolDeliveriesByOrigin(origin);
    for (const record of records) {
      if (record.settledTxid) continue;
      if (record.kind !== "base-transaction") continue;
      let txid: string;
      try {
        txid = calcTxidFromRawTxHex(record.rawTxHex);
      } catch {
        continue;
      }
      const network = record.assetId === "bsv-testnet" ? "test" : "main";
      let observed: string | null = null;
      try {
        observed = await p2pkhService.getRawTransaction(txid);
      } catch {
        continue;
      }
      if (!observed) continue;
      // 观察到的必须是同一笔 exact 交易：txid 相同还不够，字节也要相同。
      let observedTxid: string;
      try {
        observedTxid = calcTxidFromRawTxHex(observed);
      } catch {
        continue;
      }
      if (observedTxid !== txid) continue;
      await repository.settleFeePoolDelivery(record.id, txid, Date.now());
    }
  }

  /* ============== feepool base tx helper ============== */

  /**
   * E01：把本次「交给站点的签名」写成持久责任。
   *
   * - `base-transaction`：完整签名的 A-Tx。站点可以在钱包之外广播它，
   *   因此钱包未派发不能证明它没被广播；责任保留到可信观察结算。
   * - `state-signature`：部分签名的 B-Tx 草稿。对方还能补齐并花费，
   *   责任同样保留。
   *
   * 每份原文按**它自己的**输入登记：旧 close 草稿花的是旧池，不能记成
   * 新池的输出点。输入的金额来自该输入的前序交易原文（可信 source bytes），
   * 不是调用方的自报值。
   *
   * 记录与 popup 会话无关：`operationId` 失效不消灭资金责任。
   * 写失败必须让调用方拒绝交付（这里抛错）。
   */
  private async recordFeePoolDeliveries(input: {
    operationId: string;
    origin: string;
    ownerPublicKeyHex: string;
    counterpartyPublicKeyHex: string;
    assetId: P2pkhTransferAssetId;
    channelId: string;
    sessionId: string;
    action: ProtocolFeePoolAction;
    baseTxHex: string | undefined;
    baseTxInputs: Array<{ txid: string; vout: number; value: number }>;
    draftSpendTxHex: string;
    draftClientSignBytes: Uint8Array;
    closeDraftTxHex: string | undefined;
    closeClientSignBytes: Uint8Array | undefined;
    source?: (txid: string) => Promise<string>;
  }): Promise<void> {
    const repository = this.deps.storageRepository;
    if (!repository) throw localFailure("internal_error", "fee pool delivery ledger unavailable");
    const now = Date.now();
    const common = {
      operationId: input.operationId,
      origin: input.origin,
      ownerPublicKeyHex: input.ownerPublicKeyHex,
      counterpartyPublicKeyHex: input.counterpartyPublicKeyHex,
      assetId: input.assetId,
      channelId: input.channelId,
      sessionId: input.sessionId,
      action: input.action,
      createdAt: now,
    };
    /**
     * 解析一份原文真实花费的输入，并用可信前序原文核对每个输入的金额。
     * 拿不到前序原文就拒绝交付：责任必须能定位到真实输入。
     */
    const artifactInputs = async (rawTxHex: string): Promise<Array<{ txid: string; vout: number; value: number; scriptHex: string }>> => {
      const rows: Array<{ txid: string; vout: number; value: number; scriptHex: string }> = [];
      for (const prevout of feePoolInputOutpoints(rawTxHex)) {
        let value = 0;
        let scriptHex = "";
        if (input.source) {
          const raw = await input.source(prevout.txid);
          const outputs = feePoolOutputFacts(raw);
          const output = outputs[prevout.vout];
          if (!output) throw new Error(`Fee pool previous transaction output is missing: ${prevout.txid}:${prevout.vout}`);
          value = output.value;
          scriptHex = output.scriptHex;
        }
        rows.push({ txid: prevout.txid, vout: prevout.vout, value, scriptHex });
      }
      return rows;
    };
    const records: ProtocolFeePoolDeliveryRecord[] = [];
    if (input.baseTxHex) {
      const totalInSatoshis = input.baseTxInputs.reduce((sum, row) => sum + row.value, 0);
      records.push({
        ...common,
        id: `${input.operationId}:base-transaction`,
        kind: "base-transaction",
        rawTxHex: input.baseTxHex,
        inputs: input.baseTxInputs,
        totalInSatoshis,
        reason: "signed base transaction delivered outside the wallet",
      });
    }
    if (input.draftSpendTxHex && input.draftClientSignBytes.length > 0) {
      const related = await artifactInputs(input.draftSpendTxHex);
      records.push({
        ...common,
        id: `${input.operationId}:state-signature`,
        kind: "state-signature",
        rawTxHex: input.draftSpendTxHex,
        signatureHex: bytesToHex(input.draftClientSignBytes),
        inputs: related,
        totalInSatoshis: related.reduce((sum, row) => sum + row.value, 0),
        reason: "partial signature delivered outside the wallet",
      });
    }
    if (input.closeDraftTxHex && input.closeClientSignBytes && input.closeClientSignBytes.length > 0) {
      // 旧 close 草稿花的是**旧池**：按它自己的输入登记。
      const related = await artifactInputs(input.closeDraftTxHex);
      records.push({
        ...common,
        id: `${input.operationId}:close-state-signature`,
        kind: "state-signature",
        rawTxHex: input.closeDraftTxHex,
        signatureHex: bytesToHex(input.closeClientSignBytes),
        inputs: related,
        totalInSatoshis: related.reduce((sum, row) => sum + row.value, 0),
        reason: "partial close signature delivered outside the wallet",
      });
    }
    // Fee-pool signing is unavailable. Never admit a pre-signed wallet
    // transaction through a post-signing allocation/occupation fallback.
    if (records.some(record => record.kind === "base-transaction")) {
      throw new Error("Connect fee-pool signing removed (approval deleted)");
    }
    for (const record of records) {
      const existing = await repository.getFeePoolDelivery(record.id);
      if (existing) {
        // 稳定 ID 已存在时必须检查内容一致，不能无条件跳过：同一责任 ID
        // 出现不同内容说明有东西在改写证据。
        if (existing.rawTxHex !== record.rawTxHex
          || existing.signatureHex !== record.signatureHex
          || JSON.stringify(existing.inputs) !== JSON.stringify(record.inputs)) {
          throw new Error(`Fee pool delivery record ${record.id} already exists with different content`);
        }
        continue;
      }
      await repository.putFeePoolDelivery(record);
    }
  }

  /** Fee-pool funding is unavailable; no business-side wallet selection. */
  private async buildAndMaybeBuildBaseTx(
    prior: ProtocolFeePoolRecord | null,
    signTransaction: FeePoolTransactionSigner,
    clientPublicKeyHex: string,
    serverPublicKeyHex: string,
    poolAmount: number,
    ownerPublicKeyHex: string,
    assetId: "bsv" | "bsvtest"
  ): Promise<{
    baseTxHex: string;
    baseTxOutputIndex: number;
    baseTxid: string;
    amount: number;
    inputs: Array<{ txid: string; vout: number; value: number }>;
  }> {
    // This unavailable signer must fail before reading or selecting wallet
    // UTXOs. Any future implementation must request funding before signing.
    void prior; void signTransaction; void clientPublicKeyHex; void serverPublicKeyHex;
    void poolAmount; void ownerPublicKeyHex; void assetId;
    throw new Error("Connect fee-pool signing removed (approval deleted)");
  }

  /* ============== feepool.commit ============== */

  private async executeFeepoolCommitAndFinalize(rec: RequestRecord): Promise<void> {
    const params = rec.params as FeepoolCommitParams;
    if (!this.deps.storageRepository) {
      rec.phase = "failed";
      rec.errorCode = "user_rejected";
      rec.errorMessage = "User rejected";
      rec.failureReason = "fee_pool_db_unavailable";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, "user_rejected", "User rejected");
      return;
    }
    try {
      // 施工单 2026-06-28 002 硬切换：feepool.commit 必须按 origin +
      // walletPublicKeyHex + ownerPublicKeyHex + counterpartyPublicKeyHex
      // 四元组校验 pending op，禁止跨 session / 跨 owner 复用 operationId。
      const session = await this.requireConnectSession(rec, params.walletPublicKeyHex);
      const op = this.pendingOps.get(params.operationId);
      if (!op) {
        throw localFailure("unknown_operation", "operationId not found in current session");
      }
      if (op.origin !== rec.origin) {
        throw localFailure("cross_origin_operation", "operationId from a different origin");
      }
      if (op.channelId !== params.channelId) throw localFailure("internal_error", "operationId bound to a different payment channel");
      if (op.walletPublicKeyHex !== session.ownerPublicKeyHex) {
        throw localFailure("internal_error", "operationId from a different connect session");
      }
      if (op.ownerPublicKeyHex !== session.ownerPublicKeyHex) {
        throw localFailure("internal_error", "operationId bound to a different owner");
      }
      if (op.counterpartyPublicKeyHex !== params.counterpartyPublicKeyHex) {
        throw localFailure("internal_error", "counterpartyPublicKeyHex mismatch");
      }
      // 施工单 2026-09-18 001：commit 的资产必须与 prepare 一致；缺省
      // `bsv-mainnet`，禁止跨资产复用 operationId。
      const publicAssetId = params.assetId ?? (session.networkIdentity.bsvNetwork === "test" ? "bsv-testnet" : "bsv-mainnet");
      if (op.assetId !== publicAssetId) {
        throw localFailure("internal_error", "operationId bound to a different asset");
      }
      if (params.counterpartySignatures.length === 0) {
        throw localFailure("internal_error", "counterpartySignatures must not be empty");
      }
      const clientPublicKeyHex = session.ownerPublicKeyHex;
      const mainServerSignBytes = binaryFieldsToBytes(params.counterpartySignatures);
      const closeServerSignBytes =
        params.closeCounterpartySignatures && params.closeCounterpartySignatures.length > 0
          ? binaryFieldsToBytes(params.closeCounterpartySignatures)
          : null;

      if (op.action === "create") {
        if (!op.draftSpendTxHex || !op.draftClientSignBytes.length) {
          throw localFailure("internal_error", "create pending op missing draft / client sign");
        }
        const draftValid = await sdkVerifyServerInitialSpendSig({
          txHex: op.draftSpendTxHex,
          totalAmount: op.draftTotalAmount,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          serverSignBytes: mainServerSignBytes
        });
        if (!draftValid) {
          throw localFailure("internal_error", "draft signature verification failed");
        }
      } else if (op.action === "spend") {
        if (!op.draftSpendTxHex || !op.draftClientSignBytes.length || !op.priorPool) {
          throw localFailure("internal_error", "spend pending op missing draft / client sign / priorPool");
        }
        const draftValid = await sdkVerifyServerUpdateSig({
          txHex: op.draftSpendTxHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          serverSignBytes: mainServerSignBytes
        });
        if (!draftValid) {
          throw localFailure("internal_error", "draft update signature verification failed");
        }
      } else {
        if (
          !op.closeDraftTxHex ||
          !op.closeClientSignBytes?.length ||
          !op.draftSpendTxHex ||
          !op.draftClientSignBytes.length
        ) {
          throw localFailure(
            "internal_error",
            "close_and_recreate pending op missing close draft / new draft / client signs"
          );
        }
        if (!closeServerSignBytes) {
          throw localFailure("internal_error", "close_and_recreate requires closeCounterpartySignatures");
        }
        const closeValid = await sdkVerifyServerUpdateSig({
          txHex: op.closeDraftTxHex,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          serverSignBytes: closeServerSignBytes
        });
        if (!closeValid) {
          throw localFailure("internal_error", "close draft signature verification failed");
        }
        const draftValid = await sdkVerifyServerInitialSpendSig({
          txHex: op.draftSpendTxHex,
          totalAmount: op.draftTotalAmount,
          serverPublicKeyHex: params.counterpartyPublicKeyHex,
          clientPublicKeyHex,
          serverSignBytes: mainServerSignBytes
        });
        if (!draftValid) {
          throw localFailure("internal_error", "draft signature verification failed");
        }
      }

      // 施工单 2026-06-28 002 硬切换：poolKey 补 ownerPublicKeyHex 维度。
      // 施工单 2026-09-18 001：testnet 再追加资产后缀（mainnet 保持旧形状）。
      const poolKey = feePoolKeyFor(
        rec.origin,
        session.ownerPublicKeyHex,
        params.counterpartyPublicKeyHex,
        publicAssetId
      );
      let newRecord: ProtocolFeePoolRecord | null = null;
      const draftTxid = await computeTxidFromHex(op.draftSpendTxHex);
      const draftTxHex = op.draftSpendTxHex;
      let closeDraftTxid: string | undefined;

      // E03：commit 时按可信观察结算此前交付的 A-Tx 责任。观察不到就继续
      // 保留；站点没有 commit 不是证据。
      await this.settleObservedFeePoolDeliveries(rec.origin);

      if (op.action === "create" || op.action === "close_and_recreate") {
        const baseTxid = await computeTxidFromHex(op.baseTxHex ?? "");
        newRecord = {
          poolKey,
          origin: rec.origin,
          ownerPublicKeyHex: session.ownerPublicKeyHex,
          counterpartyPublicKeyHex: params.counterpartyPublicKeyHex,
          assetId: publicAssetId,
          baseTxid,
          baseTxHex: op.baseTxHex ?? "",
          totalAmount: op.draftTotalAmount,
          serverAmount: op.nextServerAmount,
          draftSpendTxHex: op.draftSpendTxHex,
          draftClientSignBytes: bytesToBinaryField(op.draftClientSignBytes),
          lastOperationId: op.operationId,
          updatedAt: Date.now()
        };
        await this.deps.storageRepository.putFeePool(newRecord);
      } else if (op.action === "spend" && op.priorPool) {
        const baseTxid = op.priorPool.baseTxid;
        const baseTxHex = op.priorPool.baseTxHex;
        newRecord = {
          poolKey: op.priorPool.poolKey,
          origin: rec.origin,
          ownerPublicKeyHex: session.ownerPublicKeyHex,
          counterpartyPublicKeyHex: params.counterpartyPublicKeyHex,
          assetId: publicAssetId,
          baseTxid,
          baseTxHex,
          totalAmount: op.draftTotalAmount,
          serverAmount: op.nextServerAmount,
          draftSpendTxHex: op.draftSpendTxHex,
          draftClientSignBytes: bytesToBinaryField(op.draftClientSignBytes),
          lastOperationId: op.operationId,
          updatedAt: Date.now()
        };
        await this.deps.storageRepository.putFeePool(newRecord);
      }
      if (op.action === "close_and_recreate" && op.closeDraftTxHex) {
        closeDraftTxid = await computeTxidFromHex(op.closeDraftTxHex);
      }
      this.pendingOps.delete(op.operationId);

      const card = this.feedCommands.find((c) => c.id === rec.recordId);
      if (card) {
        card.action = op.action;
        card.operationId = op.operationId;
        card.assetId = publicAssetId;
        card.updatedAt = Date.now();
      }

      const result: FeepoolCommitResult = {
        operationId: op.operationId,
        action: op.action,
        assetId: publicAssetId,
        draftTxid,
        draftTxHex,
        poolRecord: newRecord,
        closeDraftTxid
      };

      rec.phase = "approved";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyResultToRec(rec, result);
    } catch (err) {
      let reason: ProtocolFailureReason = "internal_error";
      if (err && typeof err === "object" && "localReason" in err) {
        reason = (err as { localReason?: unknown }).localReason as ProtocolFailureReason ?? "internal_error";
      }
      rec.phase = "failed";
      rec.errorCode = "user_rejected";
      rec.errorMessage = "User rejected";
      rec.failureReason = reason;
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      await this.persistFeedCommandFor(rec);
      await this.replyErrorToRec(rec, "user_rejected", "User rejected");
    }
  }

  /* ============== vault / 私钥 helpers ============== */

  // 硬切换 002 收尾：旧 `getActiveKeyHex` / `signWithOwnerKey` /
  // `fetchPublicKeyBytes` 三个 legacy helper 已删除。vault 不再携带
  // 任何 key 域 surrogate id 维度——所有业务方法的 owner 借用都按
  // `vault.createActiveKeyCrypto(publicKeyHex)` 唯一入口走，不存在
  //
  // 路径存在；2026-07-02 硬切换收尾后 `KeyIdentity` / `KeyRef` 不再
  // 直接复用 `resolveOwnerRuntime`
  // 即可。

  /* ============== 发送 ============== */

  private async replyResultToRec(rec: RequestRecord, result: MethodResult): Promise<void> {
    this.assertWalletRunCurrent(rec);
    // 只在宿主适配内部 DTO；协议封包、绑定签发、失效围栏与关联终态归 Receiver。
    let wireResult: unknown = result;
    if (rec.method === "connect.login") {
      const { walletPublicKeyHex: _wallet, ownerPublicKeyHex: _owner, ...identityResult } = result as ConnectLoginResult;
      wireResult = identityResult;
    } else if (rec.method === "connect.logout") wireResult = { revokedAt: (result as ConnectLogoutResult).revokedAt };
    this.receiver.replyResult(rec.protocol, wireResult as ConnectPublic.MethodResult);
    if (rec.method === "connect.login") {
      const snapshot = this.deps.chainHeight?.get();
      if (snapshot) this.postChainHeight(rec.source, rec.origin, rec.networkIdentity, snapshot);
    }
  }

  private async replyErrorToRec(
    rec: RequestRecord,
    code: ProtocolErrorCode,
    errorMessage: string
  ): Promise<void> {
    if (rec.msfileRead && !rec.msfileRead.existing) activeMsfileReads.delete(rec.msfileRead.key);
    // 候选 SDK 新增 authorization_expired；正式依赖升级前向旧 Receiver 类型兼容透传。
    this.receiver.replyError(rec.protocol, { code: code as never, message: errorMessage });
  }

  /** 高度只通过 Receiver 当前有效的绑定送到对应网络的 App。 */
  private postChainHeight(target: Window, origin: string, identity: NetworkIdentity, snapshot: import("@keymaster/contracts").ChainHeightSnapshot): void {
    if (!snapshot.available || snapshot.network !== identity.bsvNetwork) return;
    this.postEventMessage(target, origin, {
      v: PROTOCOL_VERSION, type: "event", event: "chain.height_changed", data: { height: snapshot.height, blockHash: snapshot.blockHash },
    });
  }

  private postEventMessage(target: Window, origin: string, message: ConnectPublic.ProtocolEventPayload): void {
    this.receiver.sendEvent(target, origin, message);
  }

  private postMessage(target: Window, origin: string, message: unknown): void {
    if (this.deps.postResult) {
      this.deps.postResult(target, origin, message);
      return;
    }
    try {
      target.postMessage(message, origin);
    } catch {
    }
  }

  private sendClosingBestEffort(): void {
    // 宿主只决定窗口归属，closing 帧及幂等门禁由协议栈实现。
    const target = this.requestsByRecordId.values().next().value?.source ?? this.getOpener();
    if (target) this.receiver.sendClosing(target);
  }

  private getOpener(): Window | null {
    if (this.deps.resolveOpener) {
      return this.deps.resolveOpener();
    }
    if (typeof window === "undefined") return null;
    return window.opener;
  }

  /**
   * request source 白名单校验。
   *
   * 设计缘由：
   *   - connect mode 沿用旧语义：只接受 `window.opener`；
   *   - appView mode 下真正的 transport peer 是 child app，不是 launcher；
   *   - appView 只允许一条稳定 source：
   *       - 若已绑定 `currentAppClientSource`，只接受该 source；
   *       - 否则**首条合法 child request**按 `appOrigin` 绑定 source
   *         并放行（施工单 2026-06-30 003 硬切换 4.1 + 7.1）。
   *
   * 设计缘由（首条 request 不再只限启动登录）：
   *   - 旧实现要求"首条 request 必须是启动登录"才能绑 source；
   *     这与文档"首条合法 child 协议消息即可成为 child alive 信号"
   *     的表述不一致——其他 connect.* / cipher.* / identity.* 等
   *     业务方法首条到达时会被静默拒绝，request 处理逻辑根本走不到。
   *   - 新实现：首条任意 method 只要 origin + bootstrap 校验通过，
   *     都允许绑定 + 翻 childReady + 进入正常 request 处理。
   *   - 安全兜底：命名窗口 + origin 校验两道闸；appView mode 之外
   *     仍走 connect mode 旧逻辑（opener 白名单）。
   *   - 不再需要 method 维度判断。
   */

  /* ============== 命令流（feed）+ 业务文档 ============== */

  /**
   * 当前 record 的 phase 是否已经走到终态（不可再被 `confirmByUser` /
   * `rejectByUser` 影响，仍可作为历史展示）。
   *
   * 终态集合（与 `ProtocolCommandPhase` 同步）：
   *   approved / rejected / failed / timed_out
   *
   * 旧 `waiting_unlock` / `waiting_confirm` 是 业务文档 历史 schema 上的 alias，
   * 现在新写入只会落到 `waiting_unlock_manual` / `waiting_unlock_auto`；
   * 这里把 `waiting_unlock` / `waiting_confirm` 也视为**中间态**——它们
   * 一定来自旧历史记录，按活请求区展示策略走（它们不可能出现在新写
   * 路径里）。
   */
  private isTerminalPhase(phase: ProtocolCommandPhase | "waiting_unlock" | "waiting_confirm"): boolean {
    return (
      phase === "approved" ||
      phase === "rejected" ||
      phase === "failed" ||
      phase === "timed_out"
    );
  }

  /**
   * 派生展示投影（施工单 2026-06-27 002 硬切换）。
   *
   * 规则：
   *   - 活请求区：未终态 record，按 createdAt asc；createdAt 相同时按
   *     recordId 作次级稳定排序（避免同 createdAt 抖动）。
   *   - 历史区：  终态 record，按 updatedAt desc。
   *   - 拼接顺序：活请求区在前，历史区在后。
   *
   * 入参 `records` 一般来自 `feedCommands` 或"业务文档 历史 + 内存活记录"的
   * 合并结果；本函数只负责按 phase / 时间戳排序，**不**做 id 去重——
   * 调用方负责先按 id 合并（业务文档 + 内存合并时内存覆盖 业务文档）。
   */
  private buildFeedDisplay(records: ProtocolCommandRecord[]): ProtocolCommandRecord[] {
    const live: ProtocolCommandRecord[] = [];
    const history: ProtocolCommandRecord[] = [];
    for (const r of records) {
      if (this.isTerminalPhase(r.phase)) history.push(r);
      else live.push(r);
    }
    live.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    history.sort((a, b) => b.updatedAt - a.updatedAt);
    return [...live, ...history];
  }

  /**
   * 推一条命令到当前 feed。
   *
   * 设计缘由（施工单 2026-06-27 002 硬切换）：
   *   - 旧实现：in-place 覆盖 `feedCommands[idx]`，再整体按 updatedAt
   *     desc 排序。后果：每次状态推进都会让活卡整体跳位（同类 request
   *     "借壳"接管第一格）。
   *   - 新实现：用 `buildFeedDisplay` 派生活请求区 + 历史区投影，活请
   *     求区按 createdAt asc 稳定，活卡相对顺序不被 updatedAt 驱动。
   *
   * 同 `id` 已存在时覆盖；新记录按新建字段插入。
   *
   * 切 origin 时可能携带旧 origin 的 card（如 acceptRequest 阶段尚未
   * 切完）：这里**不**主动过滤，origin 切换收口放在 `acceptRequest` +
   * `loadHistoryForOrigin` 里完成（见 `loadHistoryForOrigin` 中的
   * `currentOriginValue === origin` 守卫）。
   */
  private upsertFeedCommand(record: ProtocolCommandRecord): void {
    const idx = this.feedCommands.findIndex((c) => c.id === record.id);
    if (idx >= 0) {
      this.feedCommands[idx] = record;
    } else {
      this.feedCommands.push(record);
    }
    this.feedCommands = this.buildFeedDisplay(this.feedCommands);
    this.emitFeed();
  }

  /**
   * 把 RequestRecord 投影成 ProtocolCommandRecord，并 upsert。
   *
   * 关键（施工单 2026-06-27 002 反馈修复 + 施工单 2026-06-28 002 硬切换）：
   *   - `walletPublicKeyHex` + `ownerPublicKeyHex` 从 `rec` 字段读取——即 record
   *     创建时快照下来的值，**不**再读 `walletState.snapshot()` / 钱包全局
   *     active key。这样符合 contract `ProtocolCommandRecord.ownerPublicKeyHex`
   *     注释："record 在创建时快照的 owner public key hex"。
   *   - 后续即便用户在 popup 会话里切换 active key，旧卡片的元数据
   *     不会被污染。
   */
  private writeFeedCommandFor(rec: RequestRecord): ProtocolCommandRecord {
    const card = this.makeCommandRecord(rec);
    this.upsertFeedCommand(card);
    return card;
  }

  private async persistFeedCommandFor(rec: RequestRecord): Promise<void> {
    await this.persistRecord(this.writeFeedCommandFor(rec));
  }

  private makeCommandRecord(rec: RequestRecord): ProtocolCommandRecord {
    const isTerminal = this.isTerminalPhase(rec.phase);
    const prev = this.feedCommands.find((c) => c.id === rec.recordId);
    const status =
      rec.phase === "timed_out"
        ? "timed_out"
        : rec.phase === "waiting_unlock_manual"
        ? "waiting_unlock"
        : rec.phase === "waiting_unlock_auto"
        ? "waiting_unlock"
        : rec.phase;
    const decision = isTerminal
      ? rec.phase === "approved"
        ? "approved"
        : rec.phase === "rejected"
        ? "rejected"
        : "failed"
      : "pending";
    return {
      id: rec.recordId,
      ...(rec.applicationKey ? { applicationKey: rec.applicationKey } : {}),
      ...(rec.manualApprovedAt ? { manualApprovedAt: rec.manualApprovedAt } : {}),
      // 活动卡片持有完整预览；终止态（即将落盘的历史）只保留摘要，脚本正文不入普通历史。
      ...(rec.paymentPreview ? (isTerminal
        ? { paymentPreviewSummary: paymentPreviewHistorySummary(rec.paymentPreview) }
        : { paymentPreview: rec.paymentPreview }) : {}),
      ...(rec.paymentStatus ? { paymentStatus: rec.paymentStatus } : {}),
      ...((rec.approvalRevision ?? 0) > 0 ? { approvalRevision: rec.approvalRevision } : {}),
      ...(rec.authorizationAudit ? { authorization: rec.authorizationAudit } : {}),
      ...(rec.paymentBudgetFacts ? { paymentBudget: rec.paymentBudgetFacts } : {}),
      origin: rec.origin,
      requestId: rec.transportRequestId,
      method: rec.method,
      phase: rec.phase,
      decision,
      status,
      textSummary: rec.approvalSummary ?? this.summarizeText(rec.params),
      ...(rec.method === "bitfs.purchase" || rec.method === "bitfs.purchase.open"
        ? { seedHashHex: (rec.params as MethodParams<"bitfs.purchase">).seedHashHex }
        : {}),
      claimsSummary: this.summarizeClaims(rec.params),
      contentType: this.summarizeContentType(rec.params),
      payloadSize: rec.payloadSize ?? this.summarizePayloadSize(rec.params),
      walletPublicKeyHex: rec.walletPublicKeyHex,
      ownerPublicKeyHex: rec.ownerPublicKeyHex,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      finishedAt: rec.finishedAt,
      errorCode: rec.errorCode,
      errorMessage: rec.errorMessage,
      ...(this.summarizeRecipientAddress(rec.params)
        ? { recipientAddress: this.summarizeRecipientAddress(rec.params) }
        : {}),
      ...(this.summarizeAmountSatoshis(rec.params) !== null
        ? { amountSatoshis: this.summarizeAmountSatoshis(rec.params)! }
        : {}),
      ...(this.summarizeAssetId(rec.params) !== null
        ? { assetId: this.summarizeAssetId(rec.params)! }
        : {}),
      ...(this.summarizeCounterpartyPublicKeyHex(rec.params)
        ? { counterpartyPublicKeyHex: this.summarizeCounterpartyPublicKeyHex(rec.params) }
        : {}),
      ...(prev?.action ? { action: prev.action } : {}),
      ...(prev?.operationId ? { operationId: prev.operationId } : {}),
      ...(rec.failureReason !== undefined ? { failureReason: rec.failureReason } : {}),
      // 显式写布尔，避免手动确认路径在重建卡片时把 false 折叠成 undefined。
      autoApproved: rec.autoApproved
    };
  }

  private setRecordPhase(recordId: string, phase: ProtocolCommandPhase): void {
    const rec = this.requestsByRecordId.get(recordId);
    if (!rec) return;
    if (phase === "confirming" && rec.phase !== "confirming") {
      rec.approvalRevision = (rec.approvalRevision ?? 0) + 1;
    }
    rec.phase = phase;
    rec.updatedAt = Date.now();
    this.writeFeedCommandFor(rec);
  }

  /* ============== 应用活动永久记录（报文与负载分离） ============== */

  /** 活动快照只允许 JSON 值；意外的二进制按大小占位，绝不写入正文或编码副本。 */
  private sanitizeActivityMessage(value: unknown): unknown {
    if (value instanceof ArrayBuffer) return { $binaryOmitted: true, size: value.byteLength };
    if (value instanceof Uint8Array) return { $binaryOmitted: true, size: value.byteLength };
    if (Array.isArray(value)) return value.map((item) => this.sanitizeActivityMessage(item));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .map(([key, item]) => [key, this.sanitizeActivityMessage(item)]));
    }
    return value;
  }

  private activitySnapshot(message: Record<string, unknown>): Record<string, unknown> {
    return this.sanitizeActivityMessage(structuredClone(message)) as Record<string, unknown>;
  }

  private activityNewId(prefix: string): string {
    return `${prefix}-${this.deps.generateId?.() ?? crypto.randomUUID()}`;
  }

  private activityNetworkIdentity(value: unknown): NetworkIdentity | undefined {
    if (value === null || typeof value !== "object") return undefined;
    const candidate = value as { bsvNetwork?: unknown; publicKeyHex?: unknown };
    return candidate.bsvNetwork === "main" || candidate.bsvNetwork === "test"
      ? (value as NetworkIdentity)
      : undefined;
  }

  private async queueActivityWrite(sessionId: string, write: () => Promise<void>): Promise<void> {
    const prior = this.activityWriteChains.get(sessionId) ?? Promise.resolve();
    const next = prior.then(write, write);
    this.activityWriteChains.set(sessionId, next);
    try {
      await next;
    } finally {
      if (this.activityWriteChains.get(sessionId) === next) this.activityWriteChains.delete(sessionId);
    }
  }

  private storePayment(repo: NonNullable<ConnectServiceDeps["storageRepository"]>, record: ProtocolConnectPaymentRecord) {
    return storeConnectPaymentRecord(repo, record, async (storage, stored) => {
      if (!stored.activityOperationId) return;
      const op = await storage.getActivityOperation?.(stored.activityOperationId);
      if (!op) return;
      await this.queueActivityWrite(op.sessionId, async () => {
        // 同一付款可由另一会话查询，排队后重读最终落盘状态。
        const latest = await storage.getConnectPayment?.(stored.key) ?? stored;
        if (!await syncPaymentActivityStats(storage, latest)) return;
        const session = this.activitySessions.get(op.sessionId) ?? await storage.getActivitySession?.(op.sessionId);
        this.emitActivityChanged(session ?? undefined, op.id);
      });
    });
  }

  /** 活动记录修订通知（仅标识）：Nowait，宿主侧据此增量刷新详情页，禁止广播正文。 */
  private emitActivityChanged(session: ApplicationActivitySessionRecord | undefined, operationId?: string): void {
    if (!session || !this.deps.onActivityChanged) return;
    try {
      this.deps.onActivityChanged({ applicationKey: session.appPublicKeyHex, sessionId: session.id, operationId });
    } catch { /* 通知失败不影响业务与记录本身 */ }
  }

  /** 创建永久活动会话（主表）并写入内存镜像；ID 独立于 bindingId/authorizationId。 */
  private async createActivitySession(input: {
    origin: string;
    network?: "main" | "test";
    bindingId?: string;
    appPublicKeyHex?: string;
    appName?: string;
    appVersion?: string;
    walletPublicKeyHex?: string;
    status?: ApplicationActivitySessionRecord["status"];
    endedAt?: number;
    endReason?: string;
  }): Promise<ApplicationActivitySessionRecord> {
    const repository = this.deps.storageRepository!;
    const record: ApplicationActivitySessionRecord = {
      id: this.activityNewId("activity-session"),
      origin: input.origin,
      ...(input.network ? { network: input.network } : {}),
      ...(input.bindingId ? { bindingId: input.bindingId } : {}),
      ...(input.appPublicKeyHex ? { appPublicKeyHex: input.appPublicKeyHex } : {}),
      ...(input.appName ? { appName: input.appName } : {}),
      ...(input.appVersion ? { appVersion: input.appVersion } : {}),
      ...(input.walletPublicKeyHex ? { walletPublicKeyHex: input.walletPublicKeyHex } : {}),
      startedAt: Date.now(),
      ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {}),
      status: input.status ?? "establishing",
      ...(input.endReason ? { endReason: input.endReason } : {}),
    };
    await repository.putActivitySession!(record);
    this.activitySessions.set(record.id, record);
    if (record.bindingId) this.activitySessionByBinding.set(record.bindingId, record.id);
    if (record.status === "establishing" || record.status === "connected") this.activityOpenSessions.add(record.id);
    this.emitActivityChanged(record);
    return record;
  }

  /** 回填/结束会话（主表）；已终态会话不覆盖其结束状态与原因。 */
  private async updateActivitySession(id: string, patch: Partial<ApplicationActivitySessionRecord>): Promise<ApplicationActivitySessionRecord | null> {
    const repository = this.deps.storageRepository;
    if (!repository?.putActivitySession) return this.activitySessions.get(id) ?? null;
    const current = this.activitySessions.get(id) ?? (repository.getActivitySession ? await repository.getActivitySession(id) : null);
    if (!current) return null;
    if (current.status === "ended" || current.status === "failed" || current.status === "interrupted") {
      this.activitySessions.set(id, current);
      return current;
    }
    const next: ApplicationActivitySessionRecord = { ...current, ...patch, id: current.id };
    await repository.putActivitySession(next);
    this.emitActivityChanged(next);
    this.activitySessions.set(id, next);
    if (next.bindingId) this.activitySessionByBinding.set(next.bindingId, id);
    if (next.status === "establishing" || next.status === "connected") this.activityOpenSessions.add(id);
    else this.activityOpenSessions.delete(id);
    return next;
  }

  /** 窗口关闭/重置/锁定：结束本服务内全部未结束活动会话（尽力写入，不阻塞生命周期）。 */
  private endOpenActivitySessions(reason: string): void {
    const repository = this.deps.storageRepository;
    if (!repository?.putActivitySession) return;
    const at = Date.now();
    for (const id of [...this.activityOpenSessions]) {
      const session = this.activitySessions.get(id);
      this.activityOpenSessions.delete(id);
      if (session?.bindingId && this.activitySessionByBinding.get(session.bindingId) === id) {
        this.activitySessionByBinding.delete(session.bindingId);
      }
      if (!session) continue;
      const next: ApplicationActivitySessionRecord = { ...session, status: "ended", endedAt: at, endReason: reason };
      this.activitySessions.set(id, next);
      void repository.putActivitySession(next).catch((err) => {
        console.error("[protocol.activity] session end record failed", {
          id, reason, error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /**
   * 解析本次调用所属的永久活动会话：
   * login/launch 新建独立会话（登录本身是第一条操作）；
   * 后续调用按 Receiver bindingId 继承已建连会话（内存映射 → 仓按绑定查）；
   * 锁定后续行等无活动会话但绑定仍有效时，以运行时已验证会话为据新建续行会话。
   */
  private async resolveActivitySession(context: ReceiverRequest): Promise<ApplicationActivitySessionRecord> {
    const repository = this.deps.storageRepository!;
    const network = context.networkIdentity?.bsvNetwork === "main" || context.networkIdentity?.bsvNetwork === "test"
      ? context.networkIdentity.bsvNetwork : undefined;
    if (context.method === "connect.login") {
      return this.createActivitySession({ origin: context.origin, network });
    }
    const bindingId = typeof context.bindingId === "string" && context.bindingId ? context.bindingId : undefined;
    if (bindingId) {
      const mappedId = this.activitySessionByBinding.get(bindingId);
      const mapped = mappedId ? this.activitySessions.get(mappedId) : undefined;
      if (mapped && (mapped.status === "establishing" || mapped.status === "connected")) return mapped;
      const stored = repository.getActivitySessionByBinding ? await repository.getActivitySessionByBinding(bindingId) : null;
      if (stored && (stored.status === "establishing" || stored.status === "connected")) {
        this.activitySessions.set(stored.id, stored);
        this.activitySessionByBinding.set(bindingId, stored.id);
        this.activityOpenSessions.add(stored.id);
        return stored;
      }
      // 绑定仍有效但无打开的活动会话（锁定后续行/服务重启）：以运行时会话已验证身份新建。
      let runtime: ConnectSessionRecord | null = null;
      try {
        runtime = context.networkIdentity ? await this.fetchSessionForBinding(context.networkIdentity, context.origin) : null;
      } catch { runtime = null; }
      return this.createActivitySession({
        origin: context.origin,
        network,
        bindingId,
        status: runtime ? "connected" : "establishing",
        ...(runtime?.appPublicKeyHex ? { appPublicKeyHex: runtime.appPublicKeyHex } : {}),
        ...(runtime?.appDisplay?.name ? { appName: runtime.appDisplay.name } : {}),
        ...(runtime?.ownerPublicKeyHex ? { walletPublicKeyHex: runtime.ownerPublicKeyHex } : {}),
        ...(runtime?.networkIdentity?.bsvNetwork ? { network: runtime.networkIdentity.bsvNetwork } : {}),
      });
    }
    return this.createActivitySession({ origin: context.origin, network });
  }

  /**
   * 接收验证后的请求在授权与执行前先落盘（只存封包报文快照，不含 payload 正文）。
   * 仓不可用时跳过记录（无处可写）；仓可用而写入失败则停止执行并显式报错。
   * 所有调用（含 domain.* 直通路径）直接从永久活动会话取得归属，不再依赖请求对象反查。
   */
  private async recordActivityRequest(context: ReceiverRequest): Promise<boolean> {
    const repository = this.deps.storageRepository;
    if (!repository?.putActivitySession || !repository?.putActivityOperation) return true;
    try {
      const session = await this.resolveActivitySession(context);
      const record: ApplicationActivityOperationRecord = {
        id: this.activityNewId("activity-op"),
        sessionId: session.id,
        kind: "call",
        requestId: context.id,
        method: context.method,
        networkIdentity: context.networkIdentity,
        receivedAt: Date.now(),
        requestMessage: this.activitySnapshot(context.messageSnapshot)
      };
      this.activityByContext.set(context, record.id);
      this.activitySessionByContext.set(context, session.id);
      await repository.putActivityOperation(record);
      this.emitActivityChanged(session, record.id);
      return true;
    } catch (err) {
      console.error("[protocol.activity] request record failed; execution stopped", {
        origin: context.origin,
        method: context.method,
        error: err instanceof Error ? err.message : String(err)
      });
      try { this.receiver.replyError(context, { code: "internal_error", message: "Activity recording unavailable" }); } catch { /* 通道已关闭时无回复目标。 */ }
      return false;
    }
  }

  /**
   * Receiver 实际发出的结果/错误/事件报文回填同一活动记录。
   * 记录失败只留诊断日志，不回滚已发生的业务（结果未知由后续终态合并核实）。
   */
  private handleActivityMessageSent(info: {
    kind: "result" | "event";
    context: ReceiverRequest | null;
    target: unknown;
    origin: string;
    message: Record<string, unknown>;
  }): void {
    // 登录/启动成功签发 bindingId 时同步登记「绑定 → 永久会话」，再进入异步回填：
    // 紧随其后的首条事件（高度推送）按绑定即可解析会话，不因回填的数据库读取等待丢失。
    let sessionId: string | undefined;
    if (info.kind === "result" && info.context &&
      info.context.method === "connect.login" &&
      info.message.ok === true && typeof info.message.bindingId === "string" && info.message.bindingId) {
      sessionId = this.activitySessionByContext.get(info.context);
      if (sessionId) {
        this.activitySessionByBinding.set(info.message.bindingId, sessionId);
        const cached = this.activitySessions.get(sessionId);
        if (cached && (cached.status === "establishing" || cached.status === "connected")) {
          this.activitySessions.set(sessionId, { ...cached, bindingId: info.message.bindingId, status: "connected" });
          this.activityOpenSessions.add(sessionId);
        }
      }
    }
    sessionId ??= info.context ? this.activitySessionByContext.get(info.context) : undefined;
    if (info.kind === "event" && typeof info.message.bindingId === "string" && info.message.bindingId) {
      sessionId ??= this.activitySessionByBinding.get(info.message.bindingId);
    }
    const run = () => this.recordActivitySent(info).catch((err) => {
      console.error("[protocol.activity] sent message record failed", {
        kind: info.kind,
        origin: info.origin,
        error: err instanceof Error ? err.message : String(err)
      });
    });
    if (sessionId) {
      // 同一会话的结果回填、事件记录与结束处理串行执行，避免并发覆盖活动事实。
      void this.queueActivityWrite(sessionId, run);
    } else {
      void run();
    }
  }

  private async recordActivitySent(info: {
    kind: "result" | "event";
    context: ReceiverRequest | null;
    origin: string;
    message: Record<string, unknown>;
  }): Promise<void> {
    const repository = this.deps.storageRepository;
    if (!repository?.putActivityOperation || !repository?.putActivitySession) return;
    const message = info.message;
    if (info.kind === "event") {
      const eventName = typeof message.event === "string" ? message.event : undefined;
      if (eventName !== "channel.message_received" && eventName !== "chain.height_changed") return;
      const bindingId = typeof message.bindingId === "string" && message.bindingId ? message.bindingId : undefined;
      if (!bindingId) return;
      // 事件只发往当前有效绑定；按绑定解析其永久活动会话（不反查请求对象猜归属）。
      let session = this.activitySessions.get(this.activitySessionByBinding.get(bindingId) ?? "");
      if (!session || (session.status !== "establishing" && session.status !== "connected")) {
        const stored = repository.getActivitySessionByBinding ? await repository.getActivitySessionByBinding(bindingId) : null;
        session = stored && (stored.status === "establishing" || stored.status === "connected") ? stored : undefined;
        if (session) {
          this.activitySessions.set(session.id, session);
          this.activitySessionByBinding.set(bindingId, session.id);
          this.activityOpenSessions.add(session.id);
        }
      }
      if (!session) return;
      const eventOpId = this.activityNewId("activity-event");
      await repository.putActivityOperation({
        id: eventOpId,
        sessionId: session.id,
        kind: "event",
        method: eventName,
        networkIdentity: this.activityNetworkIdentity(message.networkIdentity),
        receivedAt: Date.now(),
        eventMessage: this.activitySnapshot(message),
        outcome: "succeeded"
      });
      this.emitActivityChanged(session, eventOpId);
      return;
    }
    // 无已验证上下文的结果来自 Receiver 接受阶段拒绝：只记安全上下文与错误码，不挂自报 App。
    if (!info.context) {
      if (message.ok !== false) return;
      const errorCode = (message.error as { code?: unknown } | undefined)?.code;
      const at = Date.now();
      const session = await this.createActivitySession({
        origin: info.origin,
        status: "failed",
        endedAt: at,
        endReason: typeof errorCode === "string" ? errorCode : "receiver_reject",
      });
      const rejectOpId = this.activityNewId("activity-op");
      await repository.putActivityOperation({
        id: rejectOpId,
        sessionId: session.id,
        kind: "call",
        ...(typeof message.id === "string" ? { requestId: message.id } : {}),
        receivedAt: at,
        finishedAt: at,
        resultMessage: this.activitySnapshot(message),
        outcome: "failed",
        facts: { source: "receiver_reject", ...(typeof errorCode === "string" ? { errorCode } : {}) }
      });
      this.emitActivityChanged(session, rejectOpId);
      return;
    }
    const context = info.context;
    const rec = this.requestByContext.get(context);
    const activityId = this.activityByContext.get(context);
    if (!activityId || !repository.getActivityOperation) return;
    const existing = await repository.getActivityOperation(activityId);
    if (!existing) return;
    const errorCode = (message.error as { code?: unknown } | undefined)?.code;
    const outcome: ApplicationActivityOperationRecord["outcome"] = message.ok === true
      ? "succeeded"
      : errorCode === "user_rejected" ? "rejected"
      : typeof errorCode === "string" && errorCode.includes("cancel") ? "canceled"
      : "failed";
    const at = Date.now();
    // 登录/启动完成或失败时回填会话：验证过的 App 身份、钱包与绑定；
    // 未经验证（无发布证明验证结果）的失败登录不归属任何 App。
    const replyBindingId = typeof message.bindingId === "string" && message.bindingId ? message.bindingId : undefined;
    if (context.method === "connect.login") {
      const succeeded = message.ok === true;
      await this.updateActivitySession(existing.sessionId, {
        ...(replyBindingId ? { bindingId: replyBindingId } : {}),
        ...(rec?.verifiedAppPublicKeyHex ? { appPublicKeyHex: rec.verifiedAppPublicKeyHex } : {}),
        ...(rec?.verifiedDisplay?.name ? { appName: rec.verifiedDisplay.name } : {}),
        ...(rec?.verifiedPublication?.appVersion ? { appVersion: rec.verifiedPublication.appVersion } : {}),
        ...(rec?.ownerPublicKeyHex ? { walletPublicKeyHex: rec.ownerPublicKeyHex } : {}),
        ...(context.networkIdentity?.bsvNetwork ? { network: context.networkIdentity.bsvNetwork } : {}),
        ...(succeeded ? { status: "connected" as const } : { status: "failed" as const, endedAt: at, endReason: typeof errorCode === "string" ? errorCode : "login_failed" }),
      });
    } else if (context.method === "connect.logout" && message.ok === true) {
      await this.updateActivitySession(existing.sessionId, { status: "ended", endedAt: at, endReason: "logout" });
    } else {
      // 已验证会话上的后续调用：会话仍在建立中且无绑定（未登录调用）随结果失败收口，
      // 不留可被下次重启误标中断、也不与同源其他窗口串组。
      const session = this.activitySessions.get(existing.sessionId);
      if (session?.status === "establishing" && !session.bindingId && !replyBindingId) {
        await this.updateActivitySession(existing.sessionId, {
          status: "failed", endedAt: at,
          endReason: typeof errorCode === "string" ? errorCode : outcome,
        });
      }
    }
    const facts = { ...(existing.facts ?? {}) };
    // 实际支出/待核实金额不在回执到达时猜测：由终态命令的 paymentStatus 在合并事实时定级。
    await repository.putActivityOperation({
      ...existing,
      resultMessage: this.activitySnapshot(message),
      finishedAt: at,
      outcome,
      facts,
    });
    this.emitActivityChanged(this.activitySessions.get(existing.sessionId), existing.id);
  }

  /** 终态命令记录的决定事实合并进同一活动操作（不覆盖已回填的双向报文）；与同会话结果回填串行。 */
  private async mergeActivityFacts(record: ProtocolCommandRecord): Promise<void> {
    const sessionId = this.requestsByRecordId.get(record.id)?.activitySessionId;
    if (sessionId) {
      return this.queueActivityWrite(sessionId, () => this.mergeActivityFactsNow(record));
    }
    await this.mergeActivityFactsNow(record);
  }

  private async mergeActivityFactsNow(record: ProtocolCommandRecord): Promise<void> {
    const repository = this.deps.storageRepository;
    if (!repository?.putActivityOperation || !repository.getActivityOperation) return;
    const rec = this.requestsByRecordId.get(record.id);
    const activityId = rec?.activityOperationId;
    if (!activityId) return;
    const existing = await repository.getActivityOperation(activityId);
    if (!existing) return;
    const source = record as unknown as Record<string, unknown>;
    const picked = ["phase", "decision", "status", "autoApproved", "manualApprovedAt", "paymentStatus",
      "paymentBudget", "authorization", "approvalRevision", "errorCode", "walletPublicKeyHex",
      "ownerPublicKeyHex", "applicationKey", "amountSatoshis", "assetId"];
    const facts: Record<string, unknown> = { ...(existing.facts ?? {}) };
    for (const key of picked) if (source[key] !== undefined) facts[key] = source[key];
    // 金额三口径分开：实际支出只计有可靠付款结果证明的金额（accepted/already_known）；
    // 广播未知（unknown/signed_not_dispatched）单列待核实；拒绝/取消/未签名/失败均不计。
    // 付款状态后续变化时按当前终态改写（先删旧值再按新状态写），保持幂等。
    delete facts.paymentTotalSats;
    delete facts.paymentPendingSats;
    if (rec?.paymentPreview) {
      const paymentStatus = typeof facts.paymentStatus === "string" ? facts.paymentStatus : undefined;
      try {
        const total = (BigInt(rec.paymentPreview.businessTotalSats) + BigInt(rec.paymentPreview.feeSats)).toString();
        if (paymentStatus === "accepted" || paymentStatus === "already_known") {
          facts.paymentTotalSats = total;
        } else if (paymentStatus === "unknown" || paymentStatus === "signed_not_dispatched") {
          facts.paymentPendingSats = total;
        }
      } catch { /* 金额不可解析时不写支出统计 */ }
      if (rec.paymentPreview.mapDigest || rec.paymentPreview.mapPublication) {
        facts.mapPublication = true;
      }
    }
    await repository.putActivityOperation({
      ...existing,
      facts,
      finishedAt: existing.finishedAt ?? (record.finishedAt || undefined),
    });
    this.emitActivityChanged(this.activitySessions.get(existing.sessionId), existing.id);
    // 已验证 App 身份如尚未回填到会话（老路径），在此补齐；会话状态不因此改变。
    if (rec?.verifiedAppPublicKeyHex && repository.putActivitySession) {
      const session = this.activitySessions.get(existing.sessionId);
      if (session && !session.appPublicKeyHex && session.status !== "failed") {
        await this.updateActivitySession(existing.sessionId, {
          appPublicKeyHex: rec.verifiedAppPublicKeyHex,
          ...(rec.verifiedDisplay?.name ? { appName: rec.verifiedDisplay.name } : {}),
          ...(rec.verifiedPublication?.appVersion ? { appVersion: rec.verifiedPublication.appVersion } : {}),
        }).catch(() => undefined);
      }
    }
  }

  private async persistRecord(record: ProtocolCommandRecord): Promise<void> {
    const storageRepository = this.deps.storageRepository;
    // 施工单 2026-06-27 001/002 明确：活请求只存在于当前 popup 会话内存，
    // popup 刷新 / 关闭后不做会话级活卡恢复。因此 command-history repository 只持久化终态；
    // 中间态（waiting_unlock_* / confirming / queued / executing）即便误写，
    // 也只会制造"UI 看起来有活卡，但内存里已经没有 request"的脏状态。
    if (!this.isTerminalPhase(record.phase)) return;
    if (!storageRepository) {
      throw new Error("Protocol command-history storage is unavailable");
    }
    try {
      await storageRepository.putCommand(record);
      // 终态决定事实合并进同一活动记录；合并失败不回滚命令历史（活动记录标记缺失，
      // 结果回填仍按原请求关联续写，最终可由命令记录核实）。
      await this.mergeActivityFacts(record).catch((activityError) => {
        console.error("[protocol.activity] facts merge failed", {
          id: record.id,
          origin: record.origin,
          error: activityError instanceof Error ? activityError.message : String(activityError)
        });
      });
    } catch (err) {
      console.error("[protocol.storageRepository] persistRecord failed", {
        id: record.id,
        origin: record.origin,
        error: err instanceof Error ? err.message : String(err)
      });
      if (this.historyAvailableFlag) {
        this.historyAvailableFlag = false;
        this.emitFeed();
      }
      throw err;
    }
  }

  /**
   * 历史加载（施工单 2026-06-27 002 硬切换 + 反馈修复）。
   *
   * 行为：
   *   - 同 origin 内已有的 in-flight load 直接复用返回的 promise（避免
   *     对同 origin 重复 业务文档 读取）；**不同 origin 各自独立**——
   *     `historyLoadInFlightByOrigin: Map<origin, Promise>`，不能用
   *     全局 `currentOriginValue` 判断复用（否则切到 B 时复用 A 的 in-flight）。
   *   - 加载完成后，按 recordId 合并 业务文档 历史 + 内存活记录，**同 id 以
   *     内存活记录为准**；业务文档 旧字段不允许覆盖当前内存里的活卡。
   *   - 业务文档 里若残留旧版本误写进去的中间态 record（confirming /
   *     waiting_unlock_* / queued / executing），本轮直接忽略：活请求
   *     只能来自当前 popup 会话内存，不能跨会话从 业务文档 "复活"。
   *   - 合并完成后用 `buildFeedDisplay` 重建展示投影（活请求区
   *     createdAt asc + 历史区 updatedAt desc）。
   *   - 加载完成 / 失败时检查 `currentOriginValue === origin`：如果当前
   *     origin 已切换（旧批次晚到），整批结果丢弃，**不**回写
   *     `feedCommands`；否则把结果写到当前视图。
   *   - 旧 origin 历史保留在 `requestsByRecordId` 里（便于切回），但
   *     `feedCommands` 始终只含**当前 origin**的投影。
   */
  private async loadHistoryForOrigin(origin: string): Promise<void> {
    // 同 origin 已有 in-flight load：复用。
    const existing = this.historyLoadInFlightByOrigin.get(origin);
    if (existing) {
      return existing;
    }
    const storageRepository = this.deps.storageRepository;
    if (!storageRepository) {
      // 业务文档 不可用：仅当当前 currentOrigin 仍等于本 origin 时把"不可用"
      // 状态写回 feed；旧 origin 的 in-flight 不会污染新 origin 视图。
      if (this.currentOriginValue === origin) {
        this.feedCommands = this.buildFeedDisplay(
          this.currentOriginLiveCommands(origin)
        );
        this.historyAvailableFlag = false;
        this.emitFeed();
      }
      return;
    }
    const token = ++this.historyLoadToken;
    const task = (async () => {
      try {
        const [list, originRec] = await Promise.all([
          storageRepository.listCommandsByOrigin(origin),
          storageRepository.getOrigin(origin)
        ]);
        // 批次隔离：旧 token 晚到 → 丢弃结果。
        if (token !== this.historyLoadToken) {
          return;
        }
        // 关键（002 硬切换 + cancel/timeout 测试稳定）：
        // 推迟 cache 写入到下一个 macrotask——避免在 acceptRequest 的
        // preCheckConnectSession await flush 期间同步写 cache，让
        // startConfirmTimeout 在 cache miss 状态下用 30s 兜底。
        // 直接 cache.set 会导致 002 新增的 preCheck 链路下 microtask
        // flush 时 cache 已被填充，timer 立即读到 60s 而不是兜底 30s。
        if (originRec) {
          setTimeout(() => {
            if (token !== this.historyLoadToken) return;
            this.originCache.set(origin, normalizeOriginSettings(originRec, origin));
          }, 0);
        }
        // 按 recordId 合并：内存活记录优先覆盖 业务文档 旧记录。
        const mergedById = new Map<string, ProtocolCommandRecord>();
        for (const c of list) {
          if (!this.isTerminalPhase(c.phase)) continue;
          mergedById.set(c.id, c);
        }
        for (const rec of this.requestsByRecordId.values()) {
          if (rec.origin !== origin) continue;
          const card = this.makeCommandRecord(rec);
          mergedById.set(rec.recordId, card);
        }
        // 写入前再次确认 currentOrigin 没切换；否则丢弃（旧批次晚到）。
        if (this.currentOriginValue === origin) {
          this.feedCommands = this.buildFeedDisplay(
            Array.from(mergedById.values())
          );
          this.historyAvailableFlag = true;
          this.emitFeed();
        }
      } catch (err) {
        console.error("[protocol.storageRepository] loadHistoryForOrigin failed", {
          origin,
          error: err instanceof Error ? err.message : String(err)
        });
        if (token !== this.historyLoadToken) {
          return;
        }
        if (this.currentOriginValue === origin) {
          this.historyAvailableFlag = false;
          this.feedCommands = this.buildFeedDisplay(
            this.currentOriginLiveCommands(origin)
          );
          this.emitFeed();
        }
      } finally {
        this.historyLoadInFlightByOrigin.delete(origin);
      }
    })();
    this.historyLoadInFlightByOrigin.set(origin, task);
    return task;
  }

  /**
   * 取当前 origin 的内存活命令卡（不读 业务文档）。
   * 用于切 origin / 业务文档 不可用时快速重建"当前 origin 视图"。
   */
  private currentOriginLiveCommands(origin: string): ProtocolCommandRecord[] {
    const out: ProtocolCommandRecord[] = [];
    for (const rec of this.requestsByRecordId.values()) {
      if (rec.origin !== origin) continue;
      out.push(this.makeCommandRecord(rec));
    }
    return out;
  }

  /* ============== 摘要工具 ============== */

  private summarizeText(params: MethodParams<ProtocolMethod>): string {
    const p = params as { text?: unknown };
    return typeof p.text === "string" ? p.text : "";
  }

  private summarizeClaims(params: MethodParams<ProtocolMethod>): string[] {
    const p = params as { claims?: unknown };
    if (Array.isArray(p.claims)) {
      return p.claims.filter((c): c is string => typeof c === "string");
    }
    return [];
  }

  private summarizeContentType(params: MethodParams<ProtocolMethod>): string {
    const p = params as { contentType?: unknown };
    return typeof p.contentType === "string" ? p.contentType : "";
  }

  private summarizePayloadSize(params: MethodParams<ProtocolMethod>): number {
    const p = params as {
      content?: { bytes?: { byteLength?: number } };
      cipherbytes?: { bytes?: { byteLength?: number } };
    };
    if (p.content?.bytes && typeof p.content.bytes.byteLength === "number") {
      return p.content.bytes.byteLength;
    }
    if (p.cipherbytes?.bytes && typeof p.cipherbytes.bytes.byteLength === "number") {
      return p.cipherbytes.bytes.byteLength;
    }
    return 0;
  }

  private summarizeRecipientAddress(params: MethodParams<ProtocolMethod>): string {
    const p = params as { recipientAddress?: unknown };
    return typeof p.recipientAddress === "string" ? p.recipientAddress : "";
  }

  private summarizeAmountSatoshis(params: MethodParams<ProtocolMethod>): number | null {
    const p = params as { amountSatoshis?: unknown };
    return typeof p.amountSatoshis === "number" ? p.amountSatoshis : null;
  }

  /** 施工单 2026-09-18 001：命令卡资产摘要；只认识两个公开值。 */
  private summarizeAssetId(params: MethodParams<ProtocolMethod>): P2pkhTransferAssetId | null {
    const p = params as { assetId?: unknown };
    if (p.assetId === "bsv-mainnet" || p.assetId === "bsv-testnet") return p.assetId;
    return null;
  }

  private summarizeCounterpartyPublicKeyHex(params: MethodParams<ProtocolMethod>): string {
    const p = params as { counterpartyPublicKeyHex?: unknown };
    return typeof p.counterpartyPublicKeyHex === "string" ? p.counterpartyPublicKeyHex : "";
  }

  /* ============== 工具：查找 / 状态 ============== */

  private findRequestByTransportId(
    source: Window | null,
    origin: string,
    transportRequestId: string
  ): RequestRecord | null {
    if (!source) return null;
    for (const [, rec] of this.requestsByRecordId) {
      if (
        rec.source === source &&
        rec.origin === origin &&
        rec.transportRequestId === transportRequestId
      ) {
        return rec;
      }
    }
    return null;
  }

  private isAliveRequest(rec: RequestRecord): boolean {
    return (
      rec.phase !== "approved" &&
      rec.phase !== "rejected" &&
      rec.phase !== "failed" &&
      rec.phase !== "timed_out"
    );
  }

  private isRequestCancellable(rec: RequestRecord): boolean {
    return rec.phase === "confirming" || rec.phase === "waiting_unlock_manual" ||
      rec.phase === "executing" && (rec.method === "bitfs.purchase" || rec.method === "bitfs.purchase.open" ||
        rec.method.startsWith("chain.") && rec.method !== "chain.broadcast");
  }

  /**
   * 取第一条 confirming record（兼容旧 UI：不传 recordId 的 confirmByUser）。
   */
  private resolveRecordForConfirm(recordId?: string): RequestRecord | null {
    if (recordId) {
      const rec = this.requestsByRecordId.get(recordId);
      if (rec && rec.phase === "confirming") return rec;
      return null;
    }
    for (const [, rec] of this.requestsByRecordId) {
      if (rec.phase === "confirming") return rec;
    }
    return null;
  }

  /**
   * 取任意一条可取消 record（兼容旧 UI：不传 recordId 的 rejectByUser）。
   */
  private resolveRecordForCancel(recordId?: string): RequestRecord | null {
    if (recordId) {
      const rec = this.requestsByRecordId.get(recordId);
      if (rec && this.isRequestCancellable(rec)) return rec;
      return null;
    }
    for (const [, rec] of this.requestsByRecordId) {
      if (this.isRequestCancellable(rec)) return rec;
    }
    return null;
  }

  private firstAliveRequest(): RequestRecord | null {
    for (const [, rec] of this.requestsByRecordId) {
      if (this.isAliveRequest(rec)) return rec;
    }
    return null;
  }

  /**
   * 从 request store 派生"旧版"phase：用于兼容 `ProtocolSessionPhase`。
   *
   * 优先级：
   *   - error（opener 缺失）→ error
   *   - 至少一条 confirming → confirming
   *   - 至少一条 queued / executing → executing（兼容旧 UI 把它统一显示成"处理中"）
   *   - 至少一条 waiting_unlock_* → unlocking
   *   - 否则 waiting
   */
  private snapshotPhaseFromRequests(): ProtocolSessionPhase {
    if (this.phase === "error") return "error";
    let hasConfirming = false;
    let hasQueuedOrExecuting = false;
    let hasWaitingUnlock = false;
    for (const [, rec] of this.requestsByRecordId) {
      if (!this.isAliveRequest(rec)) continue;
      if (rec.phase === "confirming") hasConfirming = true;
      else if (rec.phase === "queued" || rec.phase === "executing") hasQueuedOrExecuting = true;
      else if (rec.phase === "waiting_unlock_manual" || rec.phase === "waiting_unlock_auto") hasWaitingUnlock = true;
    }
    if (hasConfirming) return "confirming";
    if (hasQueuedOrExecuting) return "executing";
    if (hasWaitingUnlock) return "unlocking";
    return "waiting";
  }
}

/* ============== helper ============== */

function toProtocolError(err: unknown): ProtocolError {
  if (err instanceof ProtocolValidationError) {
    return { code: err.code, message: err.message };
  }
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    const e = err as { code?: unknown; message?: unknown };
    if (typeof e.code === "string" && typeof e.message === "string") {
      if (e.code.startsWith("storage_") ||
          (e.code.startsWith("msfile_") && e.code !== "msfile_read_interrupted" && e.code !== "msfile_read_cancelled" &&
            e.code !== "msfile_range_timeout")) {
        return { code: e.code as ProtocolErrorCode, message: e.code };
      }
      return { code: e.code as ProtocolErrorCode, message: e.message };
    }
  }
  return { code: "internal_error", message: err instanceof Error ? err.message : "Internal error" };
}

const CONNECT_PAYMENT_STATUS_TRANSITIONS: Record<import("@keymaster/contracts").ConnectPaymentStatus, ReadonlySet<import("@keymaster/contracts").ConnectPaymentStatus>> = {
  pending: new Set(["not_signed", "signed_not_dispatched", "unknown", "accepted", "already_known", "failed"]),
  signed_not_dispatched: new Set(["unknown", "accepted", "already_known", "failed"]),
  unknown: new Set(["not_signed", "accepted", "already_known", "failed"]),
  failed: new Set([]),
  not_signed: new Set([]),
  accepted: new Set(["already_known"]),
  already_known: new Set([]),
};

function sameConnectPaymentIdentity(left: ProtocolConnectPaymentRecord, right: ProtocolConnectPaymentRecord): boolean {
  return left.key === right.key
    && left.paymentId === right.paymentId
    && left.clientRequestId === right.clientRequestId
    && left.origin === right.origin
    && left.ownerPublicKeyHex === right.ownerPublicKeyHex
    && left.networkIdentity.bsvNetwork === right.networkIdentity.bsvNetwork
    && left.networkIdentity.publicKeyHex === right.networkIdentity.publicKeyHex
    && left.appPublicKeyHex === right.appPublicKeyHex
    && left.requestDigest === right.requestDigest
    && JSON.stringify(left.params) === JSON.stringify(right.params);
}

/** Apply only allowed monotonic transitions; immutable identity and txid win. */
function mergeConnectPaymentRecord(existing: ProtocolConnectPaymentRecord, next: ProtocolConnectPaymentRecord): ProtocolConnectPaymentRecord {
  if (!sameConnectPaymentIdentity(existing, next)) throw protocolError("id_conflict", "Connect payment immutable facts changed");
  if (next.txid && existing.txid && next.txid.toLowerCase() !== existing.txid.toLowerCase()) {
    throw protocolError("id_conflict", "Connect payment canonical txid changed");
  }
  if ((existing.allocationId && next.allocationId && existing.allocationId !== next.allocationId) || (existing.previewId && next.previewId && existing.previewId !== next.previewId)) throw protocolError("id_conflict", "Connect payment allocation/preview identity changed");
  const sameStatus = existing.status === next.status;
  if (sameStatus && existing.status === "failed") return existing;
  if (existing.reason === "input-conflict" && existing.release && (next.status === "accepted" || next.status === "already_known")) return existing;
  if (next.status === "not_signed" && (existing.txid || existing.release)) return existing;
  if (existing.release && next.release && (BigInt(next.release.releasedSatoshis) < BigInt(existing.release.releasedSatoshis) || next.release.releasedInputCount < existing.release.releasedInputCount || next.release.spentInputCount < existing.release.spentInputCount || next.release.heldInputCount > existing.release.heldInputCount)) return existing;
  if (!sameStatus && !CONNECT_PAYMENT_STATUS_TRANSITIONS[existing.status].has(next.status)) {

    return existing;
  }
  return {
    ...next,
    paymentId: existing.paymentId,
    clientRequestId: existing.clientRequestId,
    origin: existing.origin,
    ownerPublicKeyHex: existing.ownerPublicKeyHex,
    networkIdentity: existing.networkIdentity,
    appPublicKeyHex: existing.appPublicKeyHex,
    requestDigest: existing.requestDigest,
    params: existing.params,
    txid: existing.txid ?? next.txid,
    allocationId: existing.allocationId ?? next.allocationId,
    previewId: existing.previewId ?? next.previewId,
    ...(next.release === undefined && existing.release ? { release: existing.release, reason: existing.reason } : {}),
    // 计入标记一旦写入不可被后续状态合并丢弃；重复请求跨重置仍不得再次记账。
    ...(existing.budgetDecision ? { budgetDecision: existing.budgetDecision } : {}),
    ...(existing.budgetCounted ? { budgetCounted: true, budgetActualSpendSats: existing.budgetActualSpendSats } : {}),
    // 活动关联一旦写入不可丢失；冻结总额在预览产生后以新值为准。
    ...(existing.activityOperationId || next.activityOperationId ? { activityOperationId: existing.activityOperationId ?? next.activityOperationId } : {}),
    ...(next.activityTotalSats ?? existing.activityTotalSats ? { activityTotalSats: next.activityTotalSats ?? existing.activityTotalSats } : {}),
    ...(existing.budgetCounted ? { approval: existing.approval } : { approval: next.approval ?? existing.approval }),
    createdAt: existing.createdAt,
  };
}

/**
 * 按付款记录的当前状态同步原活动操作的派生金额（实际支出/待核实互斥），
 * 只更新派生统计、不改原始报文。付款记录持久化成功后调用；同步幂等，
 * 失败只记录日志，由启动校正补齐。
 */
export async function syncPaymentActivityStats(
  repo: NonNullable<ConnectServiceDeps["storageRepository"]>,
  record: ProtocolConnectPaymentRecord,
): Promise<boolean> {
  const operationId = record.activityOperationId;
  const total = record.activityTotalSats;
  if (!operationId || !total || !/^[0-9]+$/u.test(total) || !repo.getActivityOperation || !repo.putActivityOperation) return false;
  const op = await repo.getActivityOperation(operationId);
  if (!op) return false;
  const facts: Record<string, unknown> = { ...(op.facts ?? {}) };
  // Worker 在记账后退出时也能从付款事实恢复活动依据，不读当前设置。
  if (record.budgetDecision) Object.assign(facts, record.budgetDecision);
  delete facts.paymentTotalSats;
  delete facts.paymentPendingSats;
  if (record.status === "accepted" || record.status === "already_known") facts.paymentTotalSats = total;
  else if (record.status === "unknown" || record.status === "signed_not_dispatched") facts.paymentPendingSats = total;
  if (JSON.stringify(facts) === JSON.stringify(op.facts ?? {})) return false;
  await repo.putActivityOperation({ ...op, facts });
  return true;
}

/** 启动校正：付款记录已落盘而活动统计未更新时（进程异常退出）按当前状态补齐。 */
export async function reconcileLinkedPaymentActivity(
  repo: NonNullable<ConnectServiceDeps["storageRepository"]>,
): Promise<number> {
  if (!repo.listActivityLinkedPayments) return 0;
  const records = await repo.listActivityLinkedPayments();
  let synced = 0;
  const failures: string[] = [];
  for (const record of records) {
    try {
      if (await syncPaymentActivityStats(repo, record)) synced += 1;
    } catch (error) {
      console.error("[protocol.activity] payment stats reconcile failed", {
        paymentId: record.paymentId, error: error instanceof Error ? error.message : String(error),
      });
      failures.push(record.paymentId);
    }
  }
  // 存在失败时汇总上抛：调用方据此保留未完成状态并在运行仍有效时重试
  // （已成功记录在重试时因统计已一致而跳过，不重复写入）。
  if (failures.length) {
    throw new Error(`Payment activity reconcile failed for ${failures.length} record(s): ${failures.join(", ")}`);
  }
  return synced;
}

/** Atomic compare-and-set status update; retries re-read and re-evaluate. */
export async function storeConnectPaymentRecord(
  repo: NonNullable<ConnectServiceDeps["storageRepository"]>,
  record: ProtocolConnectPaymentRecord,
  sync: (repo: NonNullable<ConnectServiceDeps["storageRepository"]>, record: ProtocolConnectPaymentRecord) => Promise<unknown> = syncPaymentActivityStats,
): Promise<ProtocolConnectPaymentRecord> {
  const finish = async (stored: ProtocolConnectPaymentRecord): Promise<ProtocolConnectPaymentRecord> => {
    try {
      await sync(repo, stored);
    } catch (error) {
      console.error("[protocol.activity] payment stats sync failed", {
        paymentId: stored.paymentId, error: error instanceof Error ? error.message : String(error),
      });
    }
    return stored;
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const entry = repo.getConnectPaymentEntry
      ? await repo.getConnectPaymentEntry(record.key)
      : await repo.getConnectPayment?.(record.key).then((value) => value ? { record: value, revision: undefined } : null);
    if (!entry) {
      await repo.putConnectPayment!(record);
      return finish(record);
    }
    const merged = mergeConnectPaymentRecord(entry.record, record);
    if (merged === entry.record || JSON.stringify(merged) === JSON.stringify(entry.record)) return finish(entry.record);
    if (repo.putConnectPaymentIfRevision && entry.revision !== undefined) {
      try {
        await repo.putConnectPaymentIfRevision(merged, entry.revision);
        return finish(merged);
      } catch {
        continue;
      }
    }
    await repo.putConnectPayment!(merged);
    return finish(merged);
  }
  throw protocolError("internal_error", "Connect payment status update retry exhausted");
}

/**
 * 按类型分支构造确定性业务对象（禁止先丢弃未知字段再校验）：
 * 每项只保留契约字段、按固定键顺序重建；未知类型/协议直接拒绝。
 * SDK validation 已先行严格校验，这里独立复验同一契约（绕过 SDK 直投同样收口）。
 */
function normalizePaymentPayParams(params: PaymentPayParams, assetId: P2pkhTransferAssetId): PaymentPayParams {
  const outputs = params.outputs.map((output): ConnectPublic.PaymentPayOutput => {
    switch (output.type) {
      case "p2pkh":
        return { type: "p2pkh", amount: output.amount, address: output.address };
      case "p2pk":
        return { type: "p2pk", amount: output.amount, publicKey: output.publicKey };
      case "multisig":
        return { type: "multisig", amount: output.amount, threshold: output.threshold, publicKeys: [...output.publicKeys] };
      case "data": {
        if (output.amount !== 0 || output.version !== 1) throw protocolError("invalid_request", "Unsupported data payment output");
        if (output.protocol === "bmap") {
          const data = output.data as ConnectPublic.MapPublicationData;
          return {
            type: "data", amount: 0, protocol: "bmap", version: 1,
            data: data.type === "reply"
              ? { type: "reply", format: data.format, content: data.content, father: data.father }
              : { type: "post", format: data.format, content: data.content },
          };
        }
        if (output.protocol === "keymaster.domain.registration-quote") {
          const data = output.data as ConnectPublic.DomainRegistrationQuoteData;
          return {
            type: "data", amount: 0, protocol: output.protocol, version: 1,
            data: {
              name: data.name, amount: data.amount, stopHeight: data.stopHeight,
              years: data.years, buyerPublicKeyHex: data.buyerPublicKeyHex, signature: data.signature,
            },
          };
        }
        if (output.protocol === "keymaster.domain.order") {
          const data = output.data as ConnectPublic.DomainOrderData;
          return { type: "data", amount: 0, protocol: output.protocol, version: 1, data: { orderId: data.orderId } };
        }
        throw protocolError("invalid_request", "Unsupported data payment protocol");
      }
      default:
        throw protocolError("invalid_request", "Unsupported payment output type");
    }
  });
  return {
    walletPublicKeyHex: params.walletPublicKeyHex,
    assetId,
    clientRequestId: params.clientRequestId,
    outputs,
  };
}

function paymentIdentityKey(identity: {
  origin: string;
  ownerPublicKeyHex: string;
  network: "main" | "test";
  appPublicKeyHex: string;
}): string {
  return JSON.stringify([
    "keymaster.connect-payment-id.v1",
    identity.network,
    identity.ownerPublicKeyHex,
    identity.appPublicKeyHex,
  ]);
}

function paymentRequestKey(identity: Parameters<typeof paymentIdentityKey>[0], clientRequestId: string): string {
  return bytesToHex(sha256Bytes(new TextEncoder().encode(JSON.stringify([paymentIdentityKey(identity), clientRequestId]))));
}

function paymentRequestDigest(identity: Parameters<typeof paymentIdentityKey>[0], params: PaymentPayParams): string {
  // 摘要覆盖有序输出与每项全部业务字段：同 ID 改收款人/公钥顺序/门限/引用/父交易/证明或协议版本均冲突。
  const canonicalOutputs = params.outputs.map((output): unknown[] => {
    switch (output.type) {
      case "p2pkh":
        return ["p2pkh", output.amount, output.address];
      case "p2pk":
        return ["p2pk", output.amount, output.publicKey];
      case "multisig":
        return ["multisig", output.amount, output.threshold, [...output.publicKeys]];
      case "data": {
        const data = output.data as Record<string, unknown>;
        return ["data", output.protocol, output.version, Object.keys(data).sort().map(key => [key, data[key]])];
      }
      default:
        throw protocolError("invalid_request", "Unsupported payment output type");
    }
  });
  return bytesToHex(sha256Bytes(new TextEncoder().encode(JSON.stringify([
    "keymaster.connect-payment-request.v1",
    paymentIdentityKey(identity),
    params.clientRequestId,
    canonicalOutputs,
    params.assetId ?? "",
  ]))));
}


function paymentResultFromRecord(record: ProtocolConnectPaymentRecord): PaymentPayResult {
  const terminal = record.status === "accepted" || record.status === "already_known";
  return {
    paymentId: record.paymentId,
    clientRequestId: record.clientRequestId,
    status: record.status,
    assetId: record.params.assetId ?? (record.networkIdentity.bsvNetwork === "test" ? "bsv-testnet" : "bsv-mainnet"),
    ...(terminal && record.txid ? { txid: record.txid } : {}),
    ...(record.feeSatoshis === undefined ? {} : { feeSatoshis: record.feeSatoshis }),
    ...(record.changeSatoshis === undefined ? {} : { changeSatoshis: record.changeSatoshis }),
    ...(record.approval === undefined ? {} : { approval: record.approval }),
    // Keep detailed failures in the local responsibility ledger, never disclose
    // wallet balances, input values or private backend diagnostics to an App.
    ...(record.reason === undefined ? {} : { reason: paymentFailureReason(record.status, record.reason) }),
    ...(record.release ? { release: { ...record.release } } : {}),
  };
}

function protocolError(code: ProtocolErrorCode, message: string): ProtocolError {
  return { code, message };
}

function localFailure(reason: ProtocolFailureReason, message: string): Error & {
  code: ProtocolErrorCode;
  localReason: ProtocolFailureReason;
} {
  const err = new Error(message) as Error & {
    code: ProtocolErrorCode;
    localReason: ProtocolFailureReason;
  };
  err.code = "user_rejected";
  err.localReason = reason;
  return err;
}

function binaryFieldsToBytes(fields: BinaryField[]): Uint8Array {
  if (fields.length !== 1) {
    return fields[0] ? new Uint8Array(fields[0].bytes) : new Uint8Array(0);
  }
  return new Uint8Array(fields[0]!.bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomNonceHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

function bytesToBinaryField(bytes: Uint8Array): BinaryField {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return { $type: "binary" as const, bytes: ab };
}

async function computeTxidFromHex(txHex: string): Promise<string> {
  let txBytes: Uint8Array | null = null;
  try {
    txBytes = hexToBytes(txHex);
  } catch {
    txBytes = null;
  }
  if (!txBytes) {
    throw new Error("Invalid tx hex");
  }
  try {
    const { Transaction } = await import("@bsv/sdk");
    const tx = Transaction.fromHex(txHex);
    const id = tx.id("hex");
    if (typeof id === "string" && id.length === 64) return id;
  } catch {
    // SDK 不可用时走 sha256d(txBytes) 退化路径。
  }
  const first = sha256Bytes(txBytes);
  const second = sha256Bytes(first);
  return bytesToTxid(second);
}

function bytesToTxid(b: Uint8Array): string {
  const out: string[] = [];
  for (let i = b.length - 1; i >= 0; i--) {
    out.push(b[i]!.toString(16).padStart(2, "0"));
  }
  return out.join("");
}

/** Connect App 不能直接发布或订阅 owner inbox；仅 Coordinator 内部使用。 */
function isReservedInboxChannel(channel: string): boolean {
  return typeof channel === "string" && channel.startsWith("bsv8.inbox.");
}

function toBinaryField(bytes: Uint8Array, mime?: string): BinaryField {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return mime
    ? { $type: "binary" as const, bytes: ab, mime }
    : { $type: "binary" as const, bytes: ab };
}
function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "").trim();
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid hex length");
  }
  if (!/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex characters");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function createConnectService(deps: ConnectServiceDeps): ConnectServiceImpl {
  return new ConnectServiceImpl(deps);
}
