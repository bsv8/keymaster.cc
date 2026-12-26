// 外部 keymaster-bitfs 包的 BitfsStore 端口实现：把其路径式 get/put/delete/list
// 映射到共享 SQLite bitfs 域的同一批表（会话/证据、采购任务、下载计划、资金账本、
// 交易外发、调度快照），暂存字节走 OPFS bitfs-staging 区，与窗口内容暂存共用布局。
// 条件写冲突统一以 storage_conflict 分类抛出，保证外部包 CAS 重试循环识别。
import { validateStoragePublicKeyHex } from "@keymaster/contracts";
import type { SqliteDomainClient, SqliteStep, SqliteValue } from "@keymaster/contracts";
import { dbConflict, isDbConflict, sameJson } from "../storage/rowStore.js";
import { createBitfsOpfsStaging, createBitfsSeedBlockIndexCache, deleteBitfsOpfsBlock, ensureBitfsDiskStaging, type BitfsDiskStagingWiring } from "./windowContent.js";

const DOMAIN = "bitfs";

export interface BitfsStorePortObject {
  bytes: Uint8Array;
  revision: string;
}

const enc = (value: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
const dec = (bytes: Uint8Array): Record<string, unknown> => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;

function cleanFundingRecord<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) out[key] = v;
  return out as T;
}

type JsonRecord = Record<string, unknown>;

function unsupported(path: string): never {
  throw new Error(`BitFS store port path is unsupported: ${path}`);
}

