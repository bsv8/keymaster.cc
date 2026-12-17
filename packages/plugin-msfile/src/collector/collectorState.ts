// 采集持久化状态：按业务记录直接读写（细则 §三采集行）。
//
// 已确认/待提交/介绍按 Seed Hash 分行，端点按序号分行，meta 与在途批次
// 单行保存。单文件操作只点查对应行（notifyStored/备注修改/入队确认均
// 不读取无关历史）；仅生成发送批次时允许一次读取全部待提交记录。
// 采集端点归 collector_endpoints 表；启用开关仍是 Settings 标量。
import type { SettingsService, SqliteDomainClient, SqliteStep } from "@keymaster/contracts";
import { sameJson } from "../storage/rowStore.js";

const DOMAIN = "msfile";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}
import { collectorSameRecord, type CollectorInflight } from "./collectorQueue.js";
import type { CollectorRecord } from "./collectorCodec.js";

/** 采集配置（持久化部分）。 */
export interface CollectorPersistedConfig {
  /** 仅保存用户添加的服务，默认地址由运行环境和钱包网络决定。 */
  endpoints: string[];
  /** 启用开关。 */
  enabled: boolean;
}

function collectorRecordFromRow(row: Record<string, unknown>): CollectorRecord {
  return {
    seedHashHex: bytesToHex(row.seed_hash as Uint8Array),
    fileName: String(row.file_name),
    description: String(row.description),
    fileSizeBytes: String(row.file_size_bytes),
    mediaType: String(row.media_type),
  };
}

