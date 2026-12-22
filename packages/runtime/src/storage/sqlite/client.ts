import type {
  SqliteDomainClient,
  SqliteParams,
  SqliteStep,
  SqliteStepResult,
} from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import {
  SQLITE_CHANNEL,
  type SqliteChannelRequestDraft,
  type SqliteChannelResponse,
  type SqliteRpcOp,
} from "./protocol.js";
import { deleteSqlitePoolForPublicKey as removePool } from "./pool.js";

// 镜像 ownDatabase 的按归属签发：Window/Worker 单元只经此取得本域受限客户端，
// provider 由各 Realm 装配注入（Coordinator 为最终 I/O 租约包装版，Window 为直连版）。
// 签发时以 consumer.pluginId 固定数据域：业务代码不能自由指定目标域，跨域
// 读取只允许经本域已注册语句读已声明消费的 Public View（Worker authorizer
// 按声明域执行）；每次操作复核 Scope 有效性。生命周期管理（建库/删库）
// 不在业务客户端上，只由装配层原始客户端承担。
type OpenOwnedSqlite = (pluginId: string) => SqliteDomainClient;
let openOwnedSqlite: OpenOwnedSqlite | undefined;
export function configureSqliteRuntime(open: OpenOwnedSqlite): () => void {
  openOwnedSqlite = open;
  return () => { if (openOwnedSqlite === open) openOwnedSqlite = undefined; };
}

/**
 * 把任意原始客户端绑定到固定数据域（宿主装配与 ownSqliteDatabase 共用）。
 * domain 参数与绑定域不一致即拒绝，不转发；scope 存在时每次操作复核有效性。
 * close 为无操作：连接所有权在装配层共享原始客户端，业务句柄不单独关闭。
 */
export function bindSqliteDomainClient(
  raw: SqliteDomainClient,
  pluginId: string,
  scope?: { assertActive(): void },
): SqliteDomainClient {
  const assertBound = (domain: string): void => {
    scope?.assertActive();
    if (domain !== pluginId) {
      throw new StorageRuntimeError("storage_provider_error", `Sqlite domain ${domain} is not bound to plugin ${pluginId}`);
    }
  };
  return {
    async query(domain, statementId, params) {
      assertBound(domain);
      return raw.query(domain, statementId, params);
    },
    async execute(domain, statementId, params) {
      assertBound(domain);
      return raw.execute(domain, statementId, params);
    },
    async transact(domain, steps) {
      assertBound(domain);
      return raw.transact(domain, steps);
    },
    async ensureReady() {
      scope?.assertActive();
      return raw.ensureReady();
    },
    async ensureForPublicKey() {
      throw new StorageRuntimeError("storage_unavailable", "Storage lifecycle is not available on a bound domain client");
    },
    async deleteForPublicKey() {
      throw new StorageRuntimeError("storage_unavailable", "Storage lifecycle is not available on a bound domain client");
    },
    async revokeForPublicKey() {
      throw new StorageRuntimeError("storage_unavailable", "Storage lifecycle is not available on a bound domain client");
    },
    async beginAssemblyForPublicKey() {
      throw new StorageRuntimeError("storage_unavailable", "Storage lifecycle is not available on a bound domain client");
    },
    async endAssemblyForPublicKey() {
      throw new StorageRuntimeError("storage_unavailable", "Storage lifecycle is not available on a bound domain client");
    },
    close() { /* 连接由装配层原始客户端持有，绑定句柄不单独关闭 */ },
  };
}

export async function ownSqliteDatabase(
  consumer: { readonly pluginId: string; readonly status: string },
  scope: { assertActive(): void },
): Promise<SqliteDomainClient> {
  const open = openOwnedSqlite;
  scope.assertActive();
  if (!open || consumer.status !== "active") {
    throw new StorageRuntimeError("storage_unavailable", "Sqlite database runtime unavailable");
  }
  const raw = open(consumer.pluginId);
  scope.assertActive();
  if (open !== openOwnedSqlite || consumer.status !== "active") {
    throw new StorageRuntimeError("storage_unavailable", "Sqlite database binding expired");
  }
  return bindSqliteDomainClient(raw, consumer.pluginId, scope);
}

