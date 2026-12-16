// 采集服务：队列、触发、签名和串行提交的编排。
// 调度与签名由 Worker 侧驱动；锁定后停止新签名，解锁后恢复。
// dev 保留诊断日志，生产不输出诊断内容、不记录秘密。

import type { ActiveKeyCrypto, BorrowedModuleFileStore, MsFileCollectorConfig, MsFileCollectorConfigInput, MsFileCollectorHealthResult, MsFileCollectorStatus } from "@keymaster/contracts";
import {
  COLLECTOR_HEADERS,
  COLLECTOR_SIG_VERSION,
  collectorBase64Decode,
  collectorBase64Encode,
  collectorCanonicalJson,
  collectorDigestInput,
  collectorHealthUrl,
  collectorHex,
  collectorSubmissionUrl,
  defaultCollectorGzip,
  defaultCollectorSha256,
  type CollectorGzip,
  type CollectorRecord,
  type CollectorSha256,
} from "./collectorCodec.js";
import {
  COLLECTOR_HOURLY_MS,
  collectorConfirm,
  collectorShouldTrigger,
  collectorUpsert,
  type CollectorInflight,
} from "./collectorQueue.js";
import { CollectorStore } from "./collectorState.js";

/** 基址、提交 URL 和健康 URL 指向同一个服务。 */
function endpointKey(endpoint: string): string {
  return new URL(collectorSubmissionUrl(endpoint)).href;
}

/** 签名能力：Vault 受限摘要签名（der）。 */
export interface CollectorSigner {
  /** 当前压缩公钥 hex。 */
  pubkeyHex: string;
  /** 对 32 字节摘要签名，返回 low-S DER。 */
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
}

export interface CollectorServiceDeps {
  volume: import("@keymaster/contracts").MsFileVolume;
  /** owner 文件句柄（msfiles 根）。 */
  files: BorrowedModuleFileStore;
  /** 当前 owner 的 Vault 签名能力；锁定后拒绝。 */
  crypto: () => Promise<ActiveKeyCrypto>;
  /** 当前会话是否仍有效（epoch 一致且已解锁），失效即自停。 */
  isAlive: () => boolean;
  now?: () => number;
  gzip?: CollectorGzip;
  sha256?: CollectorSha256;
  fetchFn?: typeof fetch;
  /** 存活检查间隔，缺省 60s。 */
  tickMs?: number;
  settings: import("@keymaster/contracts").SettingsService;
  defaultEnabled: boolean;
  defaultEndpoint: string;
  /** dev 诊断开关，生产保持关闭。 */
  diagnostics?: boolean;
}

/** 采集服务：同一时刻只发送一个批次，同批串行发送，失败跳过。 */
export class CollectorService {
  readonly #store: CollectorStore;
  readonly #deps: CollectorServiceDeps;
  #started = false;
  #stopped = false;
  #hourlyTimer: ReturnType<typeof setTimeout> | undefined;
  #testedEndpoint: string | null = null;
  #testSequence = 0;
  #sending = false;
  #backfilling = false;

  constructor(deps: CollectorServiceDeps) {
    this.#deps = deps;
    this.#store = new CollectorStore(deps.files, deps.defaultEnabled, deps.settings);
  }

  nowMs(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #log(event: string, detail?: unknown): void {
    if (!this.#deps.diagnostics) return;
    console.debug(`[msfile-collector] ${event}`, detail ?? "");
  }

  /** 启动调度：恢复未完成批次，开始每小时检查。 */
  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#log("service.start");
    void this.#resumeInflightIfNeeded().catch(error => this.#log("resume.failed", String(error)));
    void this.#backfill();
    this.#armHourly();
  }

