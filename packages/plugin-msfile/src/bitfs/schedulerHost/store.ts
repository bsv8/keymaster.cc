// 内核快照 + 命令 outbox 的原子持久化；沿用 bitfs-journal 的条件写（CAS）约定。

import type { SqliteDomainClient, SqliteRow, SqliteStep } from "@keymaster/contracts";
import { isDbConflict, sameJson } from "../../storage/rowStore.js";

const DOMAIN = "bitfs";
import type { Command, State } from "keymaster-trade-scheduler";

const FORMAT = "keymaster.scheduler-host";
const VERSION = 1;
const locks = new Map<string, Promise<void>>();

/** 已登记但尚未获得执行事实确认的命令；命令按 commandId 幂等执行。 */
export interface SchedulerOutboxEntry {
  commandId: string;
  /** 命令类型，仅供恢复时定位对账入口。 */
  type: string;
  /** 命令创建时的任务修订号，便于排查乱序。 */
  revision: number;
  /** 命令原文；重启后按 commandId 幂等重放。 */
  command: Command;
}

/** 持久化的调度器宿主快照：状态与 outbox 同事务落盘。 */
export interface SchedulerStoredSnapshot {
  format: typeof FORMAT;
  version: typeof VERSION;
  ownerPublicKeyHex: string;
  network: string;
  taskId: string;
  seedHashHex: string;
  state: State;
  outbox: SchedulerOutboxEntry[];
  /** 宿主快照自身修订号；存储条件写另用 storageRevision。 */
  revision: number;
}

/** 读取结果带上存储修订号，供下一次条件写使用。 */
export interface SchedulerLoadedSnapshot {
  snapshot: SchedulerStoredSnapshot;
  storageRevision: string;
}

export interface SchedulerSnapshotStore {
  load(): Promise<SchedulerLoadedSnapshot | undefined>;
  /** 原子保存状态与 outbox；并发修改冲突时抛出。 */
  save(input: { state: State; outbox: readonly SchedulerOutboxEntry[] }): Promise<SchedulerLoadedSnapshot>;
}

function assertObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function validate(raw: unknown, owner: string, network: string, taskId: string): SchedulerStoredSnapshot {
  const row = assertObject(raw, "调度器快照损坏");
  if (row.format !== FORMAT || row.version !== VERSION) throw new Error("调度器快照版本不受支持");
  if (row.ownerPublicKeyHex !== owner) throw new Error("调度器快照不属于当前 Key");
  if (row.network !== network) throw new Error("调度器快照网络不匹配");
  if (row.taskId !== taskId) throw new Error("调度器快照任务不匹配");
  if (typeof row.seedHashHex !== "string" || row.seedHashHex.length === 0) throw new Error("调度器快照缺少 Seed Hash");
  if (!Number.isSafeInteger(row.revision) || (row.revision as number) < 1) throw new Error("调度器快照修订号无效");
  const state = assertObject(row.state, "调度器快照缺少内核状态");
  if (!Array.isArray(row.outbox)) throw new Error("调度器快照缺少 outbox");
  const outbox = row.outbox.map((item): SchedulerOutboxEntry => {
    const entry = assertObject(item, "调度器 outbox 条目损坏");
    if (typeof entry.commandId !== "string" || entry.commandId.length === 0) throw new Error("调度器 outbox 缺少命令编号");
    if (typeof entry.type !== "string" || entry.type.length === 0) throw new Error("调度器 outbox 缺少命令类型");
    if (!Number.isSafeInteger(entry.revision) || (entry.revision as number) < 0) throw new Error("调度器 outbox 修订号无效");
    const command = assertObject(entry.command, "调度器 outbox 缺少命令原文");
    if (command.commandId !== entry.commandId || command.type !== entry.type) throw new Error("调度器 outbox 命令与索引不一致");
    return { commandId: entry.commandId, type: entry.type, revision: entry.revision as number, command: command as unknown as Command };
  });
  return {
    format: FORMAT, version: VERSION, ownerPublicKeyHex: owner, network, taskId,
    seedHashHex: row.seedHashHex, state: state as unknown as State, outbox, revision: row.revision as number,
  };
}

interface SchedulerTaskRow {
  taskId: string;
  seedHashHex: string;
  state: string;
  ownerPublicKeyHex: string;
  network: string;
  revision: number;
  snapshot: SchedulerStoredSnapshot;
}
interface SchedulerOutboxRow {
  taskId: string;
  commandId: string;
  ord: number;
  command: SchedulerOutboxEntry;
}

