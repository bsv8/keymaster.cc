// 采集持久化状态：确认态、待提交队列、发送中批次、介绍与配置。
// 单文档 `collector/state.json` 经 owner 文件句柄读写，写操作串行化。
// 与 seed meta、Catalog 映射分开存放，不混入可重建的派生数据。

import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import type { CollectorConfirmedEntry, CollectorInflight } from "./collectorQueue.js";
import type { CollectorRecord } from "./collectorCodec.js";

/** 持久化文档版本号。 */
const COLLECTOR_STATE_VERSION = 1;

/** 持久化路径（msfiles 根下，不在 meta/ 前缀内，不影响列表）。 */
const COLLECTOR_STATE_PATH = "collector/state.json";

/** 采集配置。 */
export interface CollectorPersistedConfig {
  /** 仅保存用户添加的服务，默认地址由运行环境和钱包网络决定。 */
  endpoints: string[];
  /** 启用开关。 */
  enabled: boolean;
}

/** 采集持久化文档。 */
export interface CollectorDoc {
  version: number;
  config: CollectorPersistedConfig;
  userEnabled?: boolean;
  /** 各 Hash 的介绍（旧记录缺省空字符串）。 */
  descriptions: Record<string, string>;
  /** 已确认状态。 */
  confirmed: Record<string, CollectorConfirmedEntry>;
  /** 待提交队列。 */
  pending: Record<string, CollectorRecord>;
  /** 发送中批次，重启后恢复。 */
  inflight: CollectorInflight | null;
  meta: {
    /** 缺省从头补齐，字符串为下一页游标，null 表示已完成。 */
    backfillCursor?: string | null;
    /** 最近尝试提交的毫秒时间戳（ hourly 触发基准）。 */
    lastAttemptAt: number;
    /** 最近成功的毫秒时间戳。 */
    lastSuccessAt: number | null;
    /** 最近失败原因。 */
    lastError: string | null;
  };
}

/** 空文档：采集开关对新钱包缺省开启；已保存配置中的显式 false 在 sanitizeDoc 中保留。 */
export function emptyCollectorDoc(defaultEnabled: boolean): CollectorDoc {
  return {
    version: COLLECTOR_STATE_VERSION,
    config: { endpoints: [], enabled: defaultEnabled },
    descriptions: {},
    confirmed: {},
    pending: {},
    inflight: null,
    meta: { lastAttemptAt: 0, lastSuccessAt: null, lastError: null },
  };
}

function sanitizeDoc(value: unknown, defaultEnabled: boolean): CollectorDoc {
  const doc = emptyCollectorDoc(defaultEnabled);
  // 根结构非法或版本不支持：明确抛错（调用方禁止写回），不以空文档覆盖原文件。
  // 支持的旧文档缺少可选字段时，仍按下方兼容规则逐项补齐缺省。
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("采集状态文档根结构非法");
  }
  const record = value as Record<string, unknown>;
  if (record.version !== COLLECTOR_STATE_VERSION) {
    throw new Error(`不支持的采集状态文档版本：${String(record.version)}`);
  }
  for (const key of ["descriptions", "confirmed", "pending"] as const) {
    if (typeof record[key] === "object" && record[key] !== null) {
      if (key === "descriptions") doc.descriptions = record[key] as Record<string, string>;
      if (key === "confirmed") doc.confirmed = record[key] as Record<string, CollectorConfirmedEntry>;
      if (key === "pending") doc.pending = record[key] as Record<string, CollectorRecord>;
    }
  }
  if (typeof record.inflight === "object" && record.inflight !== null) {
    const inflight = record.inflight as Record<string, unknown>;
    if (typeof inflight.gzipBase64 === "string" && typeof inflight.signatureHex === "string"
      && typeof inflight.pubkeyHex === "string" && typeof inflight.records === "object" && inflight.records !== null) {
      doc.inflight = {
        remaining: Array.isArray(inflight.remaining)
          ? inflight.remaining.filter((url): url is string => typeof url === "string")
          : [...doc.config.endpoints],
        gzipBase64: inflight.gzipBase64,
        signatureHex: inflight.signatureHex,
        pubkeyHex: inflight.pubkeyHex,
        records: inflight.records as Record<string, CollectorRecord>,
        trigger: typeof inflight.trigger === "string" ? inflight.trigger : "recovered",
      };
    }
  }
  if (typeof record.meta === "object" && record.meta !== null) {
    const meta = record.meta as Record<string, unknown>;
    if (typeof meta.backfillCursor === "string" || meta.backfillCursor === null) doc.meta.backfillCursor = meta.backfillCursor;
    if (typeof meta.lastAttemptAt === "number") doc.meta.lastAttemptAt = meta.lastAttemptAt;
    if (typeof meta.lastSuccessAt === "number" || meta.lastSuccessAt === null) doc.meta.lastSuccessAt = meta.lastSuccessAt as number | null;
    if (typeof meta.lastError === "string" || meta.lastError === null) doc.meta.lastError = meta.lastError as string | null;
  }
  return doc;
}