  /** 停止调度，不再发起新签名。锁定/撤销后调用。 */
  stop(): void {
    this.#stopped = true;
    if (this.#hourlyTimer !== undefined) clearTimeout(this.#hourlyTimer);
    this.#hourlyTimer = undefined;
    this.#log("service.stop");
  }

  /** 仅恢复尚未尝试的目标，已尝试者不重发。 */
  async #resumeInflightIfNeeded(): Promise<void> {
    if (!this.#alive() || this.#sending) return;
    let doc;
    try {
      doc = await this.#store.snapshot();
    } catch (error) {
      this.#log("resume.load-failed", error instanceof Error ? error.message : String(error));
      return;
    }
    if (!doc.config.enabled || !doc.inflight) return;
    // 快照返回后状态可能已变：取互斥前同步复核（与置位之间无 await，不会被并发入口穿透）。
    if (!this.#alive() || this.#sending) return;
    this.#sending = true;
    try {
      this.#log("resume.inflight");
      await this.#sendInflight();
    } finally {
      this.#sending = false;
    }
  }

  #alive(): boolean {
    if (this.#stopped) return false;
    try {
      return this.#deps.isAlive();
    } catch {
      return false;
    }
  }

  #armHourly(): void {
    if (this.#stopped) return;
    const tickMs = this.#deps.tickMs ?? 60_000;
    this.#hourlyTimer = setTimeout(() => {
      this.#hourlyTimer = undefined;
      if (!this.#alive()) {
        this.stop();
        return;
      }
      void this.#tickHourly().catch(error => this.#log("tick.failed", String(error))).finally(() => this.#armHourly());
    }, tickMs);
    this.#hourlyTimer.unref?.();
  }

