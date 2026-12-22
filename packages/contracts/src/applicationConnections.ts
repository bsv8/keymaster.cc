import type {AppDisplay} from "./appDisplay.js";
import type { ActivityPage, ApplicationActivityOperationRecord, ApplicationActivitySessionSummary } from "./applicationActivity.js";
import type { ApplicationOpenMode } from "./page.js";
import type { EffectiveApplicationAuthorizationSettings, GlobalPaymentBudgetSettings, ProtocolCommandRecord, ProtocolMethod, ConnectService } from "./protocol.js";

/** Application is the management root; live connections are child instances, not permission owners. */
export interface ConnectedApplication {
  publication?: import("./appSources.js").AppSourceEntry;
  /** 宿主实际启动并完成身份验证的完整 URL；普通来源自报不能设置。 */
  verifiedUrl?: string;
  display?:AppDisplay;
  key: string;
  origin: string;
  name: string;
  updatedAt: number;
}
export interface ApplicationConnection {
  id: string;
  applicationKey: string;
  createdAt: number;
  closedAt?: number;
  /** Wallet-internal authority already bound to this connection; never sent through Connect. */
  service: ConnectService;
}
export type LaunchChannel = "url" | "files";

/**
 * 启动器记录（钱包本地）：同网络/钱包/已验证 App 公钥一张卡。
 * currentVersion 只取已成功使用过的最高签名版本（不拼接其他版本）；
 * floorVersion 为防降级下限，删除卡片后保留；channels 只保存
 * currentVersion 的渠道资料。成功频次只在真实启动成功时增加。
 */
export interface LaunchRecord {
  appPublicKeyHex: string;
  network: "main" | "test";
  walletPublicKeyHex: string;
  currentVersion?: string;
  floorVersion: string;
  lastChannel?: LaunchChannel;
  url?: { url: string; display: AppDisplay };
  files?: { manifestSeedHashHex: string; display: AppDisplay };
  successCount: number;
  lastSuccessAt: number;
  /** 卡片已移除：展示层过滤，floor 保留供防降级判定。 */
  removed?: boolean;
  /** 待启动候选（取件/装配中已持久化、尚未提交）：崩溃恢复时与空历史区分。 */
  pending?: { manifestSeedHashHex: string; version: string; channel: LaunchChannel; at: number };
  /** 最近一次已提交运行的实例 ID（去重：登录与入口提交只计一次）。 */
  lastCommitInstanceId?: string;
}

/** 启动器卡片视图（按成功次数、最近成功时间排序）。 */
export interface LaunchRecordView {
  appPublicKeyHex: string;
  appVersion: string;
  name: string;
  description: string;
  icon: string;
  channel: LaunchChannel;
  /** 本版本 URL 渠道完整入口（有则给出）。 */
  url?: string;
  /** 本版本 Files 渠道应用单 Seed Hash（有则给出）。 */
  manifestSeedHashHex?: string;
  successCount: number;
  lastSuccessAt: number;
}

/** 成功启动原子提交输入（仓储层串行合并：下限/当前入口/频次/候选清理同一事务）。 */
export interface LaunchCommitInput {
  network: "main" | "test";
  walletPublicKeyHex: string;
  appPublicKeyHex: string;
  version: string;
  channel: LaunchChannel;
  url?: { url: string; display: AppDisplay };
  files?: { manifestSeedHashHex: string; display: AppDisplay };
  manifest?: Uint8Array;
  instanceId?: string;
}

export interface ApplicationConnectionEvent {
  id: string;
  applicationKey: string;
  at: number;
  kind: "connected" | "disconnected" | "permission-granted" | "permission-revoked";
  connectionId?: string;
  method?: ProtocolMethod;
}
export interface ApplicationConnectionsSnapshot {
  /** 启动器卡片（按成功次数/最近成功时间排序）。 */
  launchRecords?: LaunchRecordView[];
  applications: ConnectedApplication[];
  connections: ApplicationConnection[];
  commands: ProtocolCommandRecord[];
  events: ApplicationConnectionEvent[];
  historyAvailable: boolean;
  error?: string;
  /** 每 App 活动记录修订号（仅计数，不含正文），供详情页增量刷新。 */
  activityRevisions?: Record<string, number>;
  /** 最近一次活动变更（仅标识，不含报文）。 */
  lastActivityChange?: { applicationKey: string; sessionId: string; operationId?: string; revision: number };
}
export interface ApplicationConnections {
  acceptOpener(source: Window | null): void;
  applicationOpenMode(): ApplicationOpenMode;
  setApplicationOpenMode(mode: ApplicationOpenMode): Promise<void>;
  resetApplicationOpenMode(): Promise<void>;
  snapshot(): ApplicationConnectionsSnapshot;
  subscribe(listener: () => void): () => void;
  /** 当前钱包身份下的生效授权视图（App 覆盖 + 全局额度解析）。 */
  authorizationSettings(key: string): Promise<EffectiveApplicationAuthorizationSettings>;
  /** 省略=不改；字符串=设置覆盖；null=删除覆盖（恢复跟随）。 */
  updateAuthorizationSettings(key: string, patch: { singleLimitSats?: string | null; cumulativeLimitSats?: string | null; autoApproveDataPublication?: boolean | null; permanentIntentSignEnabled?: boolean }): Promise<EffectiveApplicationAuthorizationSettings>;
  resetAuthorizationCumulative(key: string): Promise<EffectiveApplicationAuthorizationSettings>;
  /** 钱包全局自动支付额度（按当前网络）。 */
  globalBudget(): Promise<GlobalPaymentBudgetSettings>;
  updateGlobalBudget(patch: { singleLimitSats?: string; cumulativeLimitSats?: string; autoApproveDataPublication?: boolean }): Promise<GlobalPaymentBudgetSettings>;
  resetGlobalBudget(): Promise<GlobalPaymentBudgetSettings>;
  disconnect(applicationKey: string): Promise<void>;
  /** 从启动器移除应用卡片（保留版本下限、许可、操作历史与资金记录）。 */
  removeLaunchCard?(applicationKey: string): Promise<void>;
  focus(id: string): Promise<void>;
  /** 第一层：按 App 分页查询永久活动会话摘要（不含报文正文，不走全局快照广播）。 */
  listActivitySessions(key: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivitySessionSummary>>;
  /** 第二层：展开会话分页查询操作；校验会话归属当前 App。 */
  listActivityOperations(key: string, sessionId: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivityOperationRecord>>;
  /** 第三层：按需读取单条操作完整报文；校验其会话归属当前 App。 */
  getActivityOperation(key: string, operationId: string): Promise<ApplicationActivityOperationRecord | null>;
}