/**
 * 采集状态存储：读改写串行，调用方无需加锁。
 *
 * 只有确认文件不存在（新钱包）才使用空文档缺省；读取或 JSON 解析失败时
 * 保留错误状态：snapshot/update 均拒绝（update 不执行 mutate、不写回），
 * 下一次调用重新读取，成功后恢复。禁止把读取失败伪装成空文档再写回，
 * 否则会覆盖已有配置、确认态与队列。
 */
export class CollectorStore {
  #doc: CollectorDoc | null = null;
  #loadAttempt: Promise<CollectorDoc> | null = null;
  #queue: Promise<void> = Promise.resolve();

  constructor(private readonly store: BorrowedModuleFileStore, private readonly defaultEnabled: boolean, private readonly settings: import("@keymaster/contracts").SettingsService) {}

  async #ensureLoaded(): Promise<CollectorDoc> {
    if (this.#doc) return this.#doc;
    if (!this.#loadAttempt) {
      this.#loadAttempt = (async () => {
        const object = await this.store.get(COLLECTOR_STATE_PATH);
        // 不存在才是新钱包；读取/解析错误向上抛，不生成空文档。
        const doc = !object
          ? emptyCollectorDoc(this.defaultEnabled)
          : sanitizeDoc(JSON.parse(new TextDecoder().decode(object.bytes)) as unknown, this.defaultEnabled);
        const user = await this.settings.overrides(["msfile.collectorEnabled", "msfile.collectorEndpoints"]);
        doc.userEnabled = user["msfile.collectorEnabled"];
        doc.config.enabled = doc.userEnabled ?? this.defaultEnabled;
        doc.config.endpoints = user["msfile.collectorEndpoints"] ?? [];
        this.#doc = doc;
        return doc;
      })().finally(() => {
        this.#loadAttempt = null;
      });
    }
    return this.#loadAttempt;
  }

  /** 原子读改写：补齐时将分页读取也纳入队列，避免覆盖并发编辑，保存后返回其返回值。 */
  update<T>(mutate: (doc: CollectorDoc) => T | Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      try {
        const doc = await this.#ensureLoaded();
        const enabled = doc.userEnabled;
        const endpoints = JSON.stringify(doc.config.endpoints);
        const result = await mutate(doc);
        const { config, userEnabled, ...state } = doc;
        if (enabled !== userEnabled || endpoints !== JSON.stringify(config.endpoints)) {
          if (userEnabled === undefined && !config.endpoints.length) {
            await this.settings.clear(["msfile.collectorEnabled", "msfile.collectorEndpoints"]);
          } else {
            await this.settings.patch({
              ...(enabled !== userEnabled ? { "msfile.collectorEnabled": userEnabled } : {}),
              ...(endpoints !== JSON.stringify(config.endpoints) ? { "msfile.collectorEndpoints": config.endpoints } : {}),
            });
          }
        }
        await this.store.put(COLLECTOR_STATE_PATH, new TextEncoder().encode(JSON.stringify(state)));
        return result;
      } catch (error) {
        // 写入失败或加载失败：丢弃内存文档，下一次调用从磁盘重新读取，
        // 不把未持久化的修改留在内存里继续被后续调用使用。
        this.#doc = null;
        throw error;
      }
    });
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 只读快照（浅拷贝顶层，调用方不得直接修改后保存）。读取失败时向上抛错，调用方据此保持禁用。 */
  snapshot(): Promise<CollectorDoc> {
    return this.#queue.then(async () => {
      const doc = await this.#ensureLoaded();
      return JSON.parse(JSON.stringify(doc)) as CollectorDoc;
    });
  }
}
