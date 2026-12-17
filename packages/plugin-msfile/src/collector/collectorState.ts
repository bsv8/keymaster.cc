// 采集持久化状态：按业务记录直接读写（细则 §三采集行）。
//
// 已确认/待提交/介绍按 Seed Hash 分行，端点按序号分行，meta 与在途批次
// 单行保存。单文件操作只点查对应行（notifyStored/备注修改/入队确认均
// 不读取无关历史）；仅生成发送批次时允许一次读取全部待提交记录。
// 采集端点归 collector_endpoints 表；启用开关仍是 Settings 标量。
import type { SettingsService } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import {
  MSFILE_FILES_STORE,
  COLLECTOR_CONFIRMED_STORE,
  COLLECTOR_DESCRIPTIONS_STORE,
  COLLECTOR_INFLIGHT_ITEMS_STORE,
  COLLECTOR_INFLIGHT_STORE,
  COLLECTOR_META_STORE,
  COLLECTOR_PENDING_STORE,
  MSFILE_COLLECTOR_ENDPOINTS_STORE,
} from "../database.js";
import { resolveConnection, sameJson, type ConnectionProvider } from "../storage/rowStore.js";
import { collectorSameRecord, type CollectorInflight } from "./collectorQueue.js";
import type { CollectorRecord } from "./collectorCodec.js";

/** 采集配置（持久化部分）。 */
export interface CollectorPersistedConfig {
  /** 仅保存用户添加的服务，默认地址由运行环境和钱包网络决定。 */
  endpoints: string[];
  /** 启用开关。 */
  enabled: boolean;
}

interface ConfirmedRow { seedHashHex: string; entry: CollectorRecord }
interface PendingRow { seedHashHex: string; record: CollectorRecord }
interface DescriptionRow { seedHashHex: string; description: string }
interface InflightRow {
  key: string;
  remaining: string[];
  gzipBase64: string;
  signatureHex: string;
  pubkeyHex: string;
  trigger: string;
}
interface InflightItemRow { seedHashHex: string; version: string; ord: number }
interface MetaRow { key: string; value: unknown }
interface EndpointRow { url: string; ord: number }

export interface CollectorMeta {
  /** 缺省从头补齐，字符串为下一页游标，null 表示已完成。 */
  backfillCursor?: string | null;
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  lastError: string | null;
}

export interface CollectorTriggerState {
  enabled: boolean;
  hasInflight: boolean;
  pendingCount: number;
  lastAttemptAt: number;
  backfillCursor?: string | null;
  lastSuccessAt: number | null;
  lastError: string | null;
}

export interface CollectorInflightMeta {
  remaining: string[];
  gzipBase64: string;
  signatureHex: string;
  pubkeyHex: string;
  trigger: string;
}

const META_KEYS = ["backfillCursor", "lastAttemptAt", "lastSuccessAt", "lastError"] as const;
type CollectorMetaKey = (typeof META_KEYS)[number];

/**
 * 采集状态存储：全部操作按记录定位，禁止整表装配后差量写回。
 * 写操作经内部队列串行（与旧 update 的串行语义一致），读操作点查直达。
 */
export class CollectorStore {
  #queue: Promise<void> = Promise.resolve();
  private readonly connectionPromise: Promise<import("@keymaster/contracts").PluginDatabaseConnection>;

  constructor(
    connectionProvider: ConnectionProvider,
    private readonly defaultEnabled: boolean,
    private readonly settings: SettingsService,
  ) {
    this.connectionPromise = resolveConnection(connectionProvider);
  }

  async #connection() {
    return this.connectionPromise;
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(operation);
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** 启用开关：Settings 覆盖优先，缺席用缺省。 */
  async getEnabled(): Promise<boolean> {
    const user = await this.settings.overrides(["msfile.collectorEnabled"]);
    return user["msfile.collectorEnabled"] ?? this.defaultEnabled;
  }

  /** 设置启用覆盖；undefined 表示清除覆盖回到缺省。 */
  async setUserEnabled(enabled: boolean | undefined): Promise<void> {
    if (enabled === undefined) await this.settings.clear(["msfile.collectorEnabled"]);
    else await this.settings.patch({ "msfile.collectorEnabled": enabled });
  }