function collectorRecordParams(record: CollectorRecord) {
  return [hexToBytes(record.seedHashHex), record.fileName, record.description, record.fileSizeBytes, record.mediaType];
}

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

  constructor(
    private readonly client: SqliteDomainClient,
    private readonly defaultEnabled: boolean,
    private readonly settings: SettingsService,
  ) {}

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
    const rows = await this.client.query(DOMAIN, "msfile.listCollectorEndpoints");
    return rows.map((row) => String(row.url));
  }

  /** 替换自定义端点集合（集合本身小：仅用户添加项）。 */
  setEndpoints(endpoints: string[]): Promise<void> {
    return this.#enqueue(async () => {
      await this.client.transact(DOMAIN, [
        { statementId: "msfile.clearCollectorEndpoints" },
        ...endpoints.map((url, ord) => ({ statementId: "msfile.insertCollectorEndpoint", params: [url, ord] })),
      ]);
    });
  }

  async getDescription(seedHashHex: string): Promise<string | undefined> {
    const rows = await this.client.query(DOMAIN, "msfile.getCollectorDescription", [hexToBytes(seedHashHex)]);
    if (!rows[0]) return undefined;
    return String(rows[0].description);
  }

  putDescription(seedHashHex: string, description: string): Promise<void> {
    return this.#enqueue(async () => {
      if (await this.getDescription(seedHashHex) !== description) {
        await this.client.execute(DOMAIN, "msfile.upsertCollectorDescription", [hexToBytes(seedHashHex), description]);
      }
    });
  }

  /**
   * 入队判定（点查已确认/待提交两行）：与已确认名称+介绍一致且无排队差异
   * 则 noop，否则只写该 Hash 的待提交行。
   */
  upsertPending(record: CollectorRecord): Promise<"queued" | "noop"> {
    return this.#enqueue(async () => {
      const seedBytes = hexToBytes(record.seedHashHex);
      const [confirmedResult, pendingResult] = await this.client.transact(DOMAIN, [
        { statementId: "msfile.getCollectorConfirmed", params: [seedBytes] },
        { statementId: "msfile.getCollectorPending", params: [seedBytes] },
      ]);
      const known = confirmedResult?.rows[0] ? collectorRecordFromRow(confirmedResult.rows[0]) : undefined;
      const queued = pendingResult?.rows[0] ? collectorRecordFromRow(pendingResult.rows[0]) : undefined;
      const matchesConfirmed = !!known && known.fileName === record.fileName && known.description === record.description;
      if (matchesConfirmed && (!queued || collectorSameRecord(queued, record))) return "noop" as const;
      if (!queued || !collectorSameRecord(queued, record)) {
        await this.client.execute(DOMAIN, "msfile.upsertCollectorPending", collectorRecordParams(record));
      }
      return "queued" as const;
    });
  }

  /**
   * 介绍编辑（点查）：同步介绍行；有待提交记录则更新其介绍；无待提交但有
   * 已确认记录且介绍变化时以已确认版本为基底入队。返回是否产生待发送变化。
   */
  applyDescription(seedHashHex: string, description: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const seedBytes = hexToBytes(seedHashHex);
      const [descResult, pendingResult, confirmedResult] = await this.client.transact(DOMAIN, [
        { statementId: "msfile.getCollectorDescription", params: [seedBytes] },
        { statementId: "msfile.getCollectorPending", params: [seedBytes] },
        { statementId: "msfile.getCollectorConfirmed", params: [seedBytes] },
      ]);
      const currentDescription = descResult?.rows[0] ? String(descResult.rows[0].description) : undefined;
      const queued = pendingResult?.rows[0] ? collectorRecordFromRow(pendingResult.rows[0]) : undefined;
      const known = confirmedResult?.rows[0] ? collectorRecordFromRow(confirmedResult.rows[0]) : undefined;
      const steps: SqliteStep[] = [];
      if (currentDescription !== description) {
        steps.push({
          statementId: "msfile.upsertCollectorDescription",
          params: [seedBytes, description],
        });
      }
      let changed = false;
      if (queued) {
        if (queued.description === description && known?.description === description) {
          // 无待发送变化。
        } else if (queued.description !== description) {
          steps.push({
            statementId: "msfile.upsertCollectorPending",
            params: collectorRecordParams({ ...queued, description }),
          });
          changed = true;
        } else {
          changed = true;
        }
      } else if (known && known.description !== description) {
        steps.push({
          statementId: "msfile.upsertCollectorPending",
          params: collectorRecordParams({ ...known, description }),
        });
        changed = true;
      }
      if (steps.length) await this.client.transact(DOMAIN, steps);
      return changed;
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
      const readSteps: SqliteStep[] = [];
      for (const stale of records) {
        const seedBytes = hexToBytes(stale.seedHashHex);
        readSteps.push(
          { statementId: "msfile.getFileRow", params: [seedBytes] },
          { statementId: "msfile.getCollectorDescription", params: [seedBytes] },
          { statementId: "msfile.getCollectorConfirmed", params: [seedBytes] },
          { statementId: "msfile.getCollectorPending", params: [seedBytes] },
        );
      }
      const results = readSteps.length
        ? await this.client.transact(DOMAIN, readSteps)
        : [];
      const steps: SqliteStep[] = [];
      records.forEach((stale, index) => {
        const hash = stale.seedHashHex;
        const seedBytes = hexToBytes(hash);
        const fileRow = results[index * 4]?.rows[0];
        if (!fileRow) return;
        const record: CollectorRecord = {
          seedHashHex: hash,
          fileName: String(fileRow.file_name),
          description: String(fileRow.description),
          mediaType: String(fileRow.media_type),
          fileSizeBytes: String(fileRow.file_size_bytes),
        };
        const descriptionRow = results[index * 4 + 1]?.rows[0];
        if ((descriptionRow ? String(descriptionRow.description) : undefined) !== record.description) {
          steps.push({
            statementId: "msfile.upsertCollectorDescription",
            params: [seedBytes, record.description],
          });
        }
        const known = results[index * 4 + 2]?.rows[0] ? collectorRecordFromRow(results[index * 4 + 2]!.rows[0]!) : undefined;
        const queued = results[index * 4 + 3]?.rows[0] ? collectorRecordFromRow(results[index * 4 + 3]!.rows[0]!) : undefined;
        const matchesConfirmed = !!known && known.fileName === record.fileName && known.description === record.description;
        if (matchesConfirmed && (!queued || collectorSameRecord(queued, record))) return;
        if (!queued || !collectorSameRecord(queued, record)) {
          steps.push({
            statementId: "msfile.upsertCollectorPending",
            params: collectorRecordParams(record),
          });
        }
      });
      steps.push({
        statementId: "msfile.upsertCollectorMeta",
        params: ["backfillCursor", nextCursor, null],
      });
      await this.client.transact(DOMAIN, steps);
    });
  }

  /** 生成发送批次时读取全部待提交记录（协议允许一次提交全部待发送）。 */
  async loadPendingBatch(): Promise<CollectorRecord[]> {
    const rows = await this.client.query(DOMAIN, "msfile.listCollectorPending");
    return rows.map((row) => collectorRecordFromRow(row));
  }

  /** 待提交计数：只数 pending 表。 */
  async countPending(): Promise<number> {
    const rows = await this.client.query(DOMAIN, "msfile.countCollectorPending");
    return Number(rows[0]?.n ?? 0);
  }

  async getMeta(): Promise<CollectorMeta> {
    const rows = await this.client.query(DOMAIN, "msfile.listCollectorMeta");
    const meta: CollectorMeta = { lastAttemptAt: 0, lastSuccessAt: null, lastError: null };
    for (const row of rows) {
      const key = String(row.key);
      if (key === "backfillCursor") meta.backfillCursor = row.value_text === null || row.value_text === undefined ? null : String(row.value_text);
      if (key === "lastAttemptAt" && row.value_int !== null && row.value_int !== undefined) meta.lastAttemptAt = Number(row.value_int);
      if (key === "lastSuccessAt") meta.lastSuccessAt = row.value_int === null || row.value_int === undefined ? null : Number(row.value_int);
      if (key === "lastError") meta.lastError = row.value_text === null || row.value_text === undefined ? null : String(row.value_text);
    }
    return meta;
  }

  /** 只写变化的 meta 键；值 undefined 表示删除该键（回补齐起点语义）。 */
  setMeta(partial: Partial<Record<CollectorMetaKey, unknown>>): Promise<void> {
    return this.#enqueue(async () => {
      const rows = await this.client.query(DOMAIN, "msfile.listCollectorMeta");
      const typedValue = (row: Record<string, unknown>): string | number | null => {
        const key = String(row.key);
        if (key === "lastAttemptAt" || key === "lastSuccessAt") return row.value_int === null || row.value_int === undefined ? null : Number(row.value_int);
        return row.value_text === null || row.value_text === undefined ? null : String(row.value_text);
      };
      const currentByKey = new Map(rows.map((row) => [String(row.key), typedValue(row)] as const));
      const steps: SqliteStep[] = [];
      for (const key of META_KEYS) {
        if (!(key in partial)) continue;
        const next = partial[key];
        if (next === undefined) {
          if (currentByKey.has(key)) steps.push({ statementId: "msfile.deleteCollectorMeta", params: [key] });
        } else if (!sameJson(currentByKey.get(key), next)) {
          const isIntKey = key === "lastAttemptAt" || key === "lastSuccessAt";
          steps.push({
            statementId: "msfile.upsertCollectorMeta",
            params: [key, isIntKey ? null : (next as string | null), isIntKey ? (next as number | null) : null],
          });
        }
      }
      if (steps.length) await this.client.transact(DOMAIN, steps);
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
    const rows = await this.client.query(DOMAIN, "msfile.getCollectorInflight");
    if (!rows[0]) return null;
    const remainingRows = await this.client.query(DOMAIN, "msfile.listCollectorInflightRemaining");
    return {
      remaining: remainingRows.map((row) => String(row.url)),
      gzipBase64: String(rows[0].gzip_base64),
      signatureHex: String(rows[0].signature_hex),
      pubkeyHex: String(rows[0].pubkey_hex),
      trigger: String(rows[0].trigger),
    };
  }

  /** 开始一个在途批次：元信息行 + 明细行 + 尝试 meta 同事务提交。 */
  beginInflight(inflight: CollectorInflight, attemptAtMs: number): Promise<void> {
    return this.#enqueue(async () => {
      const steps: SqliteStep[] = [{ statementId: "msfile.clearCollectorInflightItems" }];
      let ord = 0;
      for (const [seedHashHex, record] of Object.entries(inflight.records)) {
        steps.push({
          statementId: "msfile.insertCollectorInflightItem",
          params: [...collectorRecordParams(record).slice(0, 1), ord++, ...collectorRecordParams(record).slice(1)],
        });
        void seedHashHex;
      }
      steps.push(
        {
          statementId: "msfile.upsertCollectorInflight",
          params: [inflight.gzipBase64, inflight.signatureHex, inflight.pubkeyHex, inflight.trigger],
        },
        { statementId: "msfile.deleteCollectorInflightRemaining" },
        ...inflight.remaining.map((url, remainingOrd) => ({
          statementId: "msfile.insertCollectorInflightRemaining",
          params: [remainingOrd, url],
        })),
        { statementId: "msfile.upsertCollectorMeta", params: ["lastAttemptAt", null, attemptAtMs] },
        { statementId: "msfile.upsertCollectorMeta", params: ["lastError", null, null] },
      );
      await this.client.transact(DOMAIN, steps);
    });
  }

  /**
   * 取下一个在途发送目标：先持久化移除（防重发），不在配置内直接跳过；
   * 目标耗尽时在同一事务内按版本 pinning 确认并清除批次。
   * 返回 null 表示批次已处理完毕（或无批次）。
   */
  takeNextInflightTarget(activeEndpoints: ReadonlySet<string>): Promise<string | null> {
    return this.#enqueue(async () => {
      const metaRows = await this.client.query(DOMAIN, "msfile.getCollectorInflight");
      if (!metaRows[0]) return null;
      const remainingRows = await this.client.query(DOMAIN, "msfile.listCollectorInflightRemaining");
      const remaining = remainingRows.map((r) => String(r.url));
      while (remaining.length) {
        const next = remaining.shift()!;
        if (activeEndpoints.has(next)) {
          await this.client.transact(DOMAIN, [
            { statementId: "msfile.deleteCollectorInflightRemaining" },
            ...remaining.map((url, remainingOrd) => ({
              statementId: "msfile.insertCollectorInflightRemaining",
              params: [remainingOrd, url],
            })),
          ]);
          return next;
        }
      }
      // 全部目标已处理：只结清该批发送的版本，提交期间的新修改保留在 pending。
      const itemRows = await this.client.query(DOMAIN, "msfile.listCollectorInflightItems");
      const items = itemRows.map((r) => collectorRecordFromRow(r));
      const pendResults = items.length
        ? await this.client.transact(DOMAIN, items.map((item) => ({ statementId: "msfile.getCollectorPending", params: [hexToBytes(item.seedHashHex)] })))
        : [];
      const steps: SqliteStep[] = [];
      items.forEach((version, index) => {
        const current = pendResults[index]?.rows[0] ? collectorRecordFromRow(pendResults[index]!.rows[0]!) : undefined;
        if ((current && collectorSameRecord(current, version)) || !current) {
          steps.push({
            statementId: "msfile.upsertCollectorConfirmed",
            params: collectorRecordParams(version),
          });
          if (current) steps.push({ statementId: "msfile.deleteCollectorPending", params: [hexToBytes(version.seedHashHex)] });
        }
      });
      steps.push(
        { statementId: "msfile.clearCollectorInflightItems" },
        { statementId: "msfile.deleteCollectorInflight" },
      );
      await this.client.transact(DOMAIN, steps);
      return null;
    });
  }

  /** 过滤在途批次剩余目标（如删除端点/重置配置时）。 */
  filterInflightRemaining(keep: (url: string) => boolean): Promise<void> {
    return this.#enqueue(async () => {
      const rows = await this.client.query(DOMAIN, "msfile.getCollectorInflight");
      if (!rows[0]) return;
      const remainingRows = await this.client.query(DOMAIN, "msfile.listCollectorInflightRemaining");
      const current = remainingRows.map((r) => String(r.url));
      const remaining = current.filter(keep);
      if (remaining.length !== current.length) {
        await this.client.transact(DOMAIN, [
          { statementId: "msfile.deleteCollectorInflightRemaining" },
          ...remaining.map((url, ord) => ({ statementId: "msfile.insertCollectorInflightRemaining", params: [ord, url] })),
        ]);
      }
    });
  }
}
