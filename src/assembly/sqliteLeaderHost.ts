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
  /** 本 Leader 标签页可见的当前存储公钥（权威快照，解锁后才有）：普通业务/
   *  诊断请求必须与之相等才可进 Worker；管理员 ensure 在钱包创建先行阶段
   *  快照尚未发布时按墓碑规则单独判定（见 handleAdmin）。 */
  publicKeyHex: () => string | undefined;
  /** 本 Leader 标签页可见的当前运行代次：请求捕获的代次必须与之相等（同公钥退出重导后旧请求被拒）。 */
  runGeneration: () => string | undefined;
  /** 本 Leader 标签页可见的钱包状态：uninitialized 时普通业务/诊断请求一律拒绝（与首次启动未就绪严格区分）。 */
  vaultStatus: () => string | undefined;
  /** 订阅权威快照变化（session.state）：激活观察在事件到达时完成装配→激活交接，不依赖下一次数据库请求。 */
  subscribeIdentity?: (handler: () => void) => () => void;
}

function staleStorageError(message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code: "storage_unavailable" });
}

export function installSqliteLeaderHost(deps: SqliteLeaderHostDeps): () => void {
  const channel = new BroadcastChannel(SQLITE_CHANNEL);
  const diagChannel = new BroadcastChannel(SQLITE_DIAG_CHANNEL);
  let disposed = false;
  let leader = false;
  let releaseLock: (() => void) | undefined;
  let worker: Worker | null = null;
  let workerPublicKeyHex: string | null = null;
  let workerRunGeneration: string | null = null;
  // Coordinator 明确授权的装配窗口（admin beginAssembly/endAssembly）三状态：
  // prepared（仅 ensure 准备）→ assembling（beginAssembly 打开，phase=open）
  // → closing（endAssembly 标记收口：资格保留到激活观察为止，解决快照应用
  // 滞后）→ active（激活事件/观察关闭窗口，改走快照激活对）。
  // 窗口内仅该对业务请求可先行；revoke/新 beginAssembly 取代立即关闭窗口；
  // ensure 本身永不打开/恢复窗口。
  let assemblyPair: { publicKeyHex: string; runGeneration: string; phase: "open" | "closing"; baselineRunGeneration: string | null } | null = null;
  // 本 Leader 已观察到激活过的最近（公钥，代次）对：该对即使窗口记录残留
  // （endAssembly 未达）也不得再借装配窗口——它已作为正式运行存在并结束。
  let lastActivatedPair: { publicKeyHex: string; runGeneration: string } | null = null;
  let workerSeq = 0;
  const pending = new Map<string, { resolve: (r: SqliteWorkerResponse) => void; reject: (e: Error) => void }>();
  const inflight = new Map<string, Promise<SqliteWorkerResponse>>();
  const completed = new Map<string, SqliteWorkerResponse>();
  // 已关闭公钥墓碑：admin close 记录，成功 ensure 同公钥时清除
  // （保留钱包重置同公钥删后重建、退出重导同公钥续用）。迟到请求不得借此重建已清库。
  const closedPublicKeys = new Set<string>();
  // 已撤销的（公钥，运行代次）对：退出/运行终止时 admin revoke 记录并终止
  // DB Worker；快照尚未推进的延迟窗口内同对请求仍被拒，换代后新对不受影响。
  const revokedBindings = new Set<string>();
  const bindingKey = (publicKeyHex: string, runGeneration: string): string => `${publicKeyHex}\u0000${runGeneration}`;

  // 激活/失败观察（权威交接）：快照公钥+代次就绪即记录已激活对并关闭装配
  // 窗口；无活动公钥时，快照代次若已离开「装配基线代次」且不等于装配代次，
  // 说明装配已失败/运行已终止并进入新一代 locked/uninitialized——同样关闭
  // 窗口（失败出口），不再依赖显式 revoke 先行到达。由 session.state 订阅
  // 在事件到达时调用，也在每次核对时惰性调用。
  function observeSnapshotActivation(): void {
    const current = deps.publicKeyHex();
    const currentRun = deps.runGeneration();
    if (!current || !currentRun || currentRun === "boot") {
      if (!current && assemblyPair && currentRun && currentRun !== "boot"
        && currentRun !== assemblyPair.runGeneration
        && currentRun !== assemblyPair.baselineRunGeneration) {
        assemblyPair = null;
      }
      return;
    }
    lastActivatedPair = { publicKeyHex: current, runGeneration: currentRun };
    assemblyPair = null;
  }

  // 装配期只读门禁：仅已注册读语句（query 读语句、或全读步事务）可先行；
  // execute 与含写步的事务、未知域/语句一律拒绝。正常业务写必须等激活。
  function assemblyAllowsRpc(domain: string, rpc: Extract<SqliteChannelRequest, { kind: "exec" }>["rpc"]): boolean {
    const def = deps.domains.find((candidate) => candidate.pluginId === domain);
    if (!def) return false;
    const kindOf = (statementId: string): string | undefined => def.statements[statementId]?.kind;
    if (rpc.op === "query") return kindOf(rpc.statementId) === "read";
    if (rpc.op === "execute") return false;
    return rpc.steps.every((step) => kindOf(step.statementId) === "read");
  }

  // 业务/诊断请求的最终绑定核对。权限三状态（ensure 只做准备、从不授予业务权）：
  // 1) 已撤销对（退出/终止排空时显式 revoke，Worker 已终止）直接拒绝——
  //    快照发布延迟窗口亦然；
  // 2) active：快照公钥就绪时，请求（公钥，代次）必须与快照当前对相等；
  // 3) assembling（仅业务 exec，phase=open|closing）：快照无活动公钥时，
  //    仅 Coordinator 显式 beginAssembly 打开的在途对可先行，且该对从未
  //    被观察为已激活；closing 仅在激活观察时尚可保留资格（快照滞后）；
  // 4) 其余情形（locked/uninitialized/booting 且无装配窗口、已关闭窗口、
  //    代次与已知快照不符）一律拒绝——DB Worker 的既有绑定本身不构成
  //    业务授权，冷启动元数据读取必须走明确的装配窗口（步骤 3)。
  // 诊断（requireActivated）只走 2)，装配窗口不授予诊断权。
  function requireCurrentBinding(
    publicKeyHex: string,
    runGeneration: string,
    options: { allowAssembly: boolean; requireActivated?: boolean; domain?: string; rpc?: Extract<SqliteChannelRequest, { kind: "exec" }>["rpc"] },
  ): void {
    if (revokedBindings.has(bindingKey(publicKeyHex, runGeneration))) {
      throw staleStorageError("SQLite request run generation is revoked");
    }
    if (closedPublicKeys.has(publicKeyHex)) {
      throw staleStorageError("SQLite request public key is closed");
    }
    observeSnapshotActivation();
    const current = deps.publicKeyHex();
    const currentRun = deps.runGeneration();
    const knownRun = currentRun && currentRun !== "boot" ? currentRun : undefined;
    if (current && knownRun) {
      if (publicKeyHex !== current) {
        throw staleStorageError("SQLite request public key is not the current wallet public key");
      }
      if (runGeneration !== knownRun) {
        throw staleStorageError("SQLite request run generation is stale");
      }
      return;
    }
    if (options.requireActivated) {
      throw staleStorageError("SQLite diagnostics require an unlocked wallet");
    }
    if (!current && options.allowAssembly && assemblyPair
      && assemblyPair.publicKeyHex === publicKeyHex && assemblyPair.runGeneration === runGeneration
      && !(lastActivatedPair && lastActivatedPair.publicKeyHex === publicKeyHex
        && lastActivatedPair.runGeneration === runGeneration)) {
      if (!options.domain || !options.rpc || !assemblyAllowsRpc(options.domain, options.rpc)) {
        throw staleStorageError("SQLite assembly phase allows metadata reads only");
      }
      return;
    }
    if (knownRun && runGeneration !== knownRun) {
      throw staleStorageError("SQLite request run generation is stale");
    }
    if (deps.vaultStatus() === "uninitialized") {
      throw staleStorageError("SQLite request has no current wallet");
    }
    throw staleStorageError("SQLite request has no active run binding");
  }

  function terminateWorker(): void {
    if (!worker) return;
    try { worker.terminate(); } catch { /* 已结束 */ }
    worker = null;
    workerPublicKeyHex = null;
    workerRunGeneration = null;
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

  async function ensureWorker(publicKeyHex: string, runGeneration: string): Promise<Worker> {
    // 绑定按（公钥，运行代次）：同公钥换代次（退出重导/再次解锁）必须重启
    // Worker 重绑，在途旧请求随旧 Worker 一并拒绝，不在旧连接上续跑。
    if (worker && workerPublicKeyHex === publicKeyHex && workerRunGeneration === runGeneration) return worker;
    terminateWorker();
    const spawned = new Worker(new URL("../keymasterSqliteDb.worker.ts", import.meta.url), { type: "module" });
    worker = spawned;
    workerPublicKeyHex = publicKeyHex;
    workerRunGeneration = runGeneration;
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
      (requestId) => ({ kind: "init", requestId, publicKeyHex, runGeneration, domains: deps.domains }),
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
    // 普通业务请求先核对当前（公钥，运行代次）绑定：旧运行迟到请求直接
    // 拒绝，不终止当前 Worker、不按错误代次重开库。代次变化后的首个当前
    // 请求经 ensureWorker 重启 DB Worker 重绑到新代次。
    requireCurrentBinding(request.publicKeyHex, request.runGeneration, {
      allowAssembly: true, domain: request.domain, rpc: request.rpc,
    });
    await ensureWorker(request.publicKeyHex, request.runGeneration);
    if (workerPublicKeyHex !== request.publicKeyHex || workerRunGeneration !== request.runGeneration) {
      throw staleStorageError("SQLite worker binding changed during request");
    }
    return callWorker(
      (requestId) => ({
        kind: "exec",
        requestId,
        publicKeyHex: request.publicKeyHex,
        runGeneration: request.runGeneration,
        domain: request.domain,
        rpc: request.rpc,
      }),
    );
  }

  async function handleDiag(request: SqliteDiagRequest): Promise<SqliteWorkerResponse> {
    // 诊断只读既有连接：必须已激活（当前已解锁身份与运行绑定），装配窗口
    // 不授予诊断权；库不存在/未就绪直接报告，绝不触发建库等生命周期写。
    requireCurrentBinding(request.publicKeyHex, request.runGeneration, { allowAssembly: false, requireActivated: true });
    if (!worker || workerPublicKeyHex !== request.publicKeyHex || workerRunGeneration !== request.runGeneration) {
      throw staleStorageError("SQLite database is not ready for diagnostics");
    }
    return callWorker(
      (requestId) => ({
        kind: "diagnose",
        requestId,
        publicKeyHex: request.publicKeyHex,
        runGeneration: request.runGeneration,
        action: request.action,
        ...(request.table === undefined ? {} : { table: request.table }),
        ...(request.afterRowid === undefined ? {} : { afterRowid: request.afterRowid }),
        ...(request.offset === undefined ? {} : { offset: request.offset }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      }),
    );
  }

  /** 启动库已提交绑定中的公钥（快照未就绪时墓碑判定的权威依据）。 */
  async function bootstrapPublicKeyHex(): Promise<string | undefined> {
    try {
      const boot = await openBootstrapDatabase();
      try {
        const { key, instance } = await boot.readKeyAndInstance();
        if (!key || !instance || instance.record.state !== "committed") return undefined;
        return instance.record.publicKeyHex.toLowerCase();
      } finally {
        boot.close();
      }
    } catch {
      return undefined;
    }
  }

  async function handleAdmin(request: Extract<SqliteChannelRequest, { kind: "admin" }>): Promise<SqliteWorkerResponse> {
    if (request.action === "ensure") {
      // 生命周期命令单独判定：钱包创建在 Key 发布前先行 ensure（快照尚
      // undefined、新公钥未关闭）允许；已被 close 关闭的公钥仅当快照仍为
      // 该公钥（保留钱包重置同公钥重建、退出重导同公钥续用）才放行。冷启动
      // 恢复清理时快照尚未发布公钥：直接核对启动库已提交绑定，一致才放行
      // 重建，钱包已退出/清除（Key 与绑定已删）则拒绝，迟到 ensure 不得
      // 重建已清库。
      const current = deps.publicKeyHex();
      if (closedPublicKeys.has(request.publicKeyHex) && current !== request.publicKeyHex) {
        if (current !== undefined) {
          throw staleStorageError("SQLite public key is closed");
        }
        if (await bootstrapPublicKeyHex() !== request.publicKeyHex.toLowerCase()) {
          throw staleStorageError("SQLite public key is closed");
        }
      }
      if (current !== undefined && current !== request.publicKeyHex) {
        throw staleStorageError("SQLite public key is superseded by current wallet");
      }
      // ensure 只授予生命周期准备权限（建库/迁移/开连接），从不单独授予业务
      // 执行权——业务仍须过 requireCurrentBinding 的激活对或装配窗口。
      // ensure 必须携带捕获的运行代次并据此（重）绑定 Worker。快照已发布
      // 当前代次且 Worker 正绑定该代次时，旧代次 ensure 拒为 superseded，
      // 不得把 Worker 拉回旧绑定；快照未发布（创建/解锁装配先行）或 Worker
      // 已关闭（重置重建）时按请求代次重绑，由后续业务请求的快照核对收口。
      const runGeneration = request.runGeneration;
      if (!runGeneration) {
        throw staleStorageError("SQLite ensure run generation is not ready");
      }
      const currentRun = deps.runGeneration();
      if (current !== undefined && currentRun && runGeneration !== currentRun
        && worker && workerPublicKeyHex === current && workerRunGeneration === currentRun) {
        throw staleStorageError("SQLite ensure run generation is superseded by current wallet");
      }
      if (revokedBindings.has(bindingKey(request.publicKeyHex, runGeneration))) {
        throw staleStorageError("SQLite ensure run generation is revoked");
      }
      await ensureWorker(request.publicKeyHex, runGeneration);
      closedPublicKeys.delete(request.publicKeyHex);
      return { kind: "result", requestId: request.requestId, ok: true };
    }
    if (request.action === "beginAssembly" || request.action === "endAssembly") {
      // Coordinator 显式装配窗口：begin 打开（取代旧窗口）、end 关闭（仅当对
      // 相符）；窗口内容易失（仅本 Leader 内存），新 Leader 不继承——迟到
      // beginAssembly 无 Coordinator 装配上下文时不得恢复已结束运行的业务权，
      // 故 begin 还要求该对未被撤销且未被本 Leader 观察为已激活对。
      const runGeneration = request.runGeneration;
      if (!runGeneration) {
        throw staleStorageError("SQLite assembly run generation is not ready");
      }
      if (request.action === "beginAssembly") {
        if (revokedBindings.has(bindingKey(request.publicKeyHex, runGeneration))) {
          throw staleStorageError("SQLite assembly run generation is revoked");
        }
        if (lastActivatedPair && lastActivatedPair.publicKeyHex === request.publicKeyHex
          && lastActivatedPair.runGeneration === runGeneration) {
          throw staleStorageError("SQLite assembly run generation already activated");
        }
        observeSnapshotActivation();
        if (lastActivatedPair && lastActivatedPair.publicKeyHex === request.publicKeyHex
          && lastActivatedPair.runGeneration === runGeneration) {
          throw staleStorageError("SQLite assembly run generation already activated");
        }
        assemblyPair = {
          publicKeyHex: request.publicKeyHex, runGeneration, phase: "open",
          baselineRunGeneration: deps.runGeneration() ?? null,
        };
      } else if (assemblyPair && assemblyPair.publicKeyHex === request.publicKeyHex
        && assemblyPair.runGeneration === runGeneration) {
        // 真实状态变化：open → closing。closing 仍保留资格仅用于覆盖
        // endAssembly 已处理而页面快照尚未应用激活事件的短暂滞后；
        // 激活观察（订阅回调）到达即清除窗口并交接 active 权限——不依赖
        // 下一次数据库请求（订阅回调主动完成交接）。
        assemblyPair = { ...assemblyPair, phase: "closing" };
      }
      return { kind: "result", requestId: request.requestId, ok: true };
    }
    if (request.action === "revoke") {
      // 显式撤销旧运行绑定：记录撤销对并终止当前 DB Worker（在途请求随之
      // 被拒；未提交完的事务由 SQLite 原子性回滚）。不写公钥墓碑、不删池
      // 目录——同公钥以新代次重导时经 ensure 正常重绑续用。
      const runGeneration = request.runGeneration;
      if (runGeneration) revokedBindings.add(bindingKey(request.publicKeyHex, runGeneration));
      if (assemblyPair && assemblyPair.publicKeyHex === request.publicKeyHex
        && (!runGeneration || assemblyPair.runGeneration === runGeneration)) {
        assemblyPair = null;
      }
      if (worker && workerPublicKeyHex === request.publicKeyHex
        && (!runGeneration || workerRunGeneration === runGeneration)) {
        terminateWorker();
      }
      return { kind: "result", requestId: request.requestId, ok: true };
    }
    // close：先记墓碑，再让 Worker 正常关连接（同步句柄释放）并终止进程，
    // 池目录随后由请求方删除；墓碑阻止已关闭公钥的迟到请求重建库。
    closedPublicKeys.add(request.publicKeyHex);
    if (worker && workerPublicKeyHex === request.publicKeyHex) {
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

  // 权威激活订阅：session.state 到达时主动完成装配→激活交接（即使其后
  // 再无数据库请求，窗口资格也在此刻失效）。
  const unsubscribeIdentity = deps.subscribeIdentity?.(() => observeSnapshotActivation());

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
    unsubscribeIdentity?.();
    releaseLock?.();
    terminateWorker();
    channel.close();
    diagChannel.close();
  };
}