export interface SqliteClientOptions {
  /** 当前存储公钥（规范公钥）；未就绪（无钱包/未解锁）时请求明确失败，不静默等待。 */
  publicKeyHex: () => string | undefined;
  /** 当前运行代次；每次请求在发出时捕获并随请求绑定，退出/重导同公钥后旧请求在 Leader/DB Worker 被拒。不得在重试或执行时改读最新值替换原捕获值。 */
  runGeneration: () => string | undefined;
  /** 单次请求总超时（含等待 Leader 选举就绪）；默认 20 秒。 */
  timeoutMs?: number;
  /** 重发间隔（同 requestId，Leader 侧去重）；默认 300ms。 */
  retryMs?: number;
}

interface Pending {
  resolve: (r: SqliteChannelResponse) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  retryTimer: ReturnType<typeof setInterval>;
  deadline: number;
}

/**
 * 经 BroadcastChannel 到 Leader 标签页 DB Worker 的客户端。
 * Leader 未就绪期间按间隔重发同一 requestId（Leader 侧按 ID 去重，
 * 在途请求不会被重复执行）；超时以 storage_unavailable 明确失败。
 * 已提交但响应丢失、Leader 已更换时的重复执行窗口由语句幂等性兜底。
 */
export function createSqliteDomainClient(options: SqliteClientOptions): SqliteDomainClient {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const retryMs = options.retryMs ?? 300;
  const channel = new BroadcastChannel(SQLITE_CHANNEL);
  const pending = new Map<string, Pending>();
  let counter = 0;
  let closed = false;

  function fail(message: string, code: "storage_unavailable" | "storage_conflict" | "storage_provider_error" = "storage_unavailable"): StorageRuntimeError {
    return new StorageRuntimeError(code, message);
  }

  channel.onmessage = (event: MessageEvent) => {
    const msg = event.data as SqliteChannelResponse;
    if (!msg || msg.kind !== "result" || typeof msg.requestId !== "string") return;
    const entry = pending.get(msg.requestId);
    if (!entry) return;
    pending.delete(msg.requestId);
    clearTimeout(entry.timer);
    clearInterval(entry.retryTimer);
    entry.resolve(msg);
  };

  function send(request: SqliteChannelRequestDraft, timeout: number): Promise<SqliteChannelResponse> {
    if (closed) return Promise.reject(fail("SQLite client is closed"));
    const requestId = `${Date.now().toString(36)}-${(++counter).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const full = { ...request, requestId } as SqliteChannelRequestDraft & { requestId: string };
    return new Promise((resolve, reject) => {
      const entry: Pending = {
        resolve,
        reject,
        deadline: Date.now() + timeout,
        timer: setTimeout(() => {
          if (pending.delete(requestId)) {
            clearInterval(entry.retryTimer);
            reject(fail(`SQLite database leader did not respond within ${timeout}ms (${request.kind}${request.kind === "admin" ? ":" + request.action : ""})`));
          }
        }, timeout),
        retryTimer: setInterval(() => {
          if (!pending.has(requestId)) return;
          try { channel.postMessage(full); } catch { /* channel closing */ }
        }, retryMs),
      };
      pending.set(requestId, entry);
      try { channel.postMessage(full); } catch (e) { /* 首发失败由重发或超时收口 */ void e; }
    });
  }

  function requireStoragePublicKey(): string {
    const publicKeyHex = options.publicKeyHex();
    if (!publicKeyHex) throw fail("Wallet storage public key is not ready");
    return publicKeyHex;
  }

  function requireRunGeneration(): string {
    const runGeneration = options.runGeneration();
    if (!runGeneration) throw fail("Wallet run generation is not ready");
    return runGeneration;
  }

  async function exec(rpc: SqliteRpcOp, domain: string): Promise<SqliteStepResult[]> {
    // 公钥与运行代次都在发出时捕获并固定在请求上（含重发同一 requestId）：
    // 运行轮换后旧请求仍携带旧代次，由 Leader 与 DB Worker 在最终执行前拒绝。
    const publicKeyHex = requireStoragePublicKey();
    const runGeneration = requireRunGeneration();
    const response = await send({ kind: "exec", publicKeyHex, runGeneration, domain, rpc }, timeoutMs);
    if (!response.ok) {
      const code = response.code === "storage_conflict" ? "storage_conflict" : "storage_provider_error";
      throw fail(response.error ?? "SQLite execution failed", code);
    }
    return response.results ?? [];
  }

  return {
    async query(domain, statementId, params?: SqliteParams) {
      const results = await exec({ op: "query", statementId, params }, domain);
      return results[0]?.rows ?? [];
    },
    async execute(domain, statementId, params?: SqliteParams) {
      const results = await exec({ op: "execute", statementId, params }, domain);
      return { changes: results[0]?.changes ?? 0 };
    },
    async transact(domain, steps: readonly SqliteStep[]) {
      return exec({ op: "transact", steps }, domain);
    },
    async ensureReady() {
      await this.ensureForPublicKey(requireStoragePublicKey());
    },
    async ensureForPublicKey(publicKeyHex) {
      const runGeneration = requireRunGeneration();
      const response = await send({ kind: "admin", publicKeyHex, runGeneration, action: "ensure" }, timeoutMs);
      if (!response.ok) throw fail(response.error ?? "SQLite ensure failed", response.code === "storage_conflict" ? "storage_conflict" : "storage_provider_error");
    },
    async beginAssemblyForPublicKey(publicKeyHex, runGeneration) {
      const response = await send(
        { kind: "admin", publicKeyHex, runGeneration, action: "beginAssembly" },
        Math.min(timeoutMs, 3_000),
      );
      if (!response.ok) throw fail(response.error ?? "SQLite assembly authorization failed", response.code === "storage_conflict" ? "storage_conflict" : "storage_provider_error");
    },
    async endAssemblyForPublicKey(publicKeyHex, runGeneration) {
      const response = await send(
        { kind: "admin", publicKeyHex, runGeneration, action: "endAssembly" },
        Math.min(timeoutMs, 3_000),
      );
      if (!response.ok) throw fail(response.error ?? "SQLite assembly close failed", response.code === "storage_conflict" ? "storage_conflict" : "storage_provider_error");
    },
    async revokeForPublicKey(publicKeyHex, runGeneration) {
      // 显式撤销该运行绑定：Leader 终止 DB Worker 并记录撤销对；无 Leader 时
      // 短超时收口（无 Leader 即无 DB Worker 在役，旧请求将在新 Leader 处被拒）。
      const response = await send(
        { kind: "admin", publicKeyHex, runGeneration, action: "revoke" },
        Math.min(timeoutMs, 3_000),
      );
      if (!response.ok) throw fail(response.error ?? "SQLite revoke failed", response.code === "storage_conflict" ? "storage_conflict" : "storage_provider_error");
    },
    async deleteForPublicKey(publicKeyHex) {
      // 先关 Leader 的连接（admin close 回执即句柄已释放），再删池目录并核对。
      const runGeneration = options.runGeneration();
      const response = await send({ kind: "admin", publicKeyHex, ...(runGeneration ? { runGeneration } : {}), action: "close" }, timeoutMs).catch(() => undefined);
      void response;
      await removePool(publicKeyHex);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        clearInterval(entry.retryTimer);
        entry.reject(fail("SQLite client is closed"));
        pending.delete(id);
      }
      channel.close();
    },
  };
}
