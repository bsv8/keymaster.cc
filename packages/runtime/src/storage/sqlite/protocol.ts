// SQLite 业务库跨上下文协议：客户端（任意标签页/Window/SharedWorker）
// 经 BroadcastChannel 把已注册语句请求送到 Leader 标签页的专用 DB Worker。
import type { SqliteDomainDefinition, SqliteParams, SqliteStep, SqliteStepResult } from "@keymaster/contracts";

/**
 * VIEW 诊断分页偏移上限：前端页码可继续递增，但偏移超过上限后不得再返回数据，
 * 避免被截断的 OFFSET 重复返回同一页（完整浏览大型视图需另行设计稳定分页）。
 */
export const SQLITE_DIAG_VIEW_MAX_OFFSET = 100_000;

/** 返回可用的 VIEW 偏移；超过上限返回 null 表示已达诊断浏览上限。 */
export function clampDiagViewOffset(requested: number | undefined): number | null {
  const offset = Math.max(0, Math.floor(requested ?? 0));
  return offset > SQLITE_DIAG_VIEW_MAX_OFFSET ? null : offset;
}

export const SQLITE_CHANNEL = "keymaster.sqlite.v1";
export const SQLITE_DIAG_CHANNEL = "keymaster.sqlite.diag.v1";
export const SQLITE_LEADER_LOCK = "keymaster.sqlite.leader.v1";

/**
 * OPFS 中每钱包代次一个 sahpool 目录；删除代次即删除该目录（须先关连接）。
 * v3 命名空间（正式发布前硬切换）：旧开发版池目录 `sqlite-v2-<代次>` 与
 * `sqlite-<代次>` 原样保留、不读、不删（仅用户主动注销/重置删除本代次
 * 存储时一并清理）；业务初始化与诊断只访问本命名空间，禁止回退打开旧池，
 * 不开发旧库迁移/兼容/回填。正式发布后结构变更再走域版本升级。
 */
export function sqlitePoolDirectory(generation: string): string {
  return `sqlite-v3-${generation}`;
}

/** 硬切换前的上一命名空间（v2）；仅代次清理（注销/重置）时允许删除，禁止打开。 */
export function sqliteLegacyPoolDirectory(generation: string): string {
  return `sqlite-v2-${generation}`;
}

/** 最早开发版命名空间（v1）；仅代次清理（注销/重置）时允许删除，禁止打开。 */
export function sqliteV1PoolDirectory(generation: string): string {
  return `sqlite-${generation}`;
}

export type SqliteRpcOp =
  | { op: "query"; statementId: string; params?: SqliteParams }
  | { op: "execute"; statementId: string; params?: SqliteParams }
  | { op: "transact"; steps: readonly SqliteStep[] };

export interface SqliteExecRequest {
  kind: "exec";
  requestId: string;
  generation: string;
  domain: string;
  rpc: SqliteRpcOp;
}

export interface SqliteAdminRequest {
  kind: "admin";
  requestId: string;
  generation: string;
  action: "ensure" | "close";
}

export type SqliteChannelRequest = SqliteExecRequest | SqliteAdminRequest;

export type SqliteChannelRequestDraft =
  | Omit<SqliteExecRequest, "requestId">
  | Omit<SqliteAdminRequest, "requestId">;

export interface SqliteChannelResponse {
  kind: "result";
  requestId: string;
  ok: boolean;
  /** exec 成功载荷（query 为行数组的 SqliteStepResult[0].rows 由客户端拆分）。 */
  results?: SqliteStepResult[];
  error?: string;
  code?: string;
}

export interface SqliteDiagRequest {
  kind: "diag";
  requestId: string;
  generation: string;
  action: "objects" | "info" | "page";
  table?: string;
  afterRowid?: number;
  offset?: number;
  limit?: number;
}

export function isSqliteDiagRequest(value: unknown): value is SqliteDiagRequest {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return m.kind === "diag" && typeof m.requestId === "string" && typeof m.generation === "string"
    && (m.action === "objects" || m.action === "info" || m.action === "page");
}

/** Leader 窗口 ↔ 专用 DB Worker 的消息（Worker 接受 init/exec/diagnose/close）。 */
export type SqliteWorkerRequest =
  | { kind: "init"; requestId: string; generation: string; domains: readonly SqliteDomainDefinition[] }
  | { kind: "exec"; requestId: string; generation: string; domain: string; rpc: SqliteRpcOp }
  | { kind: "diagnose"; requestId: string; generation: string; action: "objects" | "info" | "page"; table?: string; afterRowid?: number; offset?: number; limit?: number }
  | { kind: "close"; requestId: string };

export interface SqliteWorkerResponse {
  kind: "result";
  requestId: string;
  ok: boolean;
  results?: SqliteStepResult[];
  error?: string;
  code?: string;
}

export function isSqliteChannelRequest(value: unknown): value is SqliteChannelRequest {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return (
    (m.kind === "exec" || m.kind === "admin") &&
    typeof m.requestId === "string" &&
    typeof m.generation === "string" &&
    typeof m.domain === "string"
  ) || (
    m.kind === "admin" &&
    typeof m.requestId === "string" &&
    typeof m.generation === "string" &&
    typeof m.action === "string"
  );
}
