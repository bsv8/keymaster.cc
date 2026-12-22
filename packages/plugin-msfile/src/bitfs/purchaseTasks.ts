// 文件采购生命周期真值。一个 Owner 的同 Seed 只有一个 active 指针；
// 多卖家会话只是任务成员，资金回收与内容存在性均不改变该唯一约束。
import type { SqliteDomainClient, SqliteStep } from "@keymaster/contracts";
import { isDbConflict, sameJson } from "../storage/rowStore.js";

const DOMAIN = "bitfs";

export interface BitfsPurchaseTask {
  taskId: string;
  demandId: string;
  state: "active" | "ended";
  endReason?: "completed" | "cancelled" | "failed" | "replaced";
  createdAt: string;
  endedAt?: string;
  sessionIds: string[];
  /** 一次性接管旧记录时保留原计划路径，后续新任务使用独立计划。 */
  legacyPlan?: boolean;
}
const locks = new Map<string, Promise<void>>();

interface PurchaseTaskRow {
  taskId: string;
  seedHashHex: string;
  state: "active" | "ended";
  createdAtMs: number;
  revision: number;
  /** 插入序号：保持列表与旧索引文件一致的顺序（rows.at(-1) 为最近任务）。 */
  seq: number;
  record: BitfsPurchaseTask;
}

function validateTask(task: BitfsPurchaseTask): BitfsPurchaseTask {
  if (!/^[0-9a-z][0-9a-z._-]{0,127}$/.test(task.taskId) || !["active", "ended"].includes(task.state)
    || !Array.isArray(task.sessionIds) || typeof task.demandId !== "string"
    || !Number.isFinite(Date.parse(task.createdAt)) || (task.state === "ended" && (!task.endReason || !task.endedAt))) throw new Error("采购任务字段无效");
  return task;
}

