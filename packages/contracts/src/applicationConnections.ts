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
export interface ApplicationConnectionEvent {
  id: string;
  applicationKey: string;
  at: number;
  kind: "connected" | "disconnected" | "permission-granted" | "permission-revoked";
  connectionId?: string;
  method?: ProtocolMethod;
}
export interface ApplicationConnectionsSnapshot {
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
  focus(id: string): Promise<void>;
  /** 第一层：按 App 分页查询永久活动会话摘要（不含报文正文，不走全局快照广播）。 */
  listActivitySessions(key: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivitySessionSummary>>;
  /** 第二层：展开会话分页查询操作；校验会话归属当前 App。 */
  listActivityOperations(key: string, sessionId: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivityOperationRecord>>;
  /** 第三层：按需读取单条操作完整报文；校验其会话归属当前 App。 */
  getActivityOperation(key: string, operationId: string): Promise<ApplicationActivityOperationRecord | null>;
}
