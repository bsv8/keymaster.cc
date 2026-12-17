// Leader 标签页 DB 宿主：本标签页经 Web Lock 当选后独占持有专用 DB Worker，
// 并把 BroadcastChannel 上的语句请求转发给它；其余标签页与 Coordinator 只做客户端。
//
// 选举与恢复：锁随标签页关闭/刷新自动释放，队列中下一标签页当选并重开库
// （已提交数据由 SQLite 事务保证，半事务在重开时回滚，实测见技术验证）。
// 请求去重：客户端重发周期内同 requestId 只执行一次（在途合并；完成后回放结果）。
import type { SqliteWorkerResponse } from "@keymaster/runtime/storage";
import { openBootstrapDatabase, SQLITE_CHANNEL, SQLITE_DIAG_CHANNEL, SQLITE_LEADER_LOCK, isSqliteChannelRequest, isSqliteDiagRequest, type SqliteChannelRequest, type SqliteDiagRequest } from "@keymaster/runtime/storage";
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export interface SqliteLeaderHostDeps {
  domains: readonly SqliteDomainDefinition[];
  /** 本 Leader 标签页可见的当前钱包代次（权威快照）：普通业务/诊断请求
   *  必须与之相等才可进 Worker；管理员 ensure 在钱包创建先行阶段快照
   *  尚未发布时按墓碑规则单独判定（见 handleAdmin）。 */
  generation: () => string | undefined;
}

function staleGenerationError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "storage_unavailable" });
}