export function createBitfsPurchaseTasks(client: SqliteDomainClient, owner: string, seed: string, network?: () => "main" | "test") {
  // 采购任务按创建网络盖章；无提供方时列表跨网（用户主动清理路径），
  // 写入必须能确定网络（提供方或既有行），否则拒绝。
  if (!/^[0-9a-f]{66}$/.test(owner) || !/^[0-9a-f]{64}$/.test(seed)) throw new Error("采购任务身份无效");
  const key = `${owner}:${seed}`;
  const loadRows = async (): Promise<PurchaseTaskRow[]> => {
    const [taskRows, sessionRows] = await Promise.all([
      client.query(DOMAIN, "bitfs.listPurchaseTasksBySeed", [network?.() ?? null, network?.() ?? null, seed]),
      client.query(DOMAIN, "bitfs.listPurchaseTaskSessions"),
    ]);
    const sessionsByTask = new Map<string, string[]>();
    for (const row of sessionRows) {
      const taskId = String(row.task_id);
      (sessionsByTask.get(taskId) ?? sessionsByTask.set(taskId, []).get(taskId)!).push(String(row.session_id));
    }
    const parsed = taskRows.map((row) => {
      const opt = (key: string) => row[key] === null || row[key] === undefined ? undefined : String(row[key]);
      const record: BitfsPurchaseTask = {
        taskId: String(row.task_id),
        demandId: String(row.demand_id),
        state: String(row.state) as "active" | "ended",
        ...(opt("end_reason") === undefined ? {} : { endReason: opt("end_reason") as BitfsPurchaseTask["endReason"] }),
        createdAt: new Date(Number(row.created_at_ms)).toISOString(),
        ...(opt("ended_at") === undefined ? {} : { endedAt: opt("ended_at") }),
        sessionIds: sessionsByTask.get(String(row.task_id)) ?? [],
        ...(row.legacy_plan === null || row.legacy_plan === undefined || Number(row.legacy_plan) === 0 ? {} : { legacyPlan: true }),
      };
      return {
        taskId: String(row.task_id),
        seedHashHex: String(row.seed_hash),
        state: String(row.state) as "active" | "ended",
        createdAtMs: Number(row.created_at_ms),
        revision: Number(row.revision),
        seq: Number(row.seq),
        record,
      };
    });
    parsed.sort((a, b) => a.seq - b.seq);
    const tasks = parsed.map((row) => validateTask(row.record));
    if (tasks.filter(t => t.state === "active").length > 1 || new Set(tasks.map(t => t.taskId)).size !== tasks.length) throw new Error("采购任务索引损坏");
    if (new Set(tasks.flatMap(t => t.sessionIds)).size !== tasks.reduce((n,t) => n+t.sessionIds.length,0)) throw new Error("卖家会话重复归属采购任务");
    return parsed;
  };
  const mutate = async <T>(change: (row: { tasks: BitfsPurchaseTask[] }) => T): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    locks.set(key, tail);
    await previous;
    try {
      // 跨标签页无 IDB 串行事务：逐行 CAS 与整批冲突重试替代（本进程仍由队列串行）。
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          const rows = await loadRows();
          const row = { tasks: rows.map((entry) => structuredClone(entry.record)) };
          const result = change(row);
          if (row.tasks.filter(t => t.state === "active").length > 1) throw new Error("同 Hash 只能有一个进行中任务");
          const beforeById = new Map(rows.map((entry) => [entry.taskId, entry]));
          const afterIds = new Set<string>();
          let maxSeq = rows.length ? Math.max(...rows.map((entry) => entry.seq)) : -1;
          const steps: SqliteStep[] = [];
          for (const task of row.tasks) {
            validateTask(task);
            afterIds.add(task.taskId);
            const prior = beforeById.get(task.taskId);
            if (prior && sameJson(prior.record, task)) continue;
            steps.push({
              statementId: "bitfs.upsertPurchaseTaskCas",
              params: [
                task.taskId, seed, task.demandId, task.state, task.endReason ?? null, Date.parse(task.createdAt),
                task.endedAt ?? null, (prior?.revision ?? 0) + 1, prior?.seq ?? ++maxSeq, task.legacyPlan ? 1 : null,
                (() => { const net = network?.(); if (net !== "main" && net !== "test") throw new Error("采购任务网络不可用，拒绝落库"); return net; })(),
                prior?.revision ?? 0,
              ],
              expectChanges: 1,
            });
            steps.push({ statementId: "bitfs.deletePurchaseTaskSessions", params: [task.taskId] });
            task.sessionIds.forEach((sessionId, ord) => {
              steps.push({ statementId: "bitfs.insertPurchaseTaskSession", params: [task.taskId, ord, sessionId] });
            });
          }
          for (const prior of rows) {
            if (!afterIds.has(prior.taskId)) steps.push({ statementId: "bitfs.deletePurchaseTask", params: [prior.taskId] });
          }
          if (steps.length) await client.transact(DOMAIN, steps);
          return result;
        } catch (error) {
          if (!isDbConflict(error) || attempt === 7) throw error;
        }
      }
      throw new Error("采购任务并发修改冲突；已停止本次变更");
    } finally { release(); if (locks.get(key) === tail) locks.delete(key); }
  };
  return {
    async exists() {
      return (await loadRows()).length > 0;
    },
    async list() {
      return (await loadRows()).map((row) => row.record);
    },
    /**
     * 硬切换后新库不存在可迁入的旧文档：任务行只由 begin/recordFailedAttempt 创建，
     * 本方法保留签名但不写入（原“从旧会话推断并迁入”路径已随旧库隔离移除）。
     */
    async initialize(_tasks: BitfsPurchaseTask[]) { void _tasks; },
    async begin(taskId: string, demandId: string, now: number, firstSessionId?: string) {
      return mutate(row => {
        const active = row.tasks.find(t => t.state === "active");
        if (active) {
          if (active.taskId !== taskId && active.demandId !== demandId) throw new Error("同 Hash 已有进行中任务，请前往购买详情管理该任务");
          return active;
        }
        if (row.tasks.some(t => t.taskId === taskId)) throw new Error("已结束任务不能重新激活；请使用新报价");
        const task: BitfsPurchaseTask = { taskId, demandId, state: "active", createdAt: new Date(now).toISOString(), sessionIds: firstSessionId ? [firstSessionId] : [] };
        row.tasks.push(task); return task;
      });
    },
    async attach(taskId: string, sessionId: string) { await mutate(row => {
      const task = row.tasks.find(t => t.taskId === taskId);
      if (!task || task.state !== "active") throw new Error("采购任务已结束，禁止新增卖家池");
      if (row.tasks.some(t => t.taskId !== taskId && t.sessionIds.includes(sessionId))) throw new Error("卖家会话已有采购归属");
      if (!task.sessionIds.includes(sessionId)) task.sessionIds.push(sessionId);
    }); },
    /** 删除历史后只留未结资金所需的成员关系；空索引保留迁移完成标记。 */
    async forgetSessions(ids: readonly string[]) { await mutate(row => {
      const forgotten = new Set(ids);
      row.tasks = row.tasks.map(task => ({ ...task, sessionIds: task.sessionIds.filter(id => !forgotten.has(id)) })).filter(task => task.sessionIds.length > 0);
    }); },
    /** 准入失败保留独立的已结束尝试；不接管或改变已有 active 任务。 */
    async recordFailedAttempt(sessionId: string, demandId: string, now: number) { await mutate(row => {
      if (row.tasks.some(t => t.sessionIds.includes(sessionId))) return;
      const reserved = row.tasks.find(t => t.taskId === sessionId);
      if (reserved) { reserved.sessionIds.push(sessionId); reserved.state = "ended"; reserved.endReason = "failed"; reserved.endedAt = new Date(now).toISOString(); return; }
      row.tasks.push({ taskId: sessionId, demandId, state: "ended", endReason: "failed", createdAt: new Date(now).toISOString(), endedAt: new Date(now).toISOString(), sessionIds: [sessionId] });
    }); },
    async end(taskId: string, reason: NonNullable<BitfsPurchaseTask["endReason"]>, now: number) { await mutate(row => {
      const task = row.tasks.find(t => t.taskId === taskId);
      if (!task) throw new Error("采购任务不存在");
      if (task.state === "ended") return;
      task.state = "ended"; task.endReason = reason; task.endedAt = new Date(now).toISOString();
    }); },
  };
}