  async #tickHourly(): Promise<void> {
    // 先恢复未完成批次（含读取失败恢复后的首个调度周期）。
    await this.#resumeInflightIfNeeded();
    let ready: boolean;
    try {
      ready = await this.#store.snapshot().then(doc => {
        if (doc.config.enabled && doc.meta.backfillCursor !== null) void this.#backfill();
        if (!doc.config.enabled || doc.inflight) return false;
        if (Object.keys(doc.pending).length === 0) return false;
        return this.nowMs() - doc.meta.lastAttemptAt >= COLLECTOR_HOURLY_MS;
      });
    } catch (error) {
      this.#log("tick.load-failed", error instanceof Error ? error.message : String(error));
      return;
    }
    if (ready) await this.#submit("hourly");
  }

  /** 每页与队列一起落盘。未完成时由下一次调度或解锁续扫，已完成不读仓。 */
  async #backfill(): Promise<void> {
    if (!this.#alive() || this.#backfilling) return;
    this.#backfilling = true;
    try {
      const state = await this.#store.snapshot();
      if (!state.config.enabled || state.meta.backfillCursor === null) return;
      while (this.#alive()) {
        const more = await this.#store.update(async doc => {
          if (!this.#alive() || !doc.config.enabled || doc.meta.backfillCursor === null) return false;
          const cursor = doc.meta.backfillCursor;
          const page = await this.#deps.volume.search({ query: "", limit: 200, ...(cursor === undefined ? {} : { cursor }) });
          if (!this.#alive()) throw new Error("MSFile collector session expired");
          for (const { seedHashHex, fileName, description, mediaType, fileSizeBytes } of page.files) {
            doc.descriptions[seedHashHex] = description;
            collectorUpsert(doc.confirmed, doc.pending, { seedHashHex, fileName, description, mediaType, fileSizeBytes });
          }
          doc.meta.backfillCursor = page.nextCursor ?? null;
          return page.nextCursor !== undefined;
        });
        await this.#maybeEarly();
        if (!more) break;
      }
    } catch (error) {
      if (this.#alive()) console.error("MSFile collector backfill failed", error);
    } finally {
      this.#backfilling = false;
    }
  }

  /** 全仓文件完整入库、改名或更新备注后通知。待发送记录取最新注释（含初次导入附带注释与空字符串）。 */
  async notifyStored(input: { seedHashHex: string; fileName: string; mediaType: string; fileSizeBytes: string; description?: string }): Promise<void> {
    const result = await this.#store.update((doc) => {
      const description = input.description ?? doc.descriptions[input.seedHashHex] ?? "";
      doc.descriptions[input.seedHashHex] = description;
      const { description: _inputDescription, ...rest } = input;
      void _inputDescription;
      const record: CollectorRecord = { ...rest, description };
      return collectorUpsert(doc.confirmed, doc.pending, record);
    });
    if (result === "noop") return;
    this.#log("notify.stored", { seed: input.seedHashHex });
    await this.#maybeEarly();
  }

  /** 介绍编辑成功后更新队列；无记录可附着时只保存介绍。 */
  async setDescription(seedHashHex: string, description: string): Promise<void> {
    const queued = await this.#store.update((doc) => {
      doc.descriptions[seedHashHex] = description;
      const queuedRecord = doc.pending[seedHashHex];
      if (queuedRecord) {
        const known = doc.confirmed[seedHashHex];
        if (queuedRecord.description === description && known?.description === description) return false;
        doc.pending[seedHashHex] = { ...queuedRecord, description };
        return true;
      }
      const known = doc.confirmed[seedHashHex];
      if (!known || known.description === description) return false;
      doc.pending[seedHashHex] = { ...known, description };
      return true;
    });
    if (queued) {
      this.#log("description.set", { seed: seedHashHex });
      await this.#maybeEarly();
    }
  }

  #endpoints(custom: string[]): string[] {
    const unique = new Map<string, string>();
    for (const endpoint of [this.#deps.defaultEndpoint, ...custom]) {
      // 旧配置中无效的地址仍需可见、可删除。
      let key = endpoint;
      try { key = endpointKey(endpoint); } catch { /* 保留原值 */ }
      if (!unique.has(key)) unique.set(key, endpoint);
    }
    return [...unique.values()];
  }

  async getConfig(): Promise<MsFileCollectorConfig> {
    const { config } = await this.#store.snapshot();
    return { enabled: config.enabled, defaultEndpoint: this.#deps.defaultEndpoint, endpoints: this.#endpoints(config.endpoints) };
  }

  async updateConfig(input: MsFileCollectorConfigInput): Promise<MsFileCollectorConfig> {
    await this.#store.update(doc => {
      const config = doc.config;
      if ("reset" in input || "enabled" in input) delete doc.meta.backfillCursor;
      if ("reset" in input && input.reset) {
        config.enabled = this.#deps.defaultEnabled;
        delete doc.userEnabled;
        config.endpoints = [];
        if (doc.inflight) doc.inflight.remaining = doc.inflight.remaining.filter(url => url === this.#deps.defaultEndpoint);
      } else if ("enabled" in input && typeof input.enabled === "boolean") {
        doc.userEnabled = input.enabled;
        config.enabled = input.enabled;
      } else if ("add" in input && typeof input.add === "string") {
        const endpoint = input.add.trim();
        if (endpoint !== this.#testedEndpoint) throw new Error("请先测试采集服务");
        const endpoints = this.#endpoints(config.endpoints);
        if (this.#endpoints([...endpoints, endpoint]).length === endpoints.length) throw new Error("采集服务已存在");
        config.endpoints.push(endpoint);
      } else if ("remove" in input && typeof input.remove === "string") {
        if (!this.#endpoints(config.endpoints).slice(1).includes(input.remove)) throw new Error("不能删除默认或不存在的采集服务");
        config.endpoints = config.endpoints.filter(url => url !== input.remove);
        if (doc.inflight) doc.inflight.remaining = doc.inflight.remaining.filter(url => url !== input.remove);
      } else {
        throw new Error("无效的采集设置");
      }
    });
    this.#testedEndpoint = null;
    const config = await this.getConfig();
    this.#log("config.update", { enabled: config.enabled, count: config.endpoints.length });
    if (config.enabled && ("enabled" in input || "reset" in input)) {
      void this.#backfill();
      void this.#resumeInflightIfNeeded().then(() => this.#maybeEarly())
        .catch(error => this.#log("resume.failed", String(error)));
    }
    return config;
  }

  /**
   * 测试采集服务：GET 健康接口（/v1/health），不依赖已保存配置、不发送文件信息。
   * endpoint 可为完整提交 URL 或基地址，与提交地址同级推导健康地址。
   * 网络/HTTP/响应不符均返回失败结果（不抛错），仅调用方取消时向上抛出。
   */
  async testHealth(endpoint: string, signal?: AbortSignal): Promise<MsFileCollectorHealthResult> {
    const fail = (error: string, httpStatus: number | null = null, status: string | null = null): MsFileCollectorHealthResult => {
      this.#log("health.failed", { error, httpStatus, status });
      return { ok: false, httpStatus, status, error };
    };
    const sequence = ++this.#testSequence;
    this.#testedEndpoint = null;
    const target = endpoint.trim();
    if (target === "") return fail("采集服务地址不能为空");
    try {
      const url = new URL(target);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        return fail("请使用不含凭据、查询参数或片段的 HTTP(S) 地址");
      }
    } catch {
      return fail("采集服务地址不是合法 URL");
    }
    const timeout = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(10_000) : undefined;
    const combined = signal && timeout ? AbortSignal.any([signal, timeout]) : (signal ?? timeout);
    const fetchFn = this.#deps.fetchFn ?? fetch;
    let response: Response;
    try {
      response = await fetchFn(collectorHealthUrl(target), {
        method: "GET",
        ...(combined === undefined ? {} : { signal: combined }),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return fail(error instanceof Error ? error.message : String(error));
    }
    const body = await response.json().catch(() => null) as { version?: unknown; status?: unknown; message?: unknown } | null;
    const status = typeof body?.status === "string" ? body.status : null;
    // 严格按协议：健康成功仅指 HTTP 200（与 Go SDK 一致），202 等非 200 一律失败。
    if (response.status !== 200) {
      const detail = typeof body?.message === "string" && body.message !== "" ? `: ${body.message}` : "";
      return fail(`HTTP ${response.status}${detail}`, response.status, status);
    }
    if (body?.version !== 1 || status !== "ok") {
      return fail(`响应不符合健康约定（version=${String(body?.version ?? "无")} status=${status ?? "无"}）`, response.status, status);
    }
    if (sequence === this.#testSequence) this.#testedEndpoint = target;
    this.#log("health.ok", { status: response.status });
    return { ok: true, httpStatus: response.status, status, error: null };
  }

  async getStatus(): Promise<MsFileCollectorStatus> {
    const doc = await this.#store.snapshot();
    return {
      enabled: doc.config.enabled,
      endpoints: this.#endpoints(doc.config.endpoints),
      pendingCount: Object.keys(doc.pending).length,
      inflight: doc.inflight !== null,
      lastSuccessAt: doc.meta.lastSuccessAt,
      lastError: doc.meta.lastError,
    };
  }

  async #maybeEarly(): Promise<void> {
    if (!this.#alive()) return;
    let trigger: string | null;
    try {
      trigger = await this.#store.snapshot().then((doc) => {
        if (!doc.config.enabled || doc.inflight) return null;
        return collectorShouldTrigger(Object.keys(doc.pending).length, this.nowMs(), doc.meta.lastAttemptAt) === "early" ? "early" : null;
      });
    } catch (error) {
      this.#log("maybe-early.load-failed", error instanceof Error ? error.message : String(error));
      return;
    }
    if (trigger) await this.#submit(trigger);
  }

  /** 测试与管理入口：忽略计时器立即尝试。 */
  async flush(): Promise<boolean> {
    if (!this.#alive()) return false;
    let ready: boolean;
    try {
      ready = await this.#store.snapshot().then((doc) => {
        if (!doc.config.enabled || doc.inflight) return false;
        return Object.keys(doc.pending).length > 0;
      });
    } catch (error) {
      this.#log("flush.load-failed", error instanceof Error ? error.message : String(error));
      return false;
    }
    if (!ready) return false;
    await this.#submit("manual");
    return true;
  }

  async #submit(trigger: string): Promise<void> {
    if (this.#sending || !this.#alive()) return;
    this.#sending = true;
    try {
      const { config, pending, inflight } = await this.#store.snapshot();
      const records = Object.values(pending);
      if (!config.enabled || inflight || !records.length) return;
      const targets = this.#endpoints(config.endpoints);
      const canonical = new TextEncoder().encode(collectorCanonicalJson(records));
      const gzip = await (this.#deps.gzip ?? defaultCollectorGzip)(canonical);
      const digest = await (this.#deps.sha256 ?? defaultCollectorSha256)(collectorDigestInput(gzip));
      const signer = await this.#buildSigner();
      const signature = await signer.signDigest(digest);
      const signatureHex = collectorHex(signature);
      await this.#store.update((doc) => {
        const current = this.#endpoints(doc.config.endpoints);
        const inflight: CollectorInflight = {
          remaining: targets.filter(url => current.includes(url)),
          gzipBase64: collectorBase64Encode(gzip),
          signatureHex,
          pubkeyHex: signer.pubkeyHex,
          records: Object.fromEntries(records.map((record) => [record.seedHashHex, record])),
          trigger,
        };
        doc.inflight = inflight;
        doc.meta.lastError = null;
        doc.meta.lastAttemptAt = this.nowMs();
      });
      await this.#sendInflight();
    } catch (error) {
      this.#log("submit.prepare-failed", error instanceof Error ? error.message : String(error));
      await this.#store.update((doc) => {
        doc.meta.lastError = error instanceof Error ? error.message : String(error);
      });
    } finally {
      this.#sending = false;
    }
  }

  async #buildSigner(): Promise<CollectorSigner> {
    const crypto = await this.#deps.crypto();
    const identity = crypto.getIdentity();
    const pubkeyHex = identity.publicKeyHex.toLowerCase();
    if (!/^[0-9a-f]{66}$/.test(pubkeyHex)) throw new Error("采集签名需要 33 字节压缩公钥");
    return {
      pubkeyHex,
      signDigest: async (digest: Uint8Array) => {
        if (digest.byteLength !== 32) throw new Error("采集签名摘要必须为 32 字节");
        const current = crypto.getIdentity();
        if (current.publicKeyHex.toLowerCase() !== pubkeyHex) throw new Error("签名期间 active Key 已变化");
        const result = await crypto.signDigest({ digest: digest.slice().buffer as ArrayBuffer, format: "der" });
        if (result.format !== "der") throw new Error("Vault 返回了错误的签名格式");
        return new Uint8Array(result.signature).slice();
      },
    };
  }

  /** 每个服务只尝试一次。先持久化进度，避免超时或重启重复上报。 */
  async #sendInflight(): Promise<void> {
    const batch = (await this.#store.snapshot()).inflight;
    if (!batch) return;
    const gzip = collectorBase64Decode(batch.gzipBase64);
    while (this.#alive()) {
      const endpoint = await this.#store.update(doc => {
        const current = doc.inflight;
        if (!current || !doc.config.enabled || !this.#alive()) return null;
        const active = this.#endpoints(doc.config.endpoints);
        while (current.remaining.length) {
          const next = current.remaining.shift()!;
          if (active.includes(next)) return next;
        }
        // 全部目标均已处理（包括失败跳过），只结清该批版本。
        collectorConfirm(doc.confirmed, doc.pending, current.records);
        doc.inflight = null;
        return null;
      });
      if (!endpoint || !this.#alive()) return;
      let failure: string | null = null;
      try {
        const response = await (this.#deps.fetchFn ?? fetch)(collectorSubmissionUrl(endpoint), {
          method: "POST",
          headers: {
            "content-type": "application/gzip",
            [COLLECTOR_HEADERS.pubkey]: batch.pubkeyHex,
            [COLLECTOR_HEADERS.signature]: batch.signatureHex,
            [COLLECTOR_HEADERS.sigVersion]: String(COLLECTOR_SIG_VERSION),
          },
          body: gzip as BodyInit,
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const receipt = await response.json() as { archiveId?: string };
        if (!receipt?.archiveId) throw new Error("missing archiveId");
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        this.#log("send.skipped", failure);
      }
      await this.#store.update(doc => {
        if (failure !== null) doc.meta.lastError = failure;
        else doc.meta.lastSuccessAt = this.nowMs();
      });
    }
  }
}
