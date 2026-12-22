// SQLite 业务库跨上下文协议：客户端（任意标签页/Window/SharedWorker）
// 经 BroadcastChannel 把已注册语句请求送到 Leader 标签页的专用 DB Worker。
import type { SqliteDomainDefinition, SqliteParams, SqliteStep, SqliteStepResult } from "@keymaster/contracts";
import { validateStoragePublicKeyHex } from "@keymaster/contracts";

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
 * OPFS 中按规范公钥一个 sahpool 目录；同公钥两网共库、表内以网络列区分，
 * 同公钥退出重导续用同一目录。本次硬切命名空间为 v4：旧池目录原样保留、
 * 不读、不删、不回退打开，不开发旧库迁移/兼容/回填。目录名只由公钥定位，
 * 不含运行代次、构建号、日期或导入 UUID；正式发布后结构变更走域版本升级。
 */
export function sqlitePoolDirectory(publicKeyHex: string): string {
  return `sqlite-v4-${validateStoragePublicKeyHex(publicKeyHex)}`;
}

export type SqliteRpcOp =
  | { op: "query"; statementId: string; params?: SqliteParams }
  | { op: "execute"; statementId: string; params?: SqliteParams }
  | { op: "transact"; steps: readonly SqliteStep[] };

export interface SqliteExecRequest {
  kind: "exec";
  requestId: string;
  publicKeyHex: string;
  /** 客户端发起请求时捕获的运行代次（与公钥共同构成绑定；退出重导同公钥后旧请求必被拒）。 */
  runGeneration: string;
  domain: string;
  rpc: SqliteRpcOp;
}

export interface SqliteAdminRequest {
  kind: "admin";
  requestId: string;
  publicKeyHex: string;
  /** ensure 时捕获的运行代次：DB Worker 按此绑定，代次变化时 Leader 重启 Worker 重绑。 */
  runGeneration?: string;
  /** revoke：退出/运行终止时显式撤销该（公钥，代次）绑定：终止 DB Worker 并记录撤销对，迟到旧请求拒绝；不删除池目录（数据保留）。
   *  beginAssembly/endAssembly：Coordinator 显式打开/关闭装配窗口（仅窗口内在途对的业务请求可先行，窗口随激活/撤销/取代失效；ensure 本身不打开窗口）。 */
  action: "ensure" | "close" | "revoke" | "beginAssembly" | "endAssembly";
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
  publicKeyHex: string;
  runGeneration: string;
  action: "objects" | "info" | "page";
  table?: string;
  afterRowid?: number;
  offset?: number;
  limit?: number;
}

export function isSqliteDiagRequest(value: unknown): value is SqliteDiagRequest {
  if (!value || typeof value !== "object") return false;
  const m = value as Record<string, unknown>;
  return m.kind === "diag" && typeof m.requestId === "string" && typeof m.publicKeyHex === "string"
    && typeof m.runGeneration === "string" && m.runGeneration.length > 0
    && (m.action === "objects" || m.action === "info" || m.action === "page");
}

/** Leader 窗口 ↔ 专用 DB Worker 的消息（Worker 接受 init/exec/diagnose/close）。 */
export type SqliteWorkerRequest =
  | { kind: "init"; requestId: string; publicKeyHex: string; runGeneration: string; domains: readonly SqliteDomainDefinition[] }
  | { kind: "exec"; requestId: string; publicKeyHex: string; runGeneration: string; domain: string; rpc: SqliteRpcOp }
  | { kind: "diagnose"; requestId: string; publicKeyHex: string; runGeneration: string; action: "objects" | "info" | "page"; table?: string; afterRowid?: number; offset?: number; limit?: number }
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
    (m.kind === "exec" &&
    typeof m.requestId === "string" &&
    typeof m.publicKeyHex === "string" &&
    typeof m.runGeneration === "string" && m.runGeneration.length > 0 &&
    typeof m.domain === "string") ||
    (m.kind === "admin" &&
    typeof m.requestId === "string" &&
    typeof m.publicKeyHex === "string" &&
    (m.runGeneration === undefined || (typeof m.runGeneration === "string" && m.runGeneration.length > 0)))
  ) || (
    m.kind === "admin" &&
    typeof m.requestId === "string" &&
    typeof m.publicKeyHex === "string" &&
    typeof m.action === "string"
  );
}