export function installSqliteLeaderHost(deps: SqliteLeaderHostDeps): () => void {
  const channel = new BroadcastChannel(SQLITE_CHANNEL);
  const diagChannel = new BroadcastChannel(SQLITE_DIAG_CHANNEL);
  let disposed = false;
  let leader = false;
  let releaseLock: (() => void) | undefined;
  let worker: Worker | null = null;
  let workerGeneration: string | null = null;
  let workerSeq = 0;
  const pending = new Map<string, { resolve: (r: SqliteWorkerResponse) => void; reject: (e: Error) => void }>();
  const inflight = new Map<string, Promise<SqliteWorkerResponse>>();
  const completed = new Map<string, SqliteWorkerResponse>();
  // 已注销/已关闭代次墓碑：admin close 记录，成功 ensure 同代次时清除
  // （保留钱包重置同代次删后重建）。旧代次迟到请求不得借此重建已清库。
  const closedGenerations = new Set<string>();

  function requireCurrentGeneration(generation: string): void {
    if (closedGenerations.has(generation)) {
      throw staleGenerationError("SQLite request generation is closed");
    }
    const current = deps.generation();
    if (current) {
      if (current !== generation) {
        throw staleGenerationError("SQLite request generation is not the current wallet generation");
      }
      return;
    }
    // 快照未就绪窗口（冷启动时页面快照落后于协调器真值）：仅放行 Worker
    // 已绑定代次的请求（生命周期 ensure 已先行完成）；其余由客户端重试
    // 或生命周期 ensure 收口，旧代次仍无法借此重开/重建数据库。
    if (!worker || workerGeneration !== generation) {
      throw staleGenerationError("SQLite request generation is not ready");
    }
  }

  function terminateWorker(): void {
    if (!worker) return;
    try { worker.terminate(); } catch { /* 已结束 */ }
    worker = null;
    workerGeneration = null;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error("SQLite DB worker terminated"));
    }
  }

  function callWorker(
    make: (requestId: string) => unknown,
  ): Promise<SqliteWorkerResponse> {
    return new Promise((resolve, reject) => {
      if (!worker) { reject(new Error("SQLite DB worker is not running")); return; }
      const requestId = `w${++workerSeq}`;
      pending.set(requestId, { resolve, reject });
      worker.postMessage(make(requestId));
    });
  }

  async function ensureWorker(generation: string): Promise<Worker> {
    if (worker && workerGeneration === generation) return worker;
    terminateWorker();
    const spawned = new Worker(new URL("../keymasterSqliteDb.worker.ts", import.meta.url), { type: "module" });
    worker = spawned;
    workerGeneration = generation;
    spawned.onmessage = (event: MessageEvent<SqliteWorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.kind !== "result") return;
      const entry = pending.get(msg.requestId);
      if (!entry) return;
      pending.delete(msg.requestId);
      entry.resolve(msg);
    };
    spawned.onerror = () => {
      for (const [id, entry] of pending) {
        pending.delete(id);
        entry.reject(new Error("SQLite DB worker failed"));
      }
    };
    const init = await callWorker(
      (requestId) => ({ kind: "init", requestId, generation, domains: deps.domains }),
    ).catch((e: unknown) => {
      throw e instanceof Error ? e : new Error(String(e));
    });
    if (!init.ok) {
      const message = init.error ?? "SQLite DB worker init failed";
      terminateWorker();
      throw new Error(message);
    }
    return spawned;
  }

  async function handleExec(request: Extract<SqliteChannelRequest, { kind: "exec" }>): Promise<SqliteWorkerResponse> {
    // 普通业务请求先核对当前钱包代次：旧标签页/旧代次迟到请求直接拒绝，
    // 不得终止当前 Worker 或按错误代次重开库。
    requireCurrentGeneration(request.generation);
    await ensureWorker(request.generation);
    if (workerGeneration !== request.generation) {
      throw staleGenerationError("SQLite worker generation changed during request");
    }
    return callWorker(
      (requestId) => ({
        kind: "exec",
        requestId,
        generation: request.generation,
        domain: request.domain,
        rpc: request.rpc,
      }),
    );
  }

  async function handleDiag(request: SqliteDiagRequest): Promise<SqliteWorkerResponse> {
    // 诊断只读既有连接：代次必须为当前钱包且 Worker 已由正常生命周期
    // 就绪；库不存在/未就绪直接报告，绝不触发建库、升级等生命周期写。
    requireCurrentGeneration(request.generation);
    if (!worker || workerGeneration !== request.generation) {
      throw staleGenerationError("SQLite database is not ready for diagnostics");
    }
    return callWorker(
      (requestId) => ({
        kind: "diagnose",
        requestId,
        generation: request.generation,
        action: request.action,
        ...(request.table === undefined ? {} : { table: request.table }),
        ...(request.afterRowid === undefined ? {} : { afterRowid: request.afterRowid }),
        ...(request.offset === undefined ? {} : { offset: request.offset }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      }),
    );
  }

  /** 启动库 network.json 中的代次（快照未就绪时墓碑判定的权威依据）。 */
  async function bootstrapGeneration(): Promise<string | undefined> {
    try {
      const boot = await openBootstrapDatabase();
      try {
        const files = await boot.readFiles();
        const bytes = files.network?.bytes;
        if (!bytes) return undefined;
        const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        const generation = (parsed as { walletGeneration?: unknown } | null)?.walletGeneration;
        return typeof generation === "string" ? generation : undefined;
      } finally {
        boot.close();
      }
    } catch {
      return undefined;
    }
  }

  async function handleAdmin(request: Extract<SqliteChannelRequest, { kind: "admin" }>): Promise<SqliteWorkerResponse> {
    if (request.action === "ensure") {
      // 生命周期命令单独判定：钱包创建在双文件发布前先行 ensure（快照尚
      // undefined，新代次未关闭）允许；已被 close 关闭的代次仅当快照仍为
      // 该代次（保留钱包重置同代次重建）才放行。冷启动恢复清理时快照
      // 尚未发布代次：直接核对启动库双文件代次，一致才放行重建，钱包
      // 已注销（双文件已删）则拒绝，迟到 ensure 不得重建已清库。
      const current = deps.generation();
      if (closedGenerations.has(request.generation) && current !== request.generation) {
        if (current !== undefined) {
          throw staleGenerationError("SQLite generation is closed");
        }
        if (await bootstrapGeneration() !== request.generation) {
          throw staleGenerationError("SQLite generation is closed");
        }
      }
      if (current !== undefined && current !== request.generation) {
        throw staleGenerationError("SQLite generation is superseded by current wallet");
      }
      await ensureWorker(request.generation);
      closedGenerations.delete(request.generation);
      return { kind: "result", requestId: request.requestId, ok: true };
    }
    // close：先记墓碑，再让 Worker 正常关连接（同步句柄释放）并终止进程，
    // 池目录随后由请求方删除；墓碑阻止旧代次请求在删除后重建库。
    closedGenerations.add(request.generation);
    if (worker && workerGeneration === request.generation) {
      await callWorker(
        (requestId) => ({ kind: "close", requestId }),
      ).catch(() => undefined);
      terminateWorker();
    }
    return { kind: "result", requestId: request.requestId, ok: true };
  }

  function dedup<T>(requestId: string, run: () => Promise<T>): Promise<T> {
    const done = completed.get(requestId) as T | undefined;
    if (done !== undefined) return Promise.resolve(done);
    const existing = inflight.get(requestId) as Promise<T> | undefined;
    if (existing) return existing;
    const promise = run().then(
      (value) => {
        inflight.delete(requestId);
        completed.set(requestId, value as never);
        setTimeout(() => completed.delete(requestId), 60_000);
        return value;
      },
      (error: unknown) => { inflight.delete(requestId); throw error; },
    );
    inflight.set(requestId, promise as Promise<never>);
    return promise;
  }

  diagChannel.onmessage = (event: MessageEvent) => {
    if (disposed || !leader) return;
    const request = event.data as unknown;
    if (!isSqliteDiagRequest(request)) return;
    void dedup(`diag:${request.requestId}`, async () => {
      try {
        return await handleDiag(request);
      } catch (e) {
        return {
          kind: "result" as const,
          requestId: request.requestId,
          ok: false,
          code: (e as { code?: string }).code ?? "storage_provider_error",
          error: e instanceof Error ? e.message : String(e),
        } satisfies SqliteWorkerResponse;
      }
    }).then((response) => {
      try {
        diagChannel.postMessage({ kind: "result", requestId: request.requestId, ok: response.ok, results: response.results, error: response.error, code: response.code });
      } catch { /* 通道关闭中 */ }
    }, () => undefined);
  };

  channel.onmessage = (event: MessageEvent) => {
    if (disposed || !leader) return;
    const request = event.data as unknown;
    if (!isSqliteChannelRequest(request)) return;
    const respond = (response: SqliteWorkerResponse) => {
      try {
        channel.postMessage({ kind: "result", requestId: request.requestId, ok: response.ok, results: response.results, error: response.error, code: response.code });
      } catch { /* 通道关闭中 */ }
    };
    void dedup(request.requestId, async () => {
      try {
        return request.kind === "exec" ? await handleExec(request) : await handleAdmin(request);
      } catch (e) {
        return {
          kind: "result" as const,
          requestId: request.requestId,
          ok: false,
          code: (e as { code?: string }).code ?? "storage_provider_error",
          error: e instanceof Error ? e.message : String(e),
        } satisfies SqliteWorkerResponse;
      }
    }).then(respond, () => undefined);
  };

  // Web Lock 选举：回调仅 Leader 执行，回调 Promise 未 settled 即持续持有。
  const locks = (globalThis as { navigator?: Navigator }).navigator?.locks;
  if (locks) {
    const held = new Promise<void>((resolve) => { releaseLock = resolve; });
    void locks.request(SQLITE_LEADER_LOCK, { mode: "exclusive" }, async () => {
      leader = true;
      try {
        await held;
      } finally {
        leader = false;
        terminateWorker();
      }
    }).catch(() => undefined);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    leader = false;
    releaseLock?.();
    terminateWorker();
    channel.close();
    diagChannel.close();
  };
}