/** 按 Seed 与状态索引列出任务快照（不读 outbox 命令原文）。 */
export async function listSchedulerTaskSnapshots(client: SqliteDomainClient, input: {
  network: "main" | "test";
  seedHashHex?: string;
  state?: string;
}): Promise<SchedulerStoredSnapshot[]> {
  const [statementId, params] = input.seedHashHex !== undefined && input.state !== undefined
    ? ["bitfs.listSchedulerTasksBySeedState", [input.network, input.seedHashHex, input.state]]
    : input.seedHashHex !== undefined
      ? ["bitfs.listSchedulerTasksBySeed", [input.network, input.seedHashHex]]
      : input.state !== undefined
        ? ["bitfs.listSchedulerTasksByState", [input.network, input.state]]
        : ["bitfs.listSchedulerTasksAll", [input.network]] as const;
  const rows = await client.query(DOMAIN, statementId, params);
  return rows.map((row) => rowToSnapshot(row));
}

function rowToSnapshot(row: SqliteRow): SchedulerStoredSnapshot {
  return JSON.parse(String(row.snapshot_json)) as SchedulerStoredSnapshot;
}

/** 删除一个调度任务的快照与 outbox 行。 */
export async function deleteSchedulerTask(client: SqliteDomainClient, taskId: string): Promise<void> {
  await client.transact(DOMAIN, [
    { statementId: "bitfs.deleteSchedulerTask", params: [taskId] },
    { statementId: "bitfs.deleteSchedulerOutboxByTask", params: [taskId] },
  ]);
}

export function createSchedulerSnapshotStore(input: {
  database: SqliteDomainClient;
  ownerPublicKeyHex: string;
  network: string;
  taskId: string;
}): SchedulerSnapshotStore {
  const client = input.database;
  const owner = input.ownerPublicKeyHex.toLowerCase();
  const network = input.network;
  const taskId = input.taskId;
  const lockKey = `${owner}:${network}:${taskId}`;

  const loadLoaded = async (): Promise<SchedulerLoadedSnapshot | undefined> => {
    const [taskResult, outboxResult] = await client.transact(DOMAIN, [
      { statementId: "bitfs.getSchedulerTask", params: [taskId] },
      { statementId: "bitfs.listSchedulerOutbox", params: [taskId] },
    ]);
    const row = taskResult?.rows[0];
    if (!row) return undefined;
    const snapshot = validate(JSON.parse(String(row.snapshot_json)) as SchedulerStoredSnapshot, owner, network, taskId);
    snapshot.outbox = (outboxResult?.rows ?? [])
      .map((entry) => ({
        ord: Number(entry.ord),
        command: {
          commandId: String(entry.command_id),
          type: String(entry.command_type),
          revision: Number(entry.command_revision),
          command: JSON.parse(String(entry.command_json)) as Command,
        } as SchedulerOutboxEntry,
      }))
      .sort((a, b) => a.ord - b.ord)
      .map((entry) => entry.command);
    return { snapshot, storageRevision: String(row.revision) };
  };

  const read = async (): Promise<SchedulerLoadedSnapshot | undefined> => loadLoaded();

  return {
    load: read,
    async save({ state, outbox }: { state: State; outbox: readonly SchedulerOutboxEntry[] }): Promise<SchedulerLoadedSnapshot> {
      const previous = locks.get(lockKey) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      locks.set(lockKey, current);
      await previous;
      try {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          try {
            const stored = await loadLoaded();
            const next: SchedulerStoredSnapshot = {
              format: FORMAT, version: VERSION, ownerPublicKeyHex: owner, network, taskId,
              seedHashHex: state.seedHash, state, outbox: outbox.map((entry) => ({ ...entry })),
              revision: (stored?.snapshot.revision ?? 0) + 1,
            };
            const steps: SqliteStep[] = [{
              statementId: "bitfs.upsertSchedulerTaskCas",
              params: [
                taskId, state.seedHash, stateViewState(state), owner, network, next.revision,
                JSON.stringify({ ...next, outbox: [] }),
                stored?.snapshot.revision ?? 0,
              ],
              expectChanges: 1,
            }];
            const before = new Map((stored?.snapshot.outbox ?? []).map((entry) => [entry.commandId, entry]));
            const afterIds = new Set<string>();
            for (let ord = 0; ord < next.outbox.length; ord += 1) {
              const entry = next.outbox[ord]!;
              afterIds.add(entry.commandId);
              if (!sameJson(before.get(entry.commandId), entry)) {
                steps.push({
                  statementId: "bitfs.upsertSchedulerOutbox",
                  params: [taskId, entry.commandId, ord, entry.type, entry.revision, JSON.stringify(entry.command)],
                });
              }
            }
            for (const commandId of before.keys()) {
              if (!afterIds.has(commandId)) steps.push({ statementId: "bitfs.deleteSchedulerOutbox", params: [taskId, commandId] });
            }
            await client.transact(DOMAIN, steps);
            return { snapshot: next, storageRevision: String(next.revision) };
          } catch (error) {
            if (!isDbConflict(error)) throw error;
          }
        }
        throw new Error("调度器快照并发修改冲突；已停止推进以避免资金决策分叉");
      } finally {
        release();
        if (locks.get(lockKey) === current) locks.delete(lockKey);
      }
    },
  };
}

function stateViewState(state: State): string {
  return String(state.intent ?? "");
}