export function createBitfsStorePort(client: SqliteDomainClient, publicKeyHex: () => string | undefined, disk?: BitfsDiskStagingWiring, network?: () => "main" | "test") {
  // 网络盖章：会话/资金交易/交易发件箱/采购任务/下载计划按当前运行网络分行；
  // 无提供方时列表跨网（清理路径），写入拒绝无网络归属的行。
  const stampNetwork = (preferred?: string): "main" | "test" => {
    const stamped = preferred === "main" || preferred === "test" ? preferred : network?.();
    if (stamped !== "main" && stamped !== "test") throw new Error("BitFS store port network unavailable");
    return stamped;
  };
  const listNetwork = (): "main" | "test" | null => network?.() ?? null;
  const staging = createBitfsOpfsStaging(publicKeyHex);
  // 任务级 Seed 位置索引缓存：建图一次，后续块查表（不再逐块重扫 Seed）。
  const seedIndexCache = createBitfsSeedBlockIndexCache();
  const conflict = (message: string): Error => dbConflict(message);
  const casStep = (step: SqliteStep): SqliteStep => ({ ...step, expectChanges: 1 });
  const transactCas = async (steps: SqliteStep[], message: string): Promise<void> => {
    try {
      await client.transact(DOMAIN, steps);
    } catch (error) {
      if (isDbConflict(error)) throw conflict(message);
      throw error;
    }
  };

  // ---- sessions / evidence ----
  const sessionRecordFromRow = (row: Record<string, unknown>, evidence: readonly string[]): JsonRecord => {
    const opt = (key: string): string | undefined => row[key] === null || row[key] === undefined ? undefined : String(row[key]);
    const record: JsonRecord = {
      sessionId: String(row.session_id),
      role: String(row.role),
      ownerPublicKeyHex: String(row.owner_public_key_hex),
      counterpartyPublicKeyHex: String(row.counterparty_public_key_hex),
      seedHashHex: String(row.seed_hash),
      generation: Number(row.generation),
      phase: String(row.phase),
      evidence: [...evidence],
      revision: Number(row.revision),
      updatedAt: new Date(Number(row.updated_at_ms)).toISOString(),
    };
    if (opt("runtime_instance_id") !== undefined) record.runtimeInstanceId = opt("runtime_instance_id");
    if (opt("pending_txid") !== undefined) record.pendingTxid = opt("pending_txid");
    if (opt("pending_authorization_id") !== undefined) record.pendingAuthorizationId = opt("pending_authorization_id");
    if (opt("deadline_unix_seconds") !== undefined) record.deadlineUnixSeconds = opt("deadline_unix_seconds");
    if (row.refund_lock_time !== null && row.refund_lock_time !== undefined) record.refundLockTime = Number(row.refund_lock_time);
    if (opt("created_at") !== undefined) record.createdAt = opt("created_at");
    if (opt("failure_code") !== undefined) record.failureCode = opt("failure_code");
    if (opt("failure_message") !== undefined) record.failureMessage = opt("failure_message");
    if (opt("replaced_by_session_id") !== undefined) record.replacedBySessionId = opt("replaced_by_session_id");
    return record;
  };
  const sessionGet = async (id: string): Promise<BitfsStorePortObject | undefined> => {
    const rows = await client.query(DOMAIN, "bitfs.getSession", [id]);
    if (!rows[0]) return undefined;
    const evidenceRows = await client.query(DOMAIN, "bitfs.listSessionEvidenceNames", [id]);
    const record = sessionRecordFromRow(rows[0], evidenceRows.map((row) => String(row.name)));
    return { bytes: enc({ format: "keymaster.bitfs-session", version: 1, ...record }), revision: String(rows[0].revision) };
  };
  const sessionPut = async (id: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, ...record } = value;
    void _f; void _v;
    const existingRows = await client.query(DOMAIN, "bitfs.getSession", [id]);
    const existing = existingRows[0] ? { revision: Number(existingRows[0].revision) } : undefined;
    if (options?.ifNoneMatch === true && existing) throw conflict("BitFS session already exists");
    if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw conflict("BitFS session revision changed");
    const revision = typeof record.revision === "number" ? record.revision : (existing?.revision ?? 0) + 1;
    const params: SqliteValue[] = [
      id, record.role as string, record.phase as string,
      typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : 0,
      record.seedHashHex as string, record.ownerPublicKeyHex as string,
      typeof record.counterpartyPublicKeyHex === "string" ? record.counterpartyPublicKeyHex : "",
      typeof record.generation === "number" ? record.generation : 0,
      typeof record.runtimeInstanceId === "string" ? record.runtimeInstanceId : null,
      typeof record.pendingTxid === "string" ? record.pendingTxid : null,
      typeof record.pendingAuthorizationId === "string" ? record.pendingAuthorizationId : null,
      typeof record.deadlineUnixSeconds === "string" ? record.deadlineUnixSeconds : null,
      typeof record.refundLockTime === "number" ? record.refundLockTime : null,
      revision,
      typeof record.createdAt === "string" ? record.createdAt : null,
      typeof record.failureCode === "string" ? record.failureCode : null,
      typeof record.failureMessage === "string" ? record.failureMessage : null,
      typeof record.replacedBySessionId === "string" ? record.replacedBySessionId : null,
      existingRows[0]?.network === "main" || existingRows[0]?.network === "test" ? String(existingRows[0].network) : stampNetwork(typeof record.network === "string" ? record.network : undefined),
    ];
    const evidenceNames = Array.isArray(record.evidence) ? record.evidence.map((name) => String(name)) : [];
    const evidenceSteps: SqliteStep[] = [
      { statementId: "bitfs.deleteSessionEvidenceNames", params: [id] },
      ...evidenceNames.map((name, ord) => ({ statementId: "bitfs.insertSessionEvidenceName", params: [id, ord, name] as SqliteValue[] })),
    ];
    if (existing) {
      await transactCas([casStep({ statementId: "bitfs.upsertSessionCas", params: [...params, existing.revision] }), ...evidenceSteps], "BitFS session revision changed");
    } else {
      try {
        await client.transact(DOMAIN, [casStep({ statementId: "bitfs.insertSession", params }), ...evidenceSteps]);
      } catch (error) {
        if (isDbConflict(error) || await client.query(DOMAIN, "bitfs.getSession", [id]).then((r) => r[0] !== undefined).catch(() => false)) {
          throw conflict("BitFS session already exists");
        }
        throw error;
      }
    }
    return { revision: String(revision) };
  };

  // ---- purchase tasks aggregate ----
  interface TaskRow { taskId: string; seedHashHex: string; state: string; createdAtMs: number; revision: number; seq: number; record: JsonRecord }
  const purchaseTaskRecordFromRow = (row: Record<string, unknown>, sessionIds: readonly string[]): JsonRecord => {
    const opt = (key: string) => row[key] === null || row[key] === undefined ? undefined : String(row[key]);
    return cleanFundingRecord({
      taskId: String(row.task_id),
      demandId: String(row.demand_id),
      state: String(row.state),
      endReason: opt("end_reason"),
      createdAt: new Date(Number(row.created_at_ms)).toISOString(),
      endedAt: opt("ended_at"),
      sessionIds: [...sessionIds],
      legacyPlan: row.legacy_plan === null || row.legacy_plan === undefined || Number(row.legacy_plan) === 0 ? undefined : true,
    });
  };
  const loadTaskRows = async (seed: string): Promise<TaskRow[]> => {
    const [rows, sessionRows] = await Promise.all([
      client.query(DOMAIN, "bitfs.listPurchaseTasksBySeed", [listNetwork(), listNetwork(), seed]),
      client.query(DOMAIN, "bitfs.listPurchaseTaskSessions"),
    ]);
    const sessionsByTask = new Map<string, string[]>();
    for (const row of sessionRows) {
      const taskId = String(row.task_id);
      (sessionsByTask.get(taskId) ?? sessionsByTask.set(taskId, []).get(taskId)!).push(String(row.session_id));
    }
    const parsed = rows.map((row) => ({
      taskId: String(row.task_id),
      seedHashHex: String(row.seed_hash),
      state: String(row.state),
      createdAtMs: Number(row.created_at_ms),
      revision: Number(row.revision),
      seq: Number(row.seq),
      record: purchaseTaskRecordFromRow(row, sessionsByTask.get(String(row.task_id)) ?? []),
    }));
    parsed.sort((a, b) => a.seq - b.seq);
    return parsed;
  };
  const taskAggregateRevision = (rows: TaskRow[]): number => rows.reduce((max, row) => Math.max(max, row.revision), 0);
  const purchaseTasksGet = async (seed: string): Promise<BitfsStorePortObject | undefined> => {
    const rows = await loadTaskRows(seed);
    if (rows.length === 0) return undefined;
    return { bytes: enc({ version: 1, seedHashHex: seed, revision: taskAggregateRevision(rows), tasks: rows.map((row) => row.record) }), revision: String(taskAggregateRevision(rows)) };
  };
  const purchaseTasksPut = async (seed: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const tasks = (value.tasks as JsonRecord[] | undefined) ?? [];
    // 与本地仓储共用登记行：条件检查（含跨标签页并发）收敛为单次 transact + 冲突重试由调用方 CAS 循环承担。
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const rows = await loadTaskRows(seed);
      if (options?.ifNoneMatch === true && rows.length > 0) throw conflict("BitFS purchase tasks already exist");
      if (options?.ifRevision !== undefined && String(taskAggregateRevision(rows)) !== options.ifRevision) throw conflict("BitFS purchase tasks revision changed");
      const before = new Map(rows.map((row) => [row.taskId, row]));
      const afterIds = new Set<string>();
      let maxSeq = rows.length ? Math.max(...rows.map((row) => row.seq)) : -1;
      const steps: SqliteStep[] = [];
      for (const task of tasks) {
        const taskId = String(task.taskId);
        afterIds.add(taskId);
        const prior = before.get(taskId);
        if (prior && sameJson(prior.record, task)) continue;
        steps.push(casStep({
          statementId: "bitfs.upsertPurchaseTaskCas",
          params: [
            taskId, seed, String(task.demandId ?? ""),
            String(task.state),
            typeof task.endReason === "string" ? task.endReason : null,
            typeof task.createdAt === "string" ? Date.parse(task.createdAt) : 0,
            typeof task.endedAt === "string" ? task.endedAt : null,
            (prior?.revision ?? 0) + 1, prior?.seq ?? ++maxSeq, task.legacyPlan === true ? 1 : null,
            stampNetwork(), prior?.revision ?? 0,
          ],
        }));
        steps.push({ statementId: "bitfs.deletePurchaseTaskSessions", params: [taskId] });
        ((task.sessionIds ?? []) as unknown[]).forEach((sessionId, ord) => {
          steps.push({ statementId: "bitfs.insertPurchaseTaskSession", params: [taskId, ord, String(sessionId)] });
        });
      }
      for (const row of rows) if (!afterIds.has(row.taskId)) steps.push({ statementId: "bitfs.deletePurchaseTask", params: [row.taskId] });
      try {
        if (steps.length) await client.transact(DOMAIN, steps);
      } catch (error) {
        if (!isDbConflict(error) || attempt === 7) {
          if (isDbConflict(error)) throw conflict("BitFS purchase tasks revision changed");
          throw error;
        }
        continue;
      }
      const next = taskAggregateRevision([...before.values()].map((row) => ({ ...row, revision: afterIds.has(row.taskId) ? row.revision + 1 : row.revision }) as TaskRow));
      return { revision: String(Math.max(next, ...tasks.map((task) => (before.get(String(task.taskId))?.revision ?? 0) + 1), 0)) };
    }
    throw conflict("BitFS purchase tasks revision changed");
  };

  // ---- download plan aggregate ----
  // SDK 条件写成功后还会逐字节回读。登记池和追加可选字段会改变 JSON 键序。
  // 只保留本端口写入的字段顺序，值和字段集合始终来自同一事务的 SQLite 快照。
  const planOrders = new Map<string, { revision: number; keys: string[]; pools: Map<string, string[]> }>();
  const inWriteOrder = (row: JsonRecord, keys?: string[]): JsonRecord => {
    if (!keys) return row;
    const ordered: JsonRecord = {};
    for (const key of keys) if (Object.hasOwn(row, key)) ordered[key] = row[key];
    return { ...ordered, ...row };
  };
  const loadPlan = async (taskKey: string): Promise<JsonRecord | undefined> => {
    const [metaResult, poolResult, blockResult, hashResult, blockedResult, dispatchResult] = await client.transact(DOMAIN, [
      { statementId: "bitfs.getDownloadPlan", params: [taskKey] },
      { statementId: "bitfs.listPlanPools", params: [taskKey] },
      { statementId: "bitfs.listPlanBlocks", params: [taskKey] },
      { statementId: "bitfs.listPlanBlockHashes", params: [taskKey] },
      { statementId: "bitfs.listPlanBlockedHashes", params: [taskKey] },
      { statementId: "bitfs.listPlanPoolDispatch", params: [taskKey] },
    ]);
    const metaRow = metaResult?.rows[0];
    if (!metaRow) return undefined;
    const written = planOrders.get(taskKey);
    const order = written?.revision === Number(metaRow.revision) ? written : undefined;
    const dispatchBySession = new Map<string, string[]>();
    for (const row of dispatchResult?.rows ?? []) {
      const sessionId = String(row.session_id);
      (dispatchBySession.get(sessionId) ?? dispatchBySession.set(sessionId, []).get(sessionId)!).push(String(row.content_id));
    }
    const pools: JsonRecord = {};
    for (const row of poolResult?.rows ?? []) {
      const dispatch = dispatchBySession.get(String(row.session_id)) ?? [];
      pools[String(row.session_id)] = inWriteOrder(cleanFundingRecord({
        sessionId: String(row.session_id),
        sellerPublicKeyHex: String(row.seller_public_key_hex),
        fullBlockPriceSatoshis: String(row.full_block_price_satoshis),
        seedPriceSatoshis: String(row.seed_price_satoshis),
        contentBudgetSatoshis: String(row.content_budget_satoshis),
        seedBudgetSatoshis: String(row.seed_budget_satoshis),
        seedBudgetReserved: Number(row.seed_budget_reserved) !== 0,
        blockBudgetSatoshis: String(row.block_budget_satoshis),
        seedCommittedSatoshis: String(row.seed_committed_satoshis),
        blockCommittedSatoshis: String(row.block_committed_satoshis),
        committedSatoshis: String(row.committed_satoshis),
        recentBytesPerSecond: row.recent_bytes_per_second === null || row.recent_bytes_per_second === undefined ? null : String(row.recent_bytes_per_second),
        active: Number(row.active) !== 0,
        closed: Number(row.closed) !== 0,
        retired: row.retired === null || row.retired === undefined ? undefined : Number(row.retired) !== 0,
        inFlightBlockHashHex: row.in_flight_block_hash_hex === null || row.in_flight_block_hash_hex === undefined ? undefined : String(row.in_flight_block_hash_hex),
        dispatch: dispatch.length ? dispatch : undefined,
      }), order?.pools.get(String(row.session_id)));
    }
    const blocks: JsonRecord = {};
    for (const row of blockResult?.rows ?? []) {
      blocks[String(row.block_hash)] = cleanFundingRecord({
        sessionId: String(row.session_id),
        state: String(row.state),
        paidSatoshis: row.paid_satoshis === null || row.paid_satoshis === undefined ? undefined : String(row.paid_satoshis),
        reused: row.reused === null || row.reused === undefined || Number(row.reused) === 0 ? undefined : true,
      });
    }
    const opt = (key: string) => metaRow[key] === null || metaRow[key] === undefined ? undefined : String(metaRow[key]);
    return inWriteOrder({
      format: "keymaster.bitfs-buyer-download-plan", version: 2,
      ownerPublicKeyHex: String(metaRow.owner_public_key_hex), seedHashHex: String(metaRow.seed_hash),
      fileSizeBytes: String(metaRow.file_size_bytes), recommendedFilename: String(metaRow.recommended_filename),
      ...(opt("seed_owner_session_id") === undefined ? {} : { seedOwnerSessionId: opt("seed_owner_session_id") }),
      seedCompleted: Number(metaRow.seed_completed) !== 0,
      ...(Number(metaRow.has_block_hashes) !== 0 ? { blockHashesHex: (hashResult?.rows ?? []).map((r) => String(r.block_hash)) } : {}),
      ...(Number(metaRow.has_blocked_hashes) !== 0 ? { blockedHashes: (blockedResult?.rows ?? []).map((r) => String(r.block_hash)) } : {}),
      blocks, fileComplete: Number(metaRow.file_complete) !== 0, stopRequested: Number(metaRow.stop_requested) !== 0,
      revision: Number(metaRow.revision), priority: String(metaRow.priority), pools,
    }, order?.keys);
  };
  const planTaskKeyOf = (seed: string, taskId: string | undefined): string => taskId === undefined ? seed : `${seed}/${taskId}`;
  const downloadPlanGet = async (seed: string, taskId: string | undefined): Promise<BitfsStorePortObject | undefined> => {
    const plan = await loadPlan(planTaskKeyOf(seed, taskId));
    return plan === undefined ? undefined : { bytes: enc(plan), revision: String(plan.revision) };
  };
  const downloadPlanPut = async (seed: string, taskId: string | undefined, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, ...plan } = value;
    void _f; void _v;
    const taskKey = planTaskKeyOf(seed, taskId);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = await loadPlan(taskKey);
      if (options?.ifNoneMatch === true && current) throw conflict("BitFS download plan already exists");
      if (options?.ifRevision !== undefined && String(current?.revision) !== options.ifRevision) throw conflict("BitFS download plan revision changed");
      const revision = typeof plan.revision === "number" ? plan.revision : Number(current?.revision ?? 0) + 1;
      const { blocks: _b, pools: _p, revision: _r, ...metaSource } = plan;
      void _b; void _p; void _r;
      {
        const poolsValue = (plan.pools ?? {}) as JsonRecord;
        const beforePools = (current?.pools ?? {}) as JsonRecord;
        const priorPoolRows = await client.query(DOMAIN, "bitfs.listPlanPools", [taskKey]);
        const priorPoolOrds = new Map(priorPoolRows.map((row) => [String(row.session_id), Number(row.ord)]));
        let maxPoolOrd = priorPoolRows.length ? Math.max(...priorPoolRows.map((row) => Number(row.ord))) : -1;
        const blocksValue = (plan.blocks ?? {}) as JsonRecord;
        const beforeBlocks = (current?.blocks ?? {}) as JsonRecord;
        const priorBlockRows = await client.query(DOMAIN, "bitfs.listPlanBlocks", [taskKey]);
        const priorBlockOrds = new Map(priorBlockRows.map((row) => [String(row.block_hash), Number(row.ord)]));
        let maxBlockOrd = priorBlockRows.length ? Math.max(...priorBlockRows.map((row) => Number(row.ord))) : -1;
        const steps: SqliteStep[] = [];
        const metaParams: SqliteValue[] = [
          taskKey, revision,
          typeof metaSource.ownerPublicKeyHex === "string" ? metaSource.ownerPublicKeyHex : "",
          typeof metaSource.seedHashHex === "string" ? metaSource.seedHashHex : seed,
          typeof metaSource.fileSizeBytes === "string" ? metaSource.fileSizeBytes : String(metaSource.fileSizeBytes ?? "0"),
          typeof metaSource.recommendedFilename === "string" ? metaSource.recommendedFilename : "",
          typeof metaSource.seedOwnerSessionId === "string" ? metaSource.seedOwnerSessionId : null,
          metaSource.seedCompleted === true ? 1 : 0,
          metaSource.fileComplete === true ? 1 : 0,
          metaSource.stopRequested === true ? 1 : 0,
          typeof metaSource.priority === "string" ? metaSource.priority : "price",
          Array.isArray(metaSource.blockHashesHex) ? 1 : 0,
          Array.isArray(metaSource.blockedHashes) ? 1 : 0,
          stampNetwork(typeof current?.network === "string" ? current.network : undefined),
        ];
        if (current) {
          steps.push(casStep({
            statementId: "bitfs.upsertDownloadPlanCas",
            params: [...metaParams, Number(current.revision)],
          }));
        } else {
          steps.push(casStep({
            statementId: "bitfs.insertDownloadPlan",
            params: metaParams,
          }));
        }
        if (!sameJson((current?.blockHashesHex ?? undefined), metaSource.blockHashesHex ?? undefined)) {
          steps.push({ statementId: "bitfs.deletePlanBlockHashes", params: [taskKey] });
          ((metaSource.blockHashesHex ?? []) as unknown[]).forEach((blockHash, ord) => {
            steps.push({ statementId: "bitfs.insertPlanBlockHash", params: [taskKey, ord, String(blockHash)] });
          });
        }
        if (!sameJson((current?.blockedHashes ?? undefined), metaSource.blockedHashes ?? undefined)) {
          steps.push({ statementId: "bitfs.deletePlanBlockedHashes", params: [taskKey] });
          ((metaSource.blockedHashes ?? []) as unknown[]).forEach((blockHash, ord) => {
            steps.push({ statementId: "bitfs.insertPlanBlockedHash", params: [taskKey, ord, String(blockHash)] });
          });
        }
        for (const [sessionId, pool] of Object.entries(poolsValue)) {
          if (!sameJson(beforePools[sessionId], pool)) {
            const ord = priorPoolOrds.get(sessionId) ?? ++maxPoolOrd;
            const poolRecord = pool as JsonRecord;
            steps.push({
              statementId: "bitfs.upsertPlanPool",
              params: [taskKey, sessionId, ord,
                String(poolRecord.sellerPublicKeyHex ?? ""), String(poolRecord.fullBlockPriceSatoshis ?? ""),
                String(poolRecord.seedPriceSatoshis ?? ""), String(poolRecord.contentBudgetSatoshis ?? ""),
                String(poolRecord.seedBudgetSatoshis ?? ""), poolRecord.seedBudgetReserved === true ? 1 : 0,
                String(poolRecord.blockBudgetSatoshis ?? ""), String(poolRecord.seedCommittedSatoshis ?? ""),
                String(poolRecord.blockCommittedSatoshis ?? ""), String(poolRecord.committedSatoshis ?? ""),
                typeof poolRecord.recentBytesPerSecond === "string" ? poolRecord.recentBytesPerSecond : null,
                poolRecord.active === true ? 1 : 0, poolRecord.closed === true ? 1 : 0,
                poolRecord.retired === undefined ? null : poolRecord.retired === true ? 1 : 0,
                typeof poolRecord.inFlightBlockHashHex === "string" ? poolRecord.inFlightBlockHashHex : null],
            });
            steps.push({ statementId: "bitfs.deletePlanPoolDispatch", params: [taskKey, sessionId] });
            ((poolRecord.dispatch ?? []) as unknown[]).forEach((contentId, dispatchOrd) => {
              steps.push({ statementId: "bitfs.insertPlanPoolDispatch", params: [taskKey, sessionId, dispatchOrd, String(contentId)] });
            });
          }
        }
        for (const sessionId of Object.keys(beforePools)) {
          if (!(sessionId in poolsValue)) steps.push({ statementId: "bitfs.deletePlanPool", params: [taskKey, sessionId] });
        }
        for (const [blockHashHex, block] of Object.entries(blocksValue)) {
          if (!sameJson(beforeBlocks[blockHashHex], block)) {
            const ord = priorBlockOrds.get(blockHashHex) ?? ++maxBlockOrd;
            const blockRecord = block as JsonRecord;
            steps.push({
              statementId: "bitfs.upsertPlanBlock",
              params: [taskKey, blockHashHex, ord, String(blockRecord.sessionId ?? ""), String(blockRecord.state ?? ""),
                typeof blockRecord.paidSatoshis === "string" ? blockRecord.paidSatoshis : null,
                blockRecord.reused === true ? 1 : null],
            });
          }
        }
        for (const blockHashHex of Object.keys(beforeBlocks)) {
          if (!(blockHashHex in blocksValue)) steps.push({ statementId: "bitfs.deletePlanBlock", params: [taskKey, blockHashHex] });
        }
        try {
          await client.transact(DOMAIN, steps);
          planOrders.set(taskKey, {
            revision, keys: Object.keys(value),
            pools: new Map(Object.entries(poolsValue).map(([id, pool]) => [id, Object.keys(pool as JsonRecord)])),
          });
          return { revision: String(revision) };
        } catch (error) {
          if (!isDbConflict(error) || attempt === 7) {
            if (isDbConflict(error)) throw conflict("BitFS download plan revision changed");
            throw error;
          }
        }
      }
    }
    throw conflict("BitFS download plan revision changed");
  };

  // ---- funding account aggregate ----
  const fundingGet = async (network: string, seed: string): Promise<BitfsStorePortObject | undefined> => {
    const [accountResult, utxoResult, poolResult, poolInputsResult, txResult, txInputsResult, txOutputsResult] = await client.transact(DOMAIN, [
      { statementId: "bitfs.getFundingAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingUtxosByAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingPoolsByAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingPoolInputsByAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingTransactionsByAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingTxInputsByAccount", params: [network, seed] },
      { statementId: "bitfs.listFundingTxOutputsByAccount", params: [network, seed] },
    ]);
    const row = accountResult?.rows[0];
    if (!row) return undefined;
    const poolInputs = new Map<string, string[]>();
    for (const input of poolInputsResult?.rows ?? []) {
      const poolId = String(input.pool_id);
      (poolInputs.get(poolId) ?? poolInputs.set(poolId, []).get(poolId)!).push(String(input.outpoint));
    }
    const txInputs = new Map<string, string[]>();
    for (const input of txInputsResult?.rows ?? []) {
      const txid = String(input.txid);
      (txInputs.get(txid) ?? txInputs.set(txid, []).get(txid)!).push(String(input.outpoint));
    }
    const txOutputs = new Map<string, JsonRecord[]>();
    for (const output of txOutputsResult?.rows ?? []) {
      const txid = String(output.txid);
      (txOutputs.get(txid) ?? txOutputs.set(txid, []).get(txid)!).push({
        txid: String(output.output_txid), vout: Number(output.vout),
        valueSatoshis: String(output.value_satoshis), scriptHex: String(output.script_hex),
      });
    }
    const opt = (r: Record<string, unknown>, key: string) => r[key] === null || r[key] === undefined ? undefined : String(r[key]);
    const pools = (poolResult?.rows ?? []).map((poolRow) => cleanFundingRecord({
      poolId: String(poolRow.pool_id),
      fundingTxid: String(poolRow.funding_txid),
      openingOutpoint: String(poolRow.opening_outpoint),
      inputOutpoints: poolInputs.get(String(poolRow.pool_id)) ?? [],
      state: String(poolRow.state),
      recoveryTxid: opt(poolRow, "recovery_txid"),
    }));
    const txs = (txResult?.rows ?? []).map((txRow) => cleanFundingRecord({
      txid: String(txRow.txid),
      purpose: String(txRow.purpose),
      state: String(txRow.state),
      p2pkhSubmissionId: opt(txRow, "p2pkh_submission_id"),
      inputOutpoints: txInputs.get(String(txRow.txid)) ?? [],
      expectedOutputs: txOutputs.get(String(txRow.txid)) ?? [],
      poolId: opt(txRow, "pool_id"),
      maxFeeSatoshis: opt(txRow, "max_fee_satoshis"),
      changeSatoshis: opt(txRow, "change_satoshis"),
      changeScriptHex: opt(txRow, "change_script_hex"),
    }));
    const utxos = (utxoResult?.rows ?? []).map((utxoRow) => cleanFundingRecord({
      txid: String(utxoRow.txid),
      vout: Number(utxoRow.vout),
      valueSatoshis: String(utxoRow.value_satoshis),
      scriptHex: String(utxoRow.script_hex),
      state: String(utxoRow.state),
      splitTxid: opt(utxoRow, "split_txid"),
      poolId: opt(utxoRow, "pool_id"),
      spendingTxid: opt(utxoRow, "spending_txid"),
    }));
    const account = {
      format: "keymaster.bitfs-funding-account",
      ownerPublicKeyHex: String(row.owner_public_key_hex),
      updatedAt: String(row.updated_at),
      seedHashHex: seed, network, version: 1, revision: Number(row.revision),
      pools, transactions: txs, utxos,
    };
    return { bytes: enc(account), revision: String(row.revision) };
  };
  const fundingPut = async (network: string, seed: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, pools: poolsValue, transactions: txsValue, revision: _r, ...metaSource } = value;
    void _f; void _r; void metaSource;
    const pools = (poolsValue ?? []) as JsonRecord[];
    const txs = (txsValue ?? []) as JsonRecord[];
    const utxos = ((value.utxos ?? []) as JsonRecord[]).map((utxo) => cleanFundingRecord({ ...utxo }));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const [accountResult, utxoResult, poolResult, poolInputsResult, txResult, txInputsResult, txOutputsResult] = await client.transact(DOMAIN, [
        { statementId: "bitfs.getFundingAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingUtxosByAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingPoolsByAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingPoolInputsByAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingTransactionsByAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingTxInputsByAccount", params: [network, seed] },
        { statementId: "bitfs.listFundingTxOutputsByAccount", params: [network, seed] },
      ]);
      void utxoResult;
      const existing = accountResult?.rows[0] ? { revision: Number(accountResult.rows[0].revision) } : undefined;
      if (options?.ifNoneMatch === true && existing) throw conflict("BitFS funding account already exists");
      if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw conflict("BitFS funding account revision changed");
      const revision = typeof value.revision === "number" ? value.revision : (existing?.revision ?? 0) + 1;
      const ownerPublicKeyHex = typeof value.ownerPublicKeyHex === "string" ? value.ownerPublicKeyHex : "";
      const updatedAt = typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString();
      const poolInputs = new Map<string, string[]>();
      for (const input of poolInputsResult?.rows ?? []) {
        const poolId = String(input.pool_id);
        (poolInputs.get(poolId) ?? poolInputs.set(poolId, []).get(poolId)!).push(String(input.outpoint));
      }
      const txInputs = new Map<string, string[]>();
      for (const input of txInputsResult?.rows ?? []) {
        const txid = String(input.txid);
        (txInputs.get(txid) ?? txInputs.set(txid, []).get(txid)!).push(String(input.outpoint));
      }
      const txOutputs = new Map<string, JsonRecord[]>();
      for (const output of txOutputsResult?.rows ?? []) {
        const txid = String(output.txid);
        (txOutputs.get(txid) ?? txOutputs.set(txid, []).get(txid)!).push({
          txid: String(output.output_txid), vout: Number(output.vout),
          valueSatoshis: String(output.value_satoshis), scriptHex: String(output.script_hex),
        });
      }
      const opt = (r: Record<string, unknown>, key: string) => r[key] === null || r[key] === undefined ? undefined : String(r[key]);
      const beforePools = (poolResult?.rows ?? []).map((row) => ({
        poolId: String(row.pool_id), ord: Number(row.ord),
        record: cleanFundingRecord({
          poolId: String(row.pool_id), fundingTxid: String(row.funding_txid),
          openingOutpoint: String(row.opening_outpoint),
          inputOutpoints: poolInputs.get(String(row.pool_id)) ?? [],
          state: String(row.state), recoveryTxid: opt(row, "recovery_txid"),
        }),
      }));
      const beforeTxs = (txResult?.rows ?? []).map((row) => ({
        txid: String(row.txid), ord: Number(row.ord),
        record: cleanFundingRecord({
          txid: String(row.txid), purpose: String(row.purpose), state: String(row.state),
          p2pkhSubmissionId: opt(row, "p2pkh_submission_id"),
          inputOutpoints: txInputs.get(String(row.txid)) ?? [],
          expectedOutputs: txOutputs.get(String(row.txid)) ?? [],
          poolId: opt(row, "pool_id"), maxFeeSatoshis: opt(row, "max_fee_satoshis"),
          changeSatoshis: opt(row, "change_satoshis"), changeScriptHex: opt(row, "change_script_hex"),
        }),
      }));
      const steps: SqliteStep[] = [];
      if (existing) {
        steps.push(casStep({
          statementId: "bitfs.upsertFundingAccountCas",
          params: [network, seed, ownerPublicKeyHex, 1, revision, updatedAt, existing.revision],
        }));
      } else {
        steps.push(casStep({
          statementId: "bitfs.insertFundingAccount",
          params: [network, seed, ownerPublicKeyHex, 1, revision, updatedAt],
        }));
      }
      steps.push({ statementId: "bitfs.deleteFundingUtxosByAccount", params: [network, seed] });
      utxos.forEach((utxo, ord) => {
        steps.push({
          statementId: "bitfs.insertFundingUtxo",
          params: [network, seed, ord, String(utxo.txid), Number(utxo.vout),
            typeof utxo.valueSatoshis === "string" ? utxo.valueSatoshis : String(utxo.valueSatoshis ?? ""),
            typeof utxo.scriptHex === "string" ? utxo.scriptHex : "",
            typeof utxo.state === "string" ? utxo.state : "",
            typeof utxo.splitTxid === "string" ? utxo.splitTxid : null,
            typeof utxo.poolId === "string" ? utxo.poolId : null,
            typeof utxo.spendingTxid === "string" ? utxo.spendingTxid : null],
        });
      });
      const beforePoolById = new Map(beforePools.map((row) => [row.poolId, row.record]));
      const poolIds = new Set<string>();
      const priorPoolOrds = new Map(beforePools.map((row) => [row.poolId, row.ord]));
      let maxPoolOrd = beforePools.length ? Math.max(...beforePools.map((row) => row.ord)) : -1;
      for (const pool of pools) {
        const poolId = String(pool.poolId);
        poolIds.add(poolId);
        if (!sameJson(beforePoolById.get(poolId), pool)) {
          const ord = priorPoolOrds.get(poolId) ?? ++maxPoolOrd;
          steps.push({
            statementId: "bitfs.upsertFundingPool",
            params: [poolId, network, seed, ord, String(pool.fundingTxid ?? ""), String(pool.openingOutpoint ?? ""), String(pool.state ?? ""), typeof pool.recoveryTxid === "string" ? pool.recoveryTxid : null],
          });
          steps.push({ statementId: "bitfs.deleteFundingPoolInputs", params: [poolId] });
          ((pool.inputOutpoints ?? []) as unknown[]).forEach((outpoint, inputOrd) => {
            steps.push({ statementId: "bitfs.insertFundingPoolInput", params: [poolId, inputOrd, String(outpoint)] });
          });
        }
      }
      for (const row of beforePools) if (!poolIds.has(row.poolId)) steps.push({ statementId: "bitfs.deleteFundingPool", params: [row.poolId] });
      const beforeTxById = new Map(beforeTxs.map((row) => [row.txid, row.record]));
      const txIds = new Set<string>();
      const priorTxOrds = new Map(beforeTxs.map((row) => [row.txid, row.ord]));
      let maxTxOrd = beforeTxs.length ? Math.max(...beforeTxs.map((row) => row.ord)) : -1;
      for (const tx of txs) {
        const txid = String(tx.txid);
        txIds.add(txid);
        if (!sameJson(beforeTxById.get(txid), tx)) {
          const ord = priorTxOrds.get(txid) ?? ++maxTxOrd;
          steps.push({
            statementId: "bitfs.upsertFundingTransaction",
            params: [txid, network, seed, String(tx.purpose ?? ""), String(tx.state ?? ""), ord,
              typeof tx.p2pkhSubmissionId === "string" ? tx.p2pkhSubmissionId : null,
              typeof tx.poolId === "string" ? tx.poolId : null,
              typeof tx.maxFeeSatoshis === "string" ? tx.maxFeeSatoshis : (typeof tx.maxFeeSatoshis === "number" ? String(tx.maxFeeSatoshis) : null),
              typeof tx.changeSatoshis === "string" ? tx.changeSatoshis : null,
              typeof tx.changeScriptHex === "string" ? tx.changeScriptHex : null],
          });
          steps.push({ statementId: "bitfs.deleteFundingTxInputs", params: [network, txid] });
          ((tx.inputOutpoints ?? []) as unknown[]).forEach((outpoint, inputOrd) => {
            steps.push({ statementId: "bitfs.insertFundingTxInput", params: [network, txid, inputOrd, String(outpoint)] });
          });
          steps.push({ statementId: "bitfs.deleteFundingTxOutputs", params: [network, txid] });
          ((tx.expectedOutputs ?? []) as JsonRecord[]).forEach((output, outputOrd) => {
            steps.push({ statementId: "bitfs.insertFundingTxOutput", params: [network, txid, outputOrd, String(output.txid ?? ""), Number(output.vout ?? 0), typeof output.valueSatoshis === "string" ? output.valueSatoshis : String(output.valueSatoshis ?? ""), typeof output.scriptHex === "string" ? output.scriptHex : ""] });
          });
        }
      }
      for (const row of beforeTxs) if (!txIds.has(row.txid)) steps.push({ statementId: "bitfs.deleteFundingTransaction", params: [network, row.txid] });
      try {
        await client.transact(DOMAIN, steps);
        return { revision: String(revision) };
      } catch (error) {
        if (!isDbConflict(error) || attempt === 7) {
          if (isDbConflict(error)) throw conflict("BitFS funding account revision changed");
          throw error;
        }
      }
    }
    throw conflict("BitFS funding account revision changed");
  };

  // ---- scheduler task aggregate ----
  const schedulerGet = async (taskId: string): Promise<BitfsStorePortObject | undefined> => {
    const [taskResult, outboxResult] = await client.transact(DOMAIN, [
      { statementId: "bitfs.getSchedulerTask", params: [taskId] },
      { statementId: "bitfs.listSchedulerOutbox", params: [taskId] },
    ]);
    const row = taskResult?.rows[0];
    if (!row) return undefined;
    const snapshot = JSON.parse(String(row.snapshot_json)) as JsonRecord;
    const outbox = (outboxResult?.rows ?? [])
      .map((entry) => ({ ord: Number(entry.ord), command: JSON.parse(String(entry.command_json)) as JsonRecord }))
      .sort((a, b) => a.ord - b.ord)
      .map((entry) => entry.command);
    return { bytes: enc({ ...snapshot, outbox }), revision: String(row.revision) };
  };
  const schedulerPut = async (taskId: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { outbox: outboxValue, ...snapshot } = value;
    const outbox = (outboxValue ?? []) as JsonRecord[];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const [taskResult, outboxResult] = await client.transact(DOMAIN, [
        { statementId: "bitfs.getSchedulerTask", params: [taskId] },
        { statementId: "bitfs.listSchedulerOutbox", params: [taskId] },
      ]);
      const existing = taskResult?.rows[0] ? { revision: Number(taskResult.rows[0].revision) } : undefined;
      if (options?.ifNoneMatch === true && existing) throw conflict("BitFS scheduler task already exists");
      if (options?.ifRevision !== undefined && String(existing?.revision) !== options.ifRevision) throw conflict("BitFS scheduler task revision changed");
      const revision = typeof value.revision === "number" ? value.revision : (existing?.revision ?? 0) + 1;
      const before = (outboxResult?.rows ?? []).map((row) => ({ commandId: String(row.command_id), command: JSON.parse(String(row.command_json)) as JsonRecord }));
      const beforeById = new Map(before.map((row) => [row.commandId, row.command]));
      const afterIds = new Set<string>();
      const steps: SqliteStep[] = [casStep({
        statementId: "bitfs.upsertSchedulerTaskCas",
        params: [
          taskId, snapshot.seedHashHex as string, snapshot.state && typeof snapshot.state === "object" ? String((snapshot.state as JsonRecord).intent ?? "") : "",
          snapshot.ownerPublicKeyHex as string, snapshot.network as string, revision, JSON.stringify({ ...snapshot, outbox: [] }),
          existing?.revision ?? 0,
        ],
      })];
      for (let ord = 0; ord < outbox.length; ord += 1) {
        const entry = outbox[ord]!;
        const commandId = String(entry.commandId);
        afterIds.add(commandId);
        if (!sameJson(beforeById.get(commandId), entry)) {
          steps.push({
            statementId: "bitfs.upsertSchedulerOutbox",
            params: [taskId, commandId, ord, String(entry.type ?? ""), typeof entry.revision === "number" ? entry.revision : 0, JSON.stringify(entry)],
          });
        }
      }
      for (const row of before) if (!afterIds.has(row.commandId)) steps.push({ statementId: "bitfs.deleteSchedulerOutbox", params: [taskId, row.commandId] });
      try {
        await client.transact(DOMAIN, steps);
        return { revision: String(revision) };
      } catch (error) {
        if (!isDbConflict(error) || attempt === 7) {
          if (isDbConflict(error)) throw conflict("BitFS scheduler task revision changed");
          throw error;
        }
      }
    }
    throw conflict("BitFS scheduler task revision changed");
  };

  // ---- tx outbox / raw ----
  const txRecordGet = async (txid: string): Promise<BitfsStorePortObject | undefined> => {
    const rows = await client.query(DOMAIN, "bitfs.getTxOutbox", [stampNetwork(), txid]);
    const row = rows[0];
    if (!row) return undefined;
    const updatedAtMs = Number(row.updated_at_ms);
    return {
      bytes: enc({
        format: "keymaster.bitfs-tx", version: 1,
        txid: String(row.txid), state: String(row.state),
        ...(row.submission_path === null || row.submission_path === undefined ? {} : { submissionPath: String(row.submission_path) }),
        attempts: Number(row.attempts),
        ...(row.last_error === null || row.last_error === undefined ? {} : { lastError: String(row.last_error) }),
        updatedAt: new Date(updatedAtMs).toISOString(),
      }),
      revision: String(updatedAtMs),
    };
  };
  const txRecordPut = async (txid: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    const value = dec(bytes);
    const { format: _f, version: _v, updatedAt, ...rest } = value;
    void _f; void _v;
    const existingRows = await client.query(DOMAIN, "bitfs.getTxOutbox", [stampNetwork(), txid]);
    const existing = existingRows[0] ? Number(existingRows[0].updated_at_ms) : undefined;
    if (options?.ifNoneMatch === true && existing !== undefined) throw conflict("BitFS transaction record already exists");
    if (options?.ifRevision !== undefined && String(existing) !== options.ifRevision) throw conflict("BitFS transaction record revision changed");
    const updatedAtMs = typeof updatedAt === "string" ? Date.parse(updatedAt) : Date.now();
    await client.execute(DOMAIN, "bitfs.upsertTxOutbox", [
      stampNetwork(), txid, String(rest.state ?? ""), typeof rest.submissionPath === "string" ? rest.submissionPath : null,
      typeof rest.attempts === "number" ? rest.attempts : 0,
      typeof rest.lastError === "string" ? rest.lastError : null, updatedAtMs,
    ]);
    return { revision: String(updatedAtMs) };
  };

  // ---- 字节行（intents / deletions / tx_raw）：rev 条件写 ----
  type BytesRowSpec = {
    get: string;
    upsertCas: string;
    remove: string;
    conflictMessage: string;
    /** 交易原文按网络分行（intent/deletion 仍按 Seed 全局键）。 */
    scoped?: boolean;
  };
  const bytesRowGet = async (spec: BytesRowSpec, key: string): Promise<BitfsStorePortObject | undefined> => {
    const rows = await client.query(DOMAIN, spec.get, spec.scoped ? [stampNetwork(), key] : [key]);
    const row = rows[0];
    if (!row || !(row.bytes instanceof Uint8Array)) return undefined;
    return { bytes: (row.bytes as Uint8Array).slice(), revision: String(row.rev ?? 1) };
  };
  const bytesRowPut = async (spec: BytesRowSpec, key: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const rows = await client.query(DOMAIN, spec.get, spec.scoped ? [stampNetwork(), key] : [key]);
      const existing = rows[0] ? { rev: Number(rows[0].rev ?? 1) } : undefined;
      if (options?.ifNoneMatch === true && existing) throw conflict(spec.conflictMessage);
      if (options?.ifRevision !== undefined && String(existing?.rev ?? 1) !== options.ifRevision) throw conflict(spec.conflictMessage.replace("already exists", "revision changed"));
      const rev = (existing?.rev ?? 0) + 1;
      try {
        await client.transact(DOMAIN, [casStep({ statementId: spec.upsertCas, params: spec.scoped ? [stampNetwork(), key, bytes.slice(), rev, existing?.rev ?? 0] : [key, bytes.slice(), rev, existing?.rev ?? 0] })]);
        return { revision: String(rev) };
      } catch (error) {
        if (!isDbConflict(error) || attempt === 7) {
          if (isDbConflict(error)) throw conflict(spec.conflictMessage.replace("already exists", "revision changed"));
          throw error;
        }
      }
    }
    throw conflict(spec.conflictMessage);
  };
  const INTENT_SPEC: BytesRowSpec = { get: "bitfs.getDownloadIntent", upsertCas: "bitfs.upsertDownloadIntentCas", remove: "bitfs.deleteDownloadIntent", conflictMessage: "BitFS bytes row already exists" };
  const DELETION_SPEC: BytesRowSpec = { get: "bitfs.getDownloadDeletion", upsertCas: "bitfs.upsertDownloadDeletionCas", remove: "bitfs.deleteDownloadDeletion", conflictMessage: "BitFS bytes row already exists" };
  const TX_RAW_SPEC: BytesRowSpec = { get: "bitfs.getTxRaw", upsertCas: "bitfs.upsertTxRawCas", remove: "bitfs.deleteTxRaw", conflictMessage: "BitFS bytes row already exists", scoped: true };

  // ---- OPFS 暂存（bitfs-staging/by-seed 路径）：外部包无 CAS 使用，revision 恒为 "1" ----
  const stagingGetSeed = async (seed: string): Promise<BitfsStorePortObject | undefined> => {
    const bytes = await staging.getSeed(seed);
    return bytes === undefined ? undefined : { bytes, revision: "1" };
  };
  const diskStagingId = async (seed: string): Promise<string | undefined> =>
    disk?.content.diskStagingIdForSeed?.(seed).catch(() => undefined);
  const stagingGetBlock = async (seed: string, hash: string): Promise<BitfsStorePortObject | undefined> => {
    if (disk) {
      const stagingId = await diskStagingId(seed);
      if (stagingId) {
        const indexes = await seedIndexCache.lookupAll(seed, hash, () => staging.getSeed(seed));
        for (const index of indexes) {
          const bytes = await disk.content.getDiskStagedBlock?.(stagingId, index).catch(() => undefined);
          if (bytes) return { bytes, revision: "1" };
        }
      }
    }
    const bytes = await staging.getBlock(seed, hash);
    return bytes === undefined ? undefined : { bytes, revision: "1" };
  };
  const stagingPutSeed = async (seed: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    if (options?.ifNoneMatch === true && await staging.getSeed(seed) !== undefined) throw conflict("BitFS bytes row already exists");
    if (options?.ifRevision !== undefined && options.ifRevision !== "1") throw conflict("BitFS bytes row revision changed");
    await staging.putSeed(seed, bytes);
    if (disk) await ensureBitfsDiskStaging(disk, staging, publicKeyHex, seed, seedIndexCache).catch(() => undefined);
    return { revision: "1" };
  };
  const stagingPutBlock = async (seed: string, hash: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> => {
    if (options?.ifNoneMatch === true && await stagingGetBlock(seed, hash) !== undefined) throw conflict("BitFS bytes row already exists");
    if (options?.ifRevision !== undefined && options.ifRevision !== "1") throw conflict("BitFS bytes row revision changed");
    if (disk) {
      const stagingId = await ensureBitfsDiskStaging(disk, staging, publicKeyHex, seed, seedIndexCache).catch(() => undefined);
      if (stagingId) {
        const indexes = await seedIndexCache.lookupAll(seed, hash, () => staging.getSeed(seed));
        if (indexes.length > 0) {
          try {
            if (disk.content.writeDiskStagedBlocks) {
              for (let at = 0; at < indexes.length; at += 64) {
                await disk.content.writeDiskStagedBlocks(indexes.slice(at, at + 64).map((index) => ({ stagingId, blockIndex: index, blockHashHex: hash, bytes })));
              }
            } else {
              for (const index of indexes) {
                await disk.content.writeDiskStagedBlock!({ stagingId, blockIndex: index, blockHashHex: hash, bytes });
              }
            }
            return { revision: "1" };
          } catch (cause) {
            // 已验块不得丢失：磁盘写入失败时保留到 OPFS 暂存待后续迁移。
            console.error("BitFS disk staged write failed; block retained in OPFS staging", { seedHashHex: seed, blockHashHex: hash, cause });
          }
        }
      }
    }
    await staging.putBlock(seed, hash, bytes);
    return { revision: "1" };
  };

  async function get(path: string): Promise<BitfsStorePortObject | undefined> {
    let m: RegExpExecArray | null;
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return sessionGet(m![1]!);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) {
      const rows = await client.query(DOMAIN, "bitfs.getEvidence", [m![1]!, m![2]!]);
      const bytes = rows[0]?.bytes;
      return bytes instanceof Uint8Array ? { bytes: bytes.slice(), revision: "1" } : undefined;
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) return purchaseTasksGet(m![1]!);
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) return downloadPlanGet(m![1]!, m![2]);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowGet(INTENT_SPEC, m![1]!);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowGet(DELETION_SPEC, m![1]!);
    if ((m = /^download-deleting\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowGet(DELETION_SPEC, m![1]!);
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) return fundingGet(m![1]!, m![2]!);
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return schedulerGet(m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return txRecordGet(m![1]!);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowGet(TX_RAW_SPEC, m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) return stagingGetSeed(m![1]!);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) return stagingGetBlock(m![1]!, m![2]!);
    return unsupported(path);
  }

  async function put(path: string, bytes: Uint8Array, options?: { ifRevision?: string; ifNoneMatch?: true }): Promise<{ revision: string }> {
    let m: RegExpExecArray | null;
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return sessionPut(m![1]!, bytes, options);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) {
      const existing = await client.query(DOMAIN, "bitfs.getEvidence", [m![1]!, m![2]!]);
      if (options?.ifNoneMatch === true && existing[0] !== undefined) throw conflict("BitFS evidence already exists");
      await client.execute(DOMAIN, "bitfs.upsertEvidence", [m![1]!, m![2]!, bytes.slice()]);
      return { revision: "1" };
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) return purchaseTasksPut(m![1]!, bytes, options);
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) return downloadPlanPut(m![1]!, m![2], bytes, options);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowPut(INTENT_SPEC, m![1]!, bytes, options);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowPut(DELETION_SPEC, m![1]!, bytes, options);
    if ((m = /^download-deleting\/([0-9a-f]{64})\.json$/u.exec(path))) return bytesRowPut(DELETION_SPEC, m![1]!, bytes, options);
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) return fundingPut(m![1]!, m![2]!, bytes, options);
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return schedulerPut(m![1]!, bytes, options);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return txRecordPut(m![1]!, bytes, options);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return bytesRowPut(TX_RAW_SPEC, m![1]!, bytes, options);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) return stagingPutSeed(m![1]!, bytes, options);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) return stagingPutBlock(m![1]!, m![2]!, bytes, options);
    return unsupported(path);
  }

  async function remove(path: string): Promise<void> {
    let m: RegExpExecArray | null;
    const drop = async (statementId: string, params: SqliteValue[]): Promise<void> => {
      await client.execute(DOMAIN, statementId, params);
    };
    if ((m = /^sessions\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) return drop("bitfs.deleteSession", [m![1]!]);
    if ((m = /^evidence\/([^/]+)\/(.+)\.bin$/u.exec(path))) return drop("bitfs.deleteEvidence", [m![1]!, m![2]!]);
    if ((m = /^download-intents\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(INTENT_SPEC.remove, [m![1]!]);
    if ((m = /^download-deletions\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(DELETION_SPEC.remove, [m![1]!]);
    if ((m = /^download-deleting\/([0-9a-f]{64})\.json$/u.exec(path))) return drop(DELETION_SPEC.remove, [m![1]!]);
    if ((m = /^transactions\/([0-9a-f]{64})\.json$/u.exec(path))) return drop("bitfs.deleteTxOutbox", [stampNetwork(), m![1]!]);
    if ((m = /^transactions\/([0-9a-f]{64})\.bin$/u.exec(path))) return drop(TX_RAW_SPEC.remove, [stampNetwork(), m![1]!]);
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/seed\.bin$/u.exec(path))) {
      // 删除暂存 Seed 仅删 seed.bin，块目录保留（与按路径删除语义一致）。
      const gen = publicKeyHex();
      if (gen) {
        const root = await navigator.storage.getDirectory();
        const stagingRoot = await root.getDirectoryHandle(`bitfs-staging-v2-${validateStoragePublicKeyHex(gen)}`).catch(() => undefined);
        const seedDir = stagingRoot ? await stagingRoot.getDirectoryHandle(m![1]!).catch(() => undefined) : undefined;
        await seedDir?.removeEntry("seed.bin").catch(() => undefined);
      }
      return;
    }
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/([0-9a-f]{64})\.bin$/u.exec(path))) {
      if (disk) {
        const stagingId = await diskStagingId(m![1]!).catch(() => undefined);
        if (stagingId) {
          const indexes = await seedIndexCache.lookupAll(m![1]!, m![2]!, () => staging.getSeed(m![1]!));
          for (const index of indexes) {
            await disk.content.deleteDiskStagedBlock?.(stagingId, index).catch(() => undefined);
          }
        }
      }
      await deleteBitfsOpfsBlock(publicKeyHex, m![1]!, m![2]!);
      return;
    }
    if ((m = /^download-plans\/([0-9a-f]{64})(?:\/([0-9a-z][0-9a-z._-]{0,127}))?\.json$/u.exec(path))) {
      const taskKey = planTaskKeyOf(m![1]!, m![2]);
      await client.transact(DOMAIN, [
        { statementId: "bitfs.deleteDownloadPlan", params: [taskKey] },
        { statementId: "bitfs.deletePlanPoolsByTask", params: [taskKey] },
        { statementId: "bitfs.deletePlanBlocksByTask", params: [taskKey] },
      ]);
      planOrders.delete(taskKey);
      return;
    }
    if ((m = /^scheduler\/tasks\/([0-9a-z][0-9a-z._-]{0,127})\.json$/u.exec(path))) {
      await client.transact(DOMAIN, [
        { statementId: "bitfs.deleteSchedulerTask", params: [m![1]!] },
        { statementId: "bitfs.deleteSchedulerOutboxByTask", params: [m![1]!] },
      ]);
      return;
    }
    if ((m = /^funding\/accounts\/(main|test)\/([0-9a-f]{64})\.json$/u.exec(path))) {
      await client.transact(DOMAIN, [
        { statementId: "bitfs.deleteFundingAccount", params: [m![1]!, m![2]!] },
        { statementId: "bitfs.deleteFundingPoolsByAccount", params: [m![1]!, m![2]!] },
        { statementId: "bitfs.deleteFundingTransactionsByAccount", params: [m![1]!, m![2]!] },
      ]);
      return;
    }
    if ((m = /^purchase-tasks\/([0-9a-f]{64})\.json$/u.exec(path))) {
      await client.execute(DOMAIN, "bitfs.deletePurchaseTasksBySeed", [m![1]!]);
      return;
    }
    return unsupported(path);
  }

  async function list(input: { prefix: string; limit: number; cursor?: string }): Promise<{ files: Array<{ path: string }>; nextCursor?: string }> {
    const limit = Math.max(1, input.limit);
    const after = input.cursor;
    const pageOf = (paths: string[]): { files: Array<{ path: string }>; nextCursor?: string } => {
      const rest = after === undefined ? paths : paths.filter((path) => path > after);
      const page = rest.slice(0, limit);
      const last = page[page.length - 1];
      return { files: page.map((path) => ({ path })), ...(rest.length > limit && last ? { nextCursor: last } : {}) };
    };
    let m: RegExpExecArray | null;
    if (input.prefix === "sessions/") {
      const net = listNetwork();
      const rows = await client.query(DOMAIN, "bitfs.listSessionsAll", [net, net]);
      return pageOf(rows.map((row) => `sessions/${String(row.session_id)}.json`));
    }
    if ((m = /^evidence\/([^/]+)\/$/u.exec(input.prefix))) {
      const rows = await client.query(DOMAIN, "bitfs.listEvidenceNames", [m![1]!]);
      return pageOf(rows.map((row) => `evidence/${m![1]!}/${String(row.name)}.bin`));
    }
    if (input.prefix === "transactions/") {
      const rows = await client.query(DOMAIN, "bitfs.listTxOutboxAll", [stampNetwork()]);
      return pageOf(rows.map((row) => `transactions/${String(row.txid)}.json`));
    }
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/blocks\/$/u.exec(input.prefix))) {
      const hashes = new Set(await staging.listBlockHashes(m![1]!));
      if (disk) {
        const stagingId = await diskStagingId(m![1]!).catch(() => undefined);
        if (stagingId) {
          for (const block of await disk.content.listDiskStagedBlocks!(stagingId).catch(() => [])) hashes.add(block.blockHashHex);
        }
      }
      return pageOf([...hashes].sort().map((hash) => `bitfs-staging/by-seed/${m![1]!}/blocks/${hash}.bin`));
    }
    if ((m = /^bitfs-staging\/by-seed\/([0-9a-f]{64})\/$/u.exec(input.prefix))) {
      const seed = m![1]!;
      const [seedBytes, hashes] = await Promise.all([staging.getSeed(seed), staging.listBlockHashes(seed)]);
      const paths = [
        ...(seedBytes === undefined ? [] : [`bitfs-staging/by-seed/${seed}/seed.bin`]),
        ...hashes.map((hash) => `bitfs-staging/by-seed/${seed}/blocks/${hash}.bin`),
      ].sort();
      return pageOf(paths);
    }
    if (input.prefix === "scheduler/tasks/") {
      const rows = await client.query(DOMAIN, "bitfs.listSchedulerTasksAll", [stampNetwork()]);
      return pageOf(rows.map((row) => `scheduler/tasks/${String(row.task_id)}.json`));
    }
    if (input.prefix === "funding/accounts/") {
      const rows = await client.query(DOMAIN, "bitfs.listFundingAccounts");
      return pageOf(rows.map((row) => `funding/accounts/${String(row.network)}/${String(row.seed_hash)}.json`));
    }
    return { files: [] };
  }

  return { get, put, delete: remove, list };
}