  /** 自定义端点（仅用户添加部分，缺省地址由服务层合成）。 */
  async getEndpoints(): Promise<string[]> {
    const connection = await this.#connection();
    const rows = await connection.run([MSFILE_COLLECTOR_ENDPOINTS_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(MSFILE_COLLECTOR_ENDPOINTS_STORE).getAll() as IDBRequest<EndpointRow[]>));
    return rows.sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0)).map((row) => row.url);
  }

  /** 替换自定义端点集合（集合本身小：仅用户添加项）。 */
  setEndpoints(endpoints: string[]): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run([MSFILE_COLLECTOR_ENDPOINTS_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(MSFILE_COLLECTOR_ENDPOINTS_STORE);
        const existing = await idbRequest(store.getAll() as IDBRequest<EndpointRow[]>);
        const keep = new Set(endpoints);
        for (const row of existing) {
          if (!keep.has(row.url)) await idbRequest(store.delete(row.url) as IDBRequest<undefined>);
        }
        for (let ord = 0; ord < endpoints.length; ord += 1) {
          const current = existing.find((row) => row.url === endpoints[ord]!);
          if (!current || current.ord !== ord) {
            await idbRequest(store.put({ url: endpoints[ord]!, ord } satisfies EndpointRow) as IDBRequest<IDBValidKey>);
          }
        }
      });
    });
  }

  async getDescription(seedHashHex: string): Promise<string | undefined> {
    const connection = await this.#connection();
    const row = await connection.run([COLLECTOR_DESCRIPTIONS_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(COLLECTOR_DESCRIPTIONS_STORE).get(seedHashHex) as IDBRequest<DescriptionRow | undefined>));
    return row?.description;
  }

  putDescription(seedHashHex: string, description: string): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run([COLLECTOR_DESCRIPTIONS_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(COLLECTOR_DESCRIPTIONS_STORE);
        const current = await idbRequest(store.get(seedHashHex) as IDBRequest<DescriptionRow | undefined>);
        if (current?.description !== description) {
          await idbRequest(store.put({ seedHashHex, description } satisfies DescriptionRow) as IDBRequest<IDBValidKey>);
        }
      });
    });
  }

  /**
   * 入队判定（点查已确认/待提交两行）：与已确认名称+介绍一致且无排队差异
   * 则 noop，否则只写该 Hash 的待提交行。
   */
  upsertPending(record: CollectorRecord): Promise<"queued" | "noop"> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      return connection.run([COLLECTOR_CONFIRMED_STORE, COLLECTOR_PENDING_STORE], "readwrite", async (tx) => {
        const confirmedRow = await idbRequest(
          tx.objectStore(COLLECTOR_CONFIRMED_STORE).get(record.seedHashHex) as IDBRequest<ConfirmedRow | undefined>);
        const pendingRow = await idbRequest(
          tx.objectStore(COLLECTOR_PENDING_STORE).get(record.seedHashHex) as IDBRequest<PendingRow | undefined>);
        const known = confirmedRow?.entry;
        const queued = pendingRow?.record;
        const matchesConfirmed = !!known && known.fileName === record.fileName && known.description === record.description;
        if (matchesConfirmed && (!queued || collectorSameRecord(queued, record))) return "noop" as const;
        if (!queued || !collectorSameRecord(queued, record)) {
          await idbRequest(tx.objectStore(COLLECTOR_PENDING_STORE).put({
            seedHashHex: record.seedHashHex, record: { ...record },
          } satisfies PendingRow) as IDBRequest<IDBValidKey>);
        }
        return "queued" as const;
      });
    });
  }

  /**
   * 介绍编辑（点查）：同步介绍行；有待提交记录则更新其介绍；无待提交但有
   * 已确认记录且介绍变化时以已确认版本为基底入队。返回是否产生待发送变化。
   */
  applyDescription(seedHashHex: string, description: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      return connection.run(
        [COLLECTOR_CONFIRMED_STORE, COLLECTOR_PENDING_STORE, COLLECTOR_DESCRIPTIONS_STORE],
        "readwrite",
        async (tx) => {
          const descriptions = tx.objectStore(COLLECTOR_DESCRIPTIONS_STORE);
          const currentDescription = await idbRequest(descriptions.get(seedHashHex) as IDBRequest<DescriptionRow | undefined>);
          if (currentDescription?.description !== description) {
            await idbRequest(descriptions.put({ seedHashHex, description } satisfies DescriptionRow) as IDBRequest<IDBValidKey>);
          }
          const pendingRow = await idbRequest(
            tx.objectStore(COLLECTOR_PENDING_STORE).get(seedHashHex) as IDBRequest<PendingRow | undefined>);
          const confirmedRow = await idbRequest(
            tx.objectStore(COLLECTOR_CONFIRMED_STORE).get(seedHashHex) as IDBRequest<ConfirmedRow | undefined>);
          const queued = pendingRow?.record;
          const known = confirmedRow?.entry;
          if (queued) {
            if (queued.description === description && known?.description === description) return false;
            if (queued.description !== description) {
              await idbRequest(tx.objectStore(COLLECTOR_PENDING_STORE).put({
                seedHashHex, record: { ...queued, description },
              } satisfies PendingRow) as IDBRequest<IDBValidKey>);
            }
            return true;
          }
          if (!known || known.description === description) return false;
          await idbRequest(tx.objectStore(COLLECTOR_PENDING_STORE).put({
            seedHashHex, record: { ...known, description },
          } satisfies PendingRow) as IDBRequest<IDBValidKey>);
          return true;
        },
      );
    });
  }

  /**
   * 补齐一页落盘：提交时在同一事务内按 Hash 复读文件当前行，逐条点查
   * 已确认/待提交行判定入队（每页 200 条范围），只写变化行并推进游标。
   * 补齐分页快照（事务外读取）之后的文件编辑不会被旧记录覆盖。
   * 调用方在事务外读仓分页。
   */
  applyBackfillPage(records: readonly CollectorRecord[], nextCursor: string | null): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run(
        [MSFILE_FILES_STORE, COLLECTOR_CONFIRMED_STORE, COLLECTOR_PENDING_STORE, COLLECTOR_DESCRIPTIONS_STORE, COLLECTOR_META_STORE],
        "readwrite",
        async (tx) => {
          const files = tx.objectStore(MSFILE_FILES_STORE);
          const confirmed = tx.objectStore(COLLECTOR_CONFIRMED_STORE);
          const pending = tx.objectStore(COLLECTOR_PENDING_STORE);
          const descriptions = tx.objectStore(COLLECTOR_DESCRIPTIONS_STORE);
          for (const stale of records) {
            const hash = stale.seedHashHex;
            const current = await idbRequest(files.get(hash) as IDBRequest<{
              fileName: string; description: string; mediaType: string; fileSizeBytes: string;
            } | undefined>);
            if (!current) continue;
            const record: CollectorRecord = {
              seedHashHex: hash,
              fileName: current.fileName,
              description: current.description,
              mediaType: current.mediaType,
              fileSizeBytes: current.fileSizeBytes,
            };
            const descriptionRow = await idbRequest(descriptions.get(hash) as IDBRequest<DescriptionRow | undefined>);
            if (descriptionRow?.description !== record.description) {
              await idbRequest(descriptions.put({ seedHashHex: hash, description: record.description } satisfies DescriptionRow) as IDBRequest<IDBValidKey>);
            }
            const knownRow = await idbRequest(confirmed.get(hash) as IDBRequest<ConfirmedRow | undefined>);
            const known = knownRow?.entry;
            const queuedRow = await idbRequest(pending.get(hash) as IDBRequest<PendingRow | undefined>);
            const queued = queuedRow?.record;
            const matchesConfirmed = !!known && known.fileName === record.fileName && known.description === record.description;
            if (matchesConfirmed && (!queued || collectorSameRecord(queued, record))) continue;
            if (!queued || !collectorSameRecord(queued, record)) {
              await idbRequest(pending.put({ seedHashHex: hash, record: { ...record } } satisfies PendingRow) as IDBRequest<IDBValidKey>);
            }
          }
          await idbRequest(tx.objectStore(COLLECTOR_META_STORE).put({
            key: "backfillCursor", value: nextCursor,
          } satisfies MetaRow) as IDBRequest<IDBValidKey>);
        },
      );
    });
  }

  /** 生成发送批次时读取全部待提交记录（协议允许一次提交全部待发送）。 */
  async loadPendingBatch(): Promise<CollectorRecord[]> {
    const connection = await this.#connection();
    const rows = await connection.run([COLLECTOR_PENDING_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(COLLECTOR_PENDING_STORE).getAll() as IDBRequest<PendingRow[]>));
    return rows.map((row) => row.record);
  }

  /** 待提交计数：只数 pending 表。 */
  async countPending(): Promise<number> {
    const connection = await this.#connection();
    return connection.run([COLLECTOR_PENDING_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(COLLECTOR_PENDING_STORE).count() as IDBRequest<number>));
  }

  async getMeta(): Promise<CollectorMeta> {
    const connection = await this.#connection();
    const rows = await connection.run([COLLECTOR_META_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(COLLECTOR_META_STORE).getAll() as IDBRequest<MetaRow[]>));
    const meta: CollectorMeta = { lastAttemptAt: 0, lastSuccessAt: null, lastError: null };
    for (const row of rows) {
      if (row.key === "backfillCursor" && (typeof row.value === "string" || row.value === null)) meta.backfillCursor = row.value as string | null;
      if (row.key === "lastAttemptAt" && typeof row.value === "number") meta.lastAttemptAt = row.value;
      if (row.key === "lastSuccessAt" && (typeof row.value === "number" || row.value === null)) meta.lastSuccessAt = row.value as number | null;
      if (row.key === "lastError" && (typeof row.value === "string" || row.value === null)) meta.lastError = row.value as string | null;
    }
    return meta;
  }

  /** 只写变化的 meta 键；值 undefined 表示删除该键（回补齐起点语义）。 */
  setMeta(partial: Partial<Record<CollectorMetaKey, unknown>>): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run([COLLECTOR_META_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(COLLECTOR_META_STORE);
        for (const key of META_KEYS) {
          if (!(key in partial)) continue;
          const next = partial[key];
          const current = await idbRequest(store.get(key) as IDBRequest<MetaRow | undefined>);
          if (next === undefined) {
            if (current) await idbRequest(store.delete(key) as IDBRequest<undefined>);
          } else if (!sameJson(current?.value, next)) {
            await idbRequest(store.put({ key, value: next } satisfies MetaRow) as IDBRequest<IDBValidKey>);
          }
        }
      });
    });
  }

  /** 触发判断点查：启用开关、批次存在性、待提交计数与 meta 时间。 */
  async getTriggerState(): Promise<CollectorTriggerState> {
    const [enabled, pendingCount, inflightMeta, meta] = await Promise.all([
      this.getEnabled(),
      this.countPending(),
      this.getInflightMeta(),
      this.getMeta(),
    ]);
    return {
      enabled,
      hasInflight: inflightMeta !== null,
      pendingCount,
      lastAttemptAt: meta.lastAttemptAt,
      ...(meta.backfillCursor !== undefined ? { backfillCursor: meta.backfillCursor } : {}),
      lastSuccessAt: meta.lastSuccessAt,
      lastError: meta.lastError,
    };
  }

  /** 在途批次元信息（不读批次明细行）。 */
  async getInflightMeta(): Promise<CollectorInflightMeta | null> {
    const connection = await this.#connection();
    const row = await connection.run([COLLECTOR_INFLIGHT_STORE], "readonly", (tx) =>
      idbRequest(tx.objectStore(COLLECTOR_INFLIGHT_STORE).get("current") as IDBRequest<InflightRow | undefined>));
    if (!row) return null;
    return {
      remaining: [...row.remaining],
      gzipBase64: row.gzipBase64,
      signatureHex: row.signatureHex,
      pubkeyHex: row.pubkeyHex,
      trigger: row.trigger,
    };
  }

  /** 开始一个在途批次：元信息行 + 明细行 + 尝试 meta 同事务提交。 */
  beginInflight(inflight: CollectorInflight, attemptAtMs: number): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run(
        [COLLECTOR_INFLIGHT_STORE, COLLECTOR_INFLIGHT_ITEMS_STORE, COLLECTOR_META_STORE],
        "readwrite",
        async (tx) => {
          const items = tx.objectStore(COLLECTOR_INFLIGHT_ITEMS_STORE);
          const existing = await idbRequest(items.getAll() as IDBRequest<InflightItemRow[]>);
          for (const item of existing) await idbRequest(items.delete(item.seedHashHex) as IDBRequest<undefined>);
          let ord = 0;
          for (const [seedHashHex, record] of Object.entries(inflight.records)) {
            await idbRequest(items.put({
              seedHashHex, version: JSON.stringify(record), ord: ord++,
            } satisfies InflightItemRow) as IDBRequest<IDBValidKey>);
          }
          await idbRequest(tx.objectStore(COLLECTOR_INFLIGHT_STORE).put({
            key: "current",
            remaining: [...inflight.remaining],
            gzipBase64: inflight.gzipBase64,
            signatureHex: inflight.signatureHex,
            pubkeyHex: inflight.pubkeyHex,
            trigger: inflight.trigger,
          } satisfies InflightRow) as IDBRequest<IDBValidKey>);
          const meta = tx.objectStore(COLLECTOR_META_STORE);
          await idbRequest(meta.put({ key: "lastAttemptAt", value: attemptAtMs } satisfies MetaRow) as IDBRequest<IDBValidKey>);
          await idbRequest(meta.put({ key: "lastError", value: null } satisfies MetaRow) as IDBRequest<IDBValidKey>);
        },
      );
    });
  }

  /**
   * 取下一个在途发送目标：先持久化移除（防重发），不在配置内直接跳过；
   * 目标耗尽时在同一事务内按版本 pinning 确认并清除批次。
   * 返回 null 表示批次已处理完毕（或无批次）。
   */
  takeNextInflightTarget(activeEndpoints: ReadonlySet<string>): Promise<string | null> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      return connection.run(
        [COLLECTOR_INFLIGHT_STORE, COLLECTOR_INFLIGHT_ITEMS_STORE, COLLECTOR_CONFIRMED_STORE, COLLECTOR_PENDING_STORE],
        "readwrite",
        async (tx) => {
          const inflightStore = tx.objectStore(COLLECTOR_INFLIGHT_STORE);
          const row = await idbRequest(inflightStore.get("current") as IDBRequest<InflightRow | undefined>);
          if (!row) return null;
          const remaining = [...row.remaining];
          while (remaining.length) {
            const next = remaining.shift()!;
            if (activeEndpoints.has(next)) {
              await idbRequest(inflightStore.put({ ...row, remaining } satisfies InflightRow) as IDBRequest<IDBValidKey>);
              return next;
            }
          }
          // 全部目标已处理：只结清该批发送的版本，提交期间的新修改保留在 pending。
          const items = await idbRequest(
            tx.objectStore(COLLECTOR_INFLIGHT_ITEMS_STORE).getAll() as IDBRequest<InflightItemRow[]>);
          const confirmed = tx.objectStore(COLLECTOR_CONFIRMED_STORE);
          const pending = tx.objectStore(COLLECTOR_PENDING_STORE);
          for (const item of items) {
            let version: CollectorRecord;
            try {
              version = JSON.parse(item.version) as CollectorRecord;
            } catch {
              continue;
            }
            const currentRow = await idbRequest(pending.get(item.seedHashHex) as IDBRequest<PendingRow | undefined>);
            const current = currentRow?.record;
            if ((current && collectorSameRecord(current, version)) || !current) {
              await idbRequest(confirmed.put({
                seedHashHex: item.seedHashHex, entry: { ...version },
              } satisfies ConfirmedRow) as IDBRequest<IDBValidKey>);
              if (current) await idbRequest(pending.delete(item.seedHashHex) as IDBRequest<undefined>);
            }
          }
          await idbRequest(tx.objectStore(COLLECTOR_INFLIGHT_ITEMS_STORE).clear() as IDBRequest<undefined>);
          await idbRequest(inflightStore.delete("current") as IDBRequest<undefined>);
          return null;
        },
      );
    });
  }

  /** 过滤在途批次剩余目标（如删除端点/重置配置时）。 */
  filterInflightRemaining(keep: (url: string) => boolean): Promise<void> {
    return this.#enqueue(async () => {
      const connection = await this.#connection();
      await connection.run([COLLECTOR_INFLIGHT_STORE], "readwrite", async (tx) => {
        const store = tx.objectStore(COLLECTOR_INFLIGHT_STORE);
        const row = await idbRequest(store.get("current") as IDBRequest<InflightRow | undefined>);
        if (!row) return;
        const remaining = row.remaining.filter(keep);
        if (remaining.length !== row.remaining.length) {
          await idbRequest(store.put({ ...row, remaining } satisfies InflightRow) as IDBRequest<IDBValidKey>);
        }
      });
    });
  }
}
