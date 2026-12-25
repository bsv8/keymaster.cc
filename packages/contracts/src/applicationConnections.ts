import { defineCapability } from "webloom-framework";
import type {AppDisplay} from "./appDisplay.js";
import type { ActivityPage, ApplicationActivityOperationRecord, ApplicationActivitySessionSummary } from "./applicationActivity.js";
import type { ApplicationOpenMode } from "./page.js";
import type { EffectiveApplicationAuthorizationSettings, GlobalPaymentBudgetSettings, ProtocolCommandRecord, ProtocolMethod, ConnectService } from "./protocol.js";

/** Application is the management root; live connections are child instances, not permission owners.
 * 仅内存投影（由 App 表与当前会话派生），不再持久化第二份目录。 */
export interface ConnectedApplication {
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
export type LaunchRecordType = "builtin" | "used";

/** 使用过的 App 的稳定本地标识（绑定前后与内置行合并规则见仓储层）。 */
export function usedRecordId(appPublicKeyHex: string): string {
  return `app:${appPublicKeyHex.toLowerCase()}`;
}
/** 系统内置行的稳定本地标识。 */
export function builtinRecordId(builtinId: string): string {
  return `builtin:${builtinId}`;
}

/**
 * App 表一行（钱包本地）：内置与使用过的 App 共用一张表。
 * 内置标识在作用域内唯一、非空 App 公钥在作用域内唯一；普通行必须有
 * 公钥，未绑定内置行可以没有版本、签名资料与频次。
 * currentVersion 只取已成功使用过的最高签名版本（不拼接其他版本）；
 * floorVersion 为防降级下限，完整删除 App 时随行清除；渠道资料只保存
 * currentVersion。ConfigName/ConfigUrl 是内置配置入口，与已验证资料分开。
 * 成功频次只在真实启动成功时增加。
 */
export interface LaunchRecord {
  id: string;
  type: LaunchRecordType;
  builtinId?: string;
  configName?: string;
  configUrl?: string;
  appPublicKeyHex?: string;
  network: "main" | "test";
  walletPublicKeyHex: string;
  currentVersion?: string;
  floorVersion: string;
  lastChannel?: LaunchChannel;
  url?: { url: string; display: AppDisplay };
  files?: { manifestSeedHashHex: string; display: AppDisplay };
  successCount: number;
  lastSuccessAt: number;
  /** 待启动候选（取件/装配中已持久化、尚未提交）：崩溃恢复时与空历史区分。 */
  pending?: { manifestSeedHashHex: string; version: string; channel: LaunchChannel; at: number };
  /** 最近一次已提交运行的实例 ID（去重：登录与入口提交只计一次）。 */
  lastCommitInstanceId?: string;
}

/** 可启动的 URL 入口：优先已验证签名入口，未绑定内置行用配置入口。 */
export function launchRecordEntryUrl(record: LaunchRecord): string | undefined {
  return record.url?.url ?? record.configUrl;
}

/** 启动器卡片视图（按成功次数、最近成功时间、稳定标识排序）。 */
export interface LaunchRecordView {
  id: string;
  type: LaunchRecordType;
  builtinId?: string;
  appPublicKeyHex?: string;
  appVersion?: string;
  name: string;
  description: string;
  icon: string;
  channel?: LaunchChannel;
  /** 可启动 URL 入口（已验证签名入口或未绑定内置配置入口）。 */
  url?: string;
  /** 本版本 Files 渠道应用单 Seed Hash（有则给出）。 */
  manifestSeedHashHex?: string;
  successCount: number;
  lastSuccessAt: number;
}

/** 按当前 App 表解析已验证 App 的展示名（只读能力）：无记录/未绑定返回 undefined，调用方回落 App 公钥；系统支付只持久化公钥关联，不存名称快照。 */
export interface ConnectAppDirectory {
  subscribe(listener: () => void): () => void;
  resolveAppName(network: "main" | "test", walletPublicKeyHex: string, appPublicKeyHex: string): Promise<string | undefined>;
}

export const CONNECT_APP_DIRECTORY_CAPABILITY = defineCapability<ConnectAppDirectory>({ kind: "local", id: "protocol.app-directory", version: "1" });

/** 成功启动原子提交输入（仓储层串行合并：下限/当前入口/频次/候选清理同一事务）。 */
export interface LaunchCommitInput {
  network: "main" | "test";
  walletPublicKeyHex: string;
  appPublicKeyHex: string;
  version: string;
  channel: LaunchChannel;
  /** 首次绑定提示：验明身份的签名入口精确命中该内置配置入口时合并为内置行。 */
  builtinId?: string;
  url?: { url: string; display: AppDisplay };
  files?: { manifestSeedHashHex: string; display: AppDisplay };
  manifest?: Uint8Array;
  instanceId?: string;
}

/** 内置行补齐条目（配置入口）。 */
export interface BuiltinLaunchEntry {
  id: string;
  name: string;
  url: string;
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
  /** 按本地标识完整删除已登记的非内置 App（撤销授权并清除其数据与版本下限；内置拒绝）。 */
  deleteApp?(id: string): Promise<void>;
  focus(id: string): Promise<void>;
  /** 第一层：按 App 分页查询永久活动会话摘要（不含报文正文，不走全局快照广播）。 */
  listActivitySessions(key: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivitySessionSummary>>;
  /** 第二层：展开会话分页查询操作；校验会话归属当前 App。 */
  listActivityOperations(key: string, sessionId: string, cursor?: string, limit?: number): Promise<ActivityPage<ApplicationActivityOperationRecord>>;
  /** 第三层：按需读取单条操作完整报文；校验其会话归属当前 App。 */
  getActivityOperation(key: string, operationId: string): Promise<ApplicationActivityOperationRecord | null>;
}