export async function listBitfsPurchaseTasksBySeed(client: SqliteDomainClient, seed: string): Promise<BitfsPurchaseTask[]> {
  const [rows, sessionRows] = await Promise.all([
    client.query(DOMAIN, "bitfs.listPurchaseTasksBySeed", [seed]),
    client.query(DOMAIN, "bitfs.listPurchaseTaskSessions"),
  ]);
  const sessionsByTask = new Map<string, string[]>();
  for (const row of sessionRows) {
    const taskId = String(row.task_id);
    (sessionsByTask.get(taskId) ?? sessionsByTask.set(taskId, []).get(taskId)!).push(String(row.session_id));
  }
  return rows.map((row) => {
    const opt = (key: string) => row[key] === null || row[key] === undefined ? undefined : String(row[key]);
    return validateTask({
      taskId: String(row.task_id),
      demandId: String(row.demand_id),
      state: String(row.state) as "active" | "ended",
      ...(opt("end_reason") === undefined ? {} : { endReason: opt("end_reason") as BitfsPurchaseTask["endReason"] }),
      createdAt: new Date(Number(row.created_at_ms)).toISOString(),
      ...(opt("ended_at") === undefined ? {} : { endedAt: opt("ended_at") }),
      sessionIds: sessionsByTask.get(String(row.task_id)) ?? [],
      ...(row.legacy_plan === null || row.legacy_plan === undefined || Number(row.legacy_plan) === 0 ? {} : { legacyPlan: true }),
    });
  });
}
