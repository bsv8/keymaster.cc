import { traceDev, parseWocFeeRecommendation, type LogContext } from "@keymaster/contracts";
import { observedPropagation } from "./transactionObservation.js";
import { normalizeWocBroadcastReceipt } from "./broadcastReceipt.js";
import { parseSpentOutput, parseSpentBatch, validateSpentOutpoints } from "./spentReceipt.js";
// packages/plugin-woc/src/wocActor.ts
// WOC actor mailbox：注册 target="woc" 的 handler 统一处理 WOC 消息。
//
// 设计缘由：
//   - wocActor 是 MessageBus 的 handler 策略，不是另一套总线。
//   - 在 attach 时向 messageBus 注册 7 个 woc.* 类型的 handler；detach
//     时取消注册。
//   - handler 不直接 await 完整 fetch，而是把消息加入内部 priority queue
//     并返回 deferred promise；actor 的 pump 串行消费。
//   - priority queue + sliding window rate limit + 429 backoff + Web Locks
//     协调 + fetchJson + 404 空结果翻译 + cancel/timeout + snapshot 都
//     集中在 actor 内部。
//   - 业务插件仍走 woc.service，woc.service 内部通过 messageBus.request
//     把请求投递给 actor。
//   - actor mailbox 使用内存消息，不做 platform K-V repository 持久化。
//   - 阶段 2：handler 收到的 message envelope 携带 MessageBus 内部 signal
//     （覆盖 caller signal + timeout）。actor 内部不再造 AbortController，
//     直接把 message.signal 接到 fetch 链路。

import type {
  BsvNetwork,
  WocBalanceResponse,
  WocBroadcastResult,
  WocConfig,
  WocHistoryPage,
  WocQueueSnapshot,
  WocRequestPriority,
  WocTransactionObservation,
  WocSpentOutput,
  WocOutpoint,
  WocSpentResult,
  WocUnconfirmedHistory,
  WocUtxoResponse,
} from "@keymaster/contracts";
import type { Message, MessageBus } from "webloom-framework";
import { WOC_PRIORITY } from "@keymaster/contracts";
import { WOC_BASE_URL, normalizeWocConfig } from "./wocSettings.js";
import {
  WOC_ACTOR_ACCEPT_CONCURRENCY,
  WOC_ACTOR_TARGET,
  WOC_MSG,
  type WocBalancePayload,
  type WocBroadcastPayload,
  type WocHistoryPayload,
  type WocChainHeightPayload,
  type WocSpentOutputPayload,
  type WocSpentOutputsPayload,
  type WocTransactionObservationPayload,
  type WocRawTransactionPayload,
  type WocStasListTokensPayload,
  type WocUtxosPayload,
  type WocTxOutputScriptPayload
} from "./wocMessages.js";
import type {
  WocStasTokenEntry
} from "@keymaster/contracts";

const DEFAULT_TIMEOUT_MS = 15_000;
const WEB_LOCK_NAME = "woc.service.send";

interface ActorEntry {
  priority: number;
  sequence: number;
  signal: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  /** endpoint 解析后的 fetch 执行体。 */
  run: (signal: AbortSignal) => Promise<unknown>;
  /** 业务标签（用于 snapshot）。 */
  label: string;
  /**
   * 唯一终态守卫。abort listener 与 fetch Promise 完成都能调用
   * resolve/reject；settled 保证所有副作用只发生一次。
   */
  settled: boolean;
}

interface Locker {
  request<T>(name: string, cb: () => Promise<T>): Promise<T | undefined>;
}

/** 把 hex 字符串转成字节数组。 */
function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new Error("Invalid hex length");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) {
      throw new Error("Invalid hex string");
    }
    out[i] = byte;
  }
  return out;
}

/** 把字节数组转成 hex 字符串。 */
function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 规范化 txid：去掉 0x 前缀并转小写。 */
function normalizeTxidHex(txid: string): string {
  return txid.startsWith("0x") ? txid.slice(2).toLowerCase() : txid.toLowerCase();
}

/** 计算 rawTxHex 的 canonical txid（double-SHA256 后字节序反转）。 */
async function calcCanonicalTxidFromRawTxHex(rawTxHex: string): Promise<string> {
  const input = hexToBytes(rawTxHex);
  const firstInput = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
  const first = await crypto.subtle.digest("SHA-256", firstInput);
  const second = await crypto.subtle.digest("SHA-256", first);
  const digest = new Uint8Array(second);
  digest.reverse();
  return bytesToHex(digest);
}

function getLocker(): Locker | undefined {
  if (typeof navigator === "undefined") return undefined;
  const nav = navigator as Navigator & { locks?: Locker };
  return nav.locks;
}

export interface WocActorHandle {
  /** 把 actor 的 handler 注册到指定 messageBus。幂等。 */
  attach(messageBus: MessageBus): void;
  /** 取消注册。 */
  detach(): void;
  getConfig(): WocConfig;
  updateConfig(input: Partial<WocConfig>): WocConfig;
  onConfigChange(handler: (c: WocConfig) => void): () => void;
  getQueueSnapshot(): WocQueueSnapshot;
  onQueueChange(handler: (s: WocQueueSnapshot) => void): () => void;
  /** 保留兼容的异步就绪钩子；actor 不读取持久化配置。 */
  ready(): Promise<void>;
  dispose(): void;
}

export interface CreateWocActorOptions {
  /** Coordinator bootstrap 提供的运行时配置；actor 不负责持久化。 */
  initialConfig?: Partial<WocConfig>;
}

export function createWocActor(options: CreateWocActorOptions & { network: () => BsvNetwork }): WocActorHandle {
  // setup 可能早于钱包就绪（冷启动无钱包时没有网络）：缺省值不在创建时解析，
  // 首次真正需要完整配置时才按显式网络查询；updateConfig 写入有效值后不再需要缺省。
  const pendingInitial: Partial<WocConfig> = { ...options.initialConfig };
  let config: WocConfig | undefined;
  function cfg(): WocConfig {
    if (!config) config = normalizeWocConfig(pendingInitial, options.network());
    return config;
  }
  const configListeners = new Set<(c: WocConfig) => void>();
  const queueListeners = new Set<(s: WocQueueSnapshot) => void>();
  let messageBus: MessageBus | null = null;
  const unsubscribers: Array<() => void> = [];

  // 内部 priority queue / pump / 限流 / 429 状态。
  const queue: ActorEntry[] = [];
  let inFlight = 0;
  let sequence = 0;
  let disposed = false;
  let backoffUntil = 0;
  let lastError: string | undefined;
  let pumpScheduled = false;
  let pumping = false;
  const localTimestamps: number[] = [];

  function isCoordinated(): boolean {
    return getLocker() != null;
  }

  function emitConfig() {
    for (const l of configListeners) l({ ...cfg() });
  }

  function snapshot(): WocQueueSnapshot {
    return {
      queued: queue.length,
      inFlight,
      backoffUntil: backoffUntil > Date.now() ? backoffUntil : undefined,
      lastError,
      coordinated: isCoordinated()
    };
  }

  function emitSnapshot() {
    const s = snapshot();
    for (const l of queueListeners) l(s);
  }

  function prune(timestamps: number[], now: number): number[] {
    const cutoff = now - 1000;
    return timestamps.filter((t) => t > cutoff);
  }
  const env = (import.meta as ImportMeta & { env?: { MODE?: string; VITE_KEYMASTER_DEV_WOC_RATE?: string; VITE_KEYMASTER_DEV_TEST_WOC_PROXY_PATH?: string } }).env;
  const development = env?.MODE === "development" || env?.MODE === "dev";
  const devPublicRate = development ? Number(env.VITE_KEYMASTER_DEV_WOC_RATE) : NaN;
  const testProxyPath = development ? env.VITE_KEYMASTER_DEV_TEST_WOC_PROXY_PATH : undefined;

  function nextSendAt(): number {
    const now = Date.now();
    const merged = prune(localTimestamps, now);
    const devRate = cfg().baseUrl === WOC_BASE_URL && devPublicRate > 0 ? devPublicRate : Infinity;
    const rate = Math.max(Math.min(cfg().requestsPerSecond, devRate), 0.0001);
    const last = localTimestamps.at(-1);
    const spacing = last === undefined ? now : last + 1000 / rate;
    const maxInWindow = Math.max(1, Math.floor(rate));
    const window = merged.length >= maxInWindow ? merged[0]! + 1000 : now;
    return Math.max(now, spacing, window);
  }
  function recordSendTime(t: number) {
    localTimestamps.splice(0, localTimestamps.length, ...prune(localTimestamps, t), t);
  }
  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      void pump();
    });
  }
  function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function sleepUntil(deadline: number): Promise<void> {
    // setTimeout 接受小数毫秒时可能提前一个整数毫秒唤醒；限流窗口
    // 是生产约束，不能把提前唤醒当成已经到达 slot。循环检查 Date.now，
    // 并向上取整等待时间，保证记录的发送时间不会早于 deadline。
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.max(1, Math.ceil(remaining)));
    }
  }

  async function pump() {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (!disposed) {
        while (queue.length > 0 && queue[0]!.signal.aborted) {
          const [head] = queue.splice(0, 1);
          head!.reject(head!.signal.reason ?? new Error("aborted"));
          emitSnapshot();
        }
        if (queue.length === 0) break;
        const now = Date.now();
        if (backoffUntil > now) {
          await sleep(Math.min(backoffUntil - now, 1000));
          continue;
        }
        const entry = pickHighestPriority();
        if (!entry) break;
        if (entry.signal.aborted) {
          entry.reject(entry.signal.reason ?? new Error("aborted"));
          emitSnapshot();
          continue;
        }
        await acquireSlot();
        // 关键修复（硬切换 001）：等待 slot 期间可能其它请求收到 429
        // 触发了全局 backoff；acquireSlot 返回后必须重新检查 backoffUntil。
        if (backoffUntil > Date.now()) {
          // 修复（硬切换 008 收尾）：重 push 回队尾，保留 sequence；
          // pickHighestPriority 仍按 priority + sequence 决定顺序，不会破坏
          // 优先级与 FIFO。
          queue.push(entry);
          emitSnapshot();
          await sleep(Math.min(backoffUntil - Date.now(), 1000));
          continue;
        }
        if (entry.signal.aborted || disposed) {
          entry.reject(entry.signal.reason ?? new Error("aborted"));
          continue;
        }
        inFlight += 1;
        emitSnapshot();
        const startedAt = performance.now();
        traceDev("keymaster.woc", "request.start", () => ({label: entry.label, sequence: entry.sequence, priority: entry.priority, inFlight, queued: queue.length, backoffUntil}));
        entry
          .run(entry.signal)
          .then(
            (v) => { traceDev("keymaster.woc", "request.finish", () => ({label: entry.label, sequence: entry.sequence, elapsedMs: performance.now() - startedAt})); entry.resolve(v); },
            (err) => { traceDev("keymaster.woc", "request.error", () => ({label: entry.label, sequence: entry.sequence, elapsedMs: performance.now() - startedAt, aborted: entry.signal.aborted, abortReason: entry.signal.reason, error: err})); entry.reject(err); }
          )
          .finally(() => {
            inFlight -= 1;
            emitSnapshot();
          });
      }
    } finally {
      pumping = false;
    }
  }

  async function acquireSlot(): Promise<number> {
    const locker = getLocker();
    if (locker) {
      const result = await locker.request(WEB_LOCK_NAME, async () => {
        const slot = nextSendAt();
        const wait = slot - Date.now();
        if (wait > 0) await sleepUntil(slot);
        const sendTime = Date.now();
        recordSendTime(sendTime);
        return sendTime;
      });
      return result ?? Date.now();
    }
    const slot = nextSendAt();
    const wait = slot - Date.now();
    if (wait > 0) await sleepUntil(slot);
    const sendTime = Date.now();
    recordSendTime(sendTime);
    return sendTime;
  }

  function pickHighestPriority(): ActorEntry | undefined {
    let best: ActorEntry | undefined;
    for (const e of queue) {
      if (e.signal.aborted) continue;
      if (!best || e.priority > best.priority || (e.priority === best.priority && e.sequence < best.sequence)) {
        best = e;
      }
    }
    if (best) {
      const idx = queue.indexOf(best);
      if (idx >= 0) queue.splice(idx, 1);
    }
    return best;
  }

  function priorityOf(p: WocRequestPriority): number {
    return WOC_PRIORITY[p];
  }

  function networkPath(network: BsvNetwork): string {
    return network === "main" ? "/main" : "/test";
  }
  function fullUrl(network: BsvNetwork, path: string): string {
    if (network === "test" && testProxyPath && /^\/[a-z0-9/_-]+$/u.test(testProxyPath) && !testProxyPath.startsWith("//")) {
      return `${testProxyPath.replace(/\/+$/u, "")}/test${path}`;
    }
    return `${cfg().baseUrl}${networkPath(network)}${path}`;
  }

  let transportFailures = 0;
  async function fetchResponse(network: BsvNetwork, path: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
    try {
      const response = await fetch(fullUrl(network, path), { ...init, signal });
      transportFailures = 0;
      return response;
    } catch (error) {
      if (!signal.aborted && error instanceof TypeError) {
        const delayMs = 2000 * 2 ** Math.min(transportFailures++, 2) + Math.floor(Math.random() * 750);
        applyBackoff(delayMs, "WoC transport failure");
        traceDev("keymaster.woc", "http.transport.failed", () => ({ network, path, method: init.method, delayMs, error }));
      }
      throw error;
    }
  }

  async function fetchJson<T>(network: BsvNetwork, path: string, init: RequestInit, signal: AbortSignal, timeoutMs?: number, capturePageToken = false): Promise<T> {
    traceDev("keymaster.woc", "http.start", () => ({network, url: fullUrl(network, path), method: init.method ?? "GET", timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, format: "json"}));
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(new Error("timeout")), timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const res = await fetchResponse(network, path, init, ctl.signal);
      if (res.status === 429) {
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
        applyBackoff(retryAfter, "429 Too Many Requests");
        throw Object.assign(new Error(`WOC 429`), { status: 429, body: await res.text() });
      }
      if (!res.ok) {
        const body = await res.text();
        // Keep the raw body on the error for status decisions, but never put a
        // provider response body into a message that may be logged.
        throw Object.assign(new Error(`WOC ${res.status} ${res.statusText} ${path} (${new TextEncoder().encode(body).byteLength} response bytes)`), { status: res.status, body });
      }
      const body = await res.text();
      try {
        const value = JSON.parse(body);
        const nextPageToken = capturePageToken ? res.headers.get("next-page") : null;
        if (nextPageToken && value && typeof value === "object" && !Array.isArray(value)) {
          if (value.nextPageToken && value.nextPageToken !== nextPageToken) throw new Error("Conflicting WoC page tokens");
          value.nextPageToken = nextPageToken;
        }
        return value as T;
      } catch {
        // The raw body stays on the error for business evidence; the logged
        // message only identifies the endpoint and payload size.
        throw Object.assign(new Error(`WOC returned invalid JSON for ${path} (${new TextEncoder().encode(body).byteLength} response bytes)`), { status: res.status, body });
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async function fetchText(network: BsvNetwork, path: string, init: RequestInit, signal: AbortSignal, timeoutMs?: number): Promise<string> {
    traceDev("keymaster.woc", "http.start", () => ({network, url: fullUrl(network, path), method: init.method ?? "GET", timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS, format: "text"}));
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(new Error("timeout")), timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const res = await fetchResponse(network, path, init, ctl.signal);
      if (res.status === 429) {
        const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
        applyBackoff(retryAfter, "429 Too Many Requests");
        throw Object.assign(new Error("WOC 429"), { status: 429 });
      }
      if (!res.ok) {
        throw new Error(`WOC ${res.status} ${res.statusText} ${path}`);
      }
      return await res.text();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  function parseRetryAfter(value: string | null): number | undefined {
    if (!value) return undefined;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n * 1000;
    const t = Date.parse(value);
    if (Number.isFinite(t)) return Math.max(0, t - Date.now());
    return undefined;
  }

  let backoffStep = 0;
  function applyBackoff(retryAfterMs: number | undefined, reason: string) {
    lastError = reason;
    let duration: number;
    if (typeof retryAfterMs === "number") {
      duration = retryAfterMs;
    } else {
      const base = 1000;
      const cap = 60_000;
      duration = Math.min(cap, base * Math.pow(2, backoffStep)) + Math.floor(Math.random() * 250);
      backoffStep += 1;
    }
    // 关键不变量：多个 WOC 请求可以并发飞行；先返回的 429 可能要求
    // 等待 30 秒，后返回的 429 可能只要求等待 1 秒。全局 backoff 必须
    // 取最长要求，不能被短窗口覆盖。
    const candidateUntil = Date.now() + duration;
    backoffUntil = Math.max(backoffUntil, candidateUntil);
    emitSnapshot();
  }
  function resetBackoff() {
    // 关键不变量：backoffUntil 由 Retry-After 显式设定（服务端指令），
    // 不能被成功响应提前覆盖；snapshot() 在到期后自然显示为 undefined。
    // 只重置 backoffStep，让下一次 429 从 base * 2^0 开始。
    backoffStep = 0;
  }

  function isWocNotFoundError(err: unknown): boolean {
    if (!(err instanceof Error)) return false;
    return /^WOC 404\b/.test(err.message);
  }

  function isConfirmedTransactionDetail(value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const detail = value as { confirmations?: unknown; blockheight?: unknown };
    return (typeof detail.confirmations === "number" && detail.confirmations > 0)
      || (typeof detail.blockheight === "number" && detail.blockheight > 0);
  }

  /**
   * 内部入队：把 endpoint 调用挂到 actor 的 priority queue。
   * 关键设计：opts.signal 来自 messageBus 内部 ctl（覆盖 caller signal
   * + timeout），handler 内直接把它接到 fetch 链路。actor 自身不再造
   * AbortController，避免与 messageBus 双层 timeout 互相覆盖。
   */
  function enqueue<T>(opts: {
    priority: number;
    signal: AbortSignal;
    label: string;
    fn: (signal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    if (disposed) return Promise.reject(new Error("WOC service is disposed"));
    if (opts.signal.aborted) {
      return Promise.reject(opts.signal.reason ?? new Error("aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      const entry: ActorEntry = {
        priority: opts.priority,
        sequence: sequence++,
        signal: opts.signal,
        label: opts.label,
        run: () => opts.fn(opts.signal),
        settled: false,
        resolve: (v) => {
          resolve(v as T);
        },
        reject
      };
      // 唯一终态：abort listener 与 pump 的 fetch 完成都走这里；
      // settled 守卫保证 resolve/reject 副作用只发生一次。
      function settleEntry(state: "resolved" | "rejected" | "aborted", value: unknown) {
        if (entry.settled) return;
        entry.settled = true;
        opts.signal.removeEventListener("abort", onAbort);
        if (state === "resolved") {
          resolve(value as T);
        } else {
          reject(value);
        }
      }
      const onAbort = () => {
        const idx = queue.indexOf(entry);
        if (idx >= 0) {
          queue.splice(idx, 1);
          emitSnapshot();
        }
        settleEntry("aborted", opts.signal.reason ?? new Error("aborted"));
      };
      // opts.signal 已被 messageBus 维护；actor 端只监听取消，不再造 ctl。
      if (opts.signal.aborted) {
        settleEntry("aborted", opts.signal.reason ?? new Error("aborted"));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
      // 暴露给 pump 的 entry.resolve / entry.reject 都走 settled 守卫。
      entry.resolve = (v) => settleEntry("resolved", v);
      entry.reject = (e) => {
        // 关键：abort 优先。signal 已 abort 时不让 fetch reject 污染 lastError，
        // 也不应让 Promise reject 走 rejected 路径。
        if (entry.signal.aborted) {
          settleEntry("aborted", entry.signal.reason);
        } else {
          lastError = e instanceof Error ? e.message : String(e);
          settleEntry("rejected", e);
        }
      };
      queue.push(entry);
      emitSnapshot();
      schedulePump();
    });
  }

  // ---- endpoint 实现 ----
  function getAddressConfirmedBalance(network: BsvNetwork, address: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocBalanceResponse> {
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.BALANCE_CONFIRMED,
      fn: (signal) =>
        fetchJson<WocBalanceResponse>(
          network,
          `/address/${encodeURIComponent(address)}/confirmed/balance`,
          { method: "GET" },
          signal,
          opts.timeoutMs
        )
    });
  }
  function getAddressUnconfirmedBalance(network: BsvNetwork, address: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocBalanceResponse> {
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.BALANCE_UNCONFIRMED,
      fn: (signal) =>
        fetchJson<WocBalanceResponse>(
          network,
          `/address/${encodeURIComponent(address)}/unconfirmed/balance`,
          { method: "GET" },
          signal,
          opts.timeoutMs
        )
    });
  }
  /**
   * 单请求返回地址全部未花费输出（confirmed + unconfirmed）。
   *
   * 实测 WoC `/unspent/all` 每项字段：tx_hash / tx_pos / value / height /
   * status / isSpentInMempoolTx。这里只做类型归一化，不猜测 status：
   * 非 confirmed/unconfirmed 的值直接判为 provider 不一致，让上层整次
   * 快照刷新失败并保留旧快照。
   */
  function getAddressUnspentAll(network: BsvNetwork, address: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocUtxoResponse[]> {
    const path = `/address/${encodeURIComponent(address)}/unspent/all`;
    return readWithRetry(network, path, WOC_MSG.UTXOS_ALL, opts, async (signal) => {
      // 404 不是“余额为 0”：`unspent/all` 的空结果必须由 HTTP 200 +
      // result:[] + error:"" 表示（实测有效地址返回 200/[]，非法地址返回
      // 400）。所有非 2xx 或顶层 error 一律失败，让上层保留旧快照。
      const raw = await fetchJson<{ result?: unknown; error?: unknown }>(
        network,
        path,
        { method: "GET" },
        signal,
        opts.timeoutMs
      );
      // WoC 正常响应的 error 为 ""；非空 error 不能被当成空余额。
      if (raw.error !== undefined && raw.error !== null && raw.error !== "") {
        throw new Error(`WOC unspent/all returned an error: ${String(raw.error)}`);
      }
      if (!Array.isArray(raw.result)) throw new Error("WOC unspent/all returned an invalid result");
      const parsed = (raw.result as Array<{ tx_hash: string; tx_pos: number; value: number; height?: number; status?: string; script?: string; isSpentInMempoolTx?: boolean }>).map((u) => {
        // This is the external response ingress. Internal snapshot/manager
        // consumers receive parsed facts and must not revalidate their schema.
        if (typeof u.tx_hash !== "string") throw new Error("WOC unspent/all returned an invalid txid");
        const txid = normalizeTxidHex(u.tx_hash);
        if (!/^[0-9a-f]{64}$/.test(txid)) throw new Error("WOC unspent/all returned an invalid txid");
        if (!Number.isSafeInteger(u.tx_pos) || u.tx_pos < 0 || u.tx_pos > 0xffffffff) throw new Error("WOC unspent/all returned an invalid tx_pos");
        if (!Number.isSafeInteger(u.value) || u.value < 0) throw new Error("WOC unspent/all returned an invalid value");
        if (u.status !== "confirmed" && u.status !== "unconfirmed") throw new Error("WOC unspent/all returned an unknown status");
        // isSpentInMempoolTx 是必填布尔：缺失/非法一律整次失败，不能按 false 放行。
        if (typeof u.isSpentInMempoolTx !== "boolean") throw new Error("WOC unspent/all returned an invalid isSpentInMempoolTx");
        if (u.script !== undefined && typeof u.script !== "string") throw new Error("WOC unspent/all returned an invalid script");
        // 已确认输出必须有正的高度；未确认输出高度归零。
        const height = u.status === "confirmed"
          ? (Number.isSafeInteger(u.height) && (u.height as number) > 0 ? (u.height as number) : (() => { throw new Error("WOC unspent/all returned an invalid confirmed height"); })())
          : 0;
        return {
          txid,
          vout: u.tx_pos,
          value: u.value,
          height,
          status: u.status,
          script: u.script,
          isSpentInMempoolTx: u.isSpentInMempoolTx,
          canonicalTxid: txid,
          network
        } satisfies WocUtxoResponse;
      });
      const unspent = parsed.filter(row => !row.isSpentInMempoolTx);
      traceDev("keymaster.woc", "utxos.parsed", () => ({
        network, address, rows: parsed.length, excludedSpentInMempool: parsed.length - unspent.length,
        confirmed: unspent.filter(row => row.status === "confirmed").length,
        unconfirmed: unspent.filter(row => row.status === "unconfirmed").length,
        unspentSats: unspent.reduce((sum, row) => sum + BigInt(row.value), 0n).toString(),
      }));
      return unspent;
    });
  }
  function listAddressConfirmedHistory(network: BsvNetwork, address: string, page: { limit?: number; page?: number; nextPageToken?: string } | undefined, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocHistoryPage> {
    const qs = new URLSearchParams();
    if (page?.limit) qs.set("limit", String(page.limit));
    if (page?.nextPageToken) qs.set("token", page.nextPageToken);
    const q = qs.toString();
    const path = `/address/${encodeURIComponent(address)}/confirmed/history${q ? "?" + q : ""}`;
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.HISTORY_CONFIRMED,
      fn: async (signal) => {
        let raw: { result: Array<{ tx_hash: string; height: number; fee?: number }>; nextPageToken?: string };
        try {
          raw = await fetchJson<{
            result: Array<{ tx_hash: string; height: number; fee?: number }>;
            nextPageToken?: string;
          }>(network, path, { method: "GET" }, signal, opts.timeoutMs);
        } catch (err) {
          if (isWocNotFoundError(err)) return { items: [], nextPageToken: undefined };
          throw err;
        }
        return {
          items: raw.result.map((r) => ({ txid: r.tx_hash, height: r.height, fee: r.fee, observation: "confirmed" as const, canonicalTxid: r.tx_hash, network })),
          nextPageToken: raw.nextPageToken
        };
      }
    });
  }
  function listAddressUnconfirmedHistory(network: BsvNetwork, address: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocUnconfirmedHistory> {
    const path = `/address/${encodeURIComponent(address)}/unconfirmed/history`;
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.HISTORY_UNCONFIRMED,
      fn: async (signal) => {
        let raw: { result: Array<{ tx_hash: string; fee?: number }> };
        try {
          raw = await fetchJson<{
            result: Array<{ tx_hash: string; fee?: number }>;
          }>(network, path, { method: "GET" }, signal, opts.timeoutMs);
        } catch (err) {
          if (isWocNotFoundError(err)) return { items: [] };
          throw err;
        }
        return { items: raw.result.map((r) => ({ txid: r.tx_hash, fee: r.fee, observation: "unconfirmed" as const, canonicalTxid: r.tx_hash, network })) };
      }
    });
  }

  const transactionObservations = new Map<string, Promise<WocTransactionObservation>>();

  function getTransactionObservation(
    network: BsvNetwork,
    canonicalTxid: string,
    opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number },
  ): Promise<WocTransactionObservation> {
    if (opts.signal.aborted) return Promise.reject(opts.signal.reason);
    const txid = normalizeTxidHex(canonicalTxid);
    const key = `${cfg().baseUrl}:${network}:${txid}`;
    let observation = transactionObservations.get(key);
    if (!observation) {
      const signal = new AbortController().signal;
      observation = queryTransactionObservation(network, txid, { ...opts, signal }).finally(() => {
        transactionObservations.delete(key);
      });
      transactionObservations.set(key, observation);
    }
    const result = observation;
    return new Promise((resolve, reject) => {
      const abort = () => reject(opts.signal.reason);
      opts.signal.addEventListener("abort", abort, { once: true });
      void result.then(resolve, reject).finally(() => opts.signal.removeEventListener("abort", abort));
    });
  }

  async function readWithRetry<T>(
    network: BsvNetwork, path: string, label: string,
    opts: { signal: AbortSignal; priority?: WocRequestPriority },
    fn: (signal: AbortSignal) => Promise<T>,
    transportFallback?: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let read = fn;
    for (let attempt = 1; ; attempt++) {
      try {
        return await enqueue({ priority: priorityOf(opts.priority ?? "background"), signal: opts.signal, label, fn: read });
      } catch (error) {
        const transient = error instanceof TypeError || (error as { status?: number })?.status === 429;
        if (attempt === 3 || opts.signal.aborted || !transient) throw error;
        read = error instanceof TypeError && read === fn && transportFallback ? transportFallback : fn;
        traceDev("keymaster.woc", "read.retry", () => ({ network, path, label, attempt, error }));
      }
    }
  }

  async function queryTransactionObservation(
    network: BsvNetwork,
    txid: string,
    opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number },
  ): Promise<WocTransactionObservation> {
    const path = `/tx/hash/${encodeURIComponent(txid)}`;
    // 详情接口的跨域错误在浏览器里表现为 TypeError。在原重试额度内换用
    // 原文索引，只认与目标 txid 一致的字节，不能据此推断区块确认数。
    let observation: WocTransactionObservation["observation"];
    try {
      observation = await readWithRetry<WocTransactionObservation["observation"]>(
        network, path, WOC_MSG.TX_OBSERVATION, opts,
        async signal => {
          const detail = await fetchJson<{ txid?: string; vin?: unknown; vout?: unknown } | null>(
            network, path, { method: "GET" }, signal, opts.timeoutMs);
          if (detail?.txid !== txid) return undefined;
          if (isConfirmedTransactionDetail(detail)) return "confirmed";
          return Array.isArray(detail.vin) && Array.isArray(detail.vout) ? "unconfirmed" : undefined;
        },
        async signal => {
          const rawPath = `/tx/${encodeURIComponent(txid)}/hex`;
          const hex = parseRawTransaction(await fetchText(network, rawPath, { method: "GET" }, signal, opts.timeoutMs));
          if (!/^(?:[0-9a-f]{2})+$/iu.test(hex) || await calcCanonicalTxidFromRawTxHex(hex) !== txid) {
            throw new Error("WOC observation raw transaction txid mismatch");
          }
          traceDev("keymaster.woc", "observation.raw", () => ({ network, txid }));
          return "unconfirmed";
        },
      );
    } catch (error) {
      if (!isWocNotFoundError(error)) throw error;
    }
    if (observation) return { canonicalTxid: txid, observation };
    const propagationPath = path + "/propagation";
    let propagation: unknown;
    try {
      propagation = await readWithRetry(network, propagationPath, WOC_MSG.TX_OBSERVATION, opts,
        signal => fetchJson(network, propagationPath, { method: "GET" }, signal, opts.timeoutMs));
    } catch (error) {
      if (!isWocNotFoundError(error)) throw error;
    }
    const peers = propagation as { queried_peers?: unknown; found_on_peers?: unknown } | undefined;
    traceDev("keymaster.woc", "observation.propagation", () => ({ network, txid,
      queriedPeers: typeof peers?.queried_peers === "number" ? peers.queried_peers : undefined,
      foundOnPeers: typeof peers?.found_on_peers === "number" ? peers.found_on_peers : undefined }));
    return { canonicalTxid: txid, observation: propagation === undefined ? undefined : observedPropagation(propagation) };
  }

  async function getRawTransaction(network: BsvNetwork, txid: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<string> {
    const normalized = normalizeTxidHex(txid);
    const path = `/tx/${encodeURIComponent(normalized)}/hex`;
    let body: string;
    try {
      body = (await readWithRetry(network, path, WOC_MSG.TX_RAW, opts,
        signal => fetchText(network, path, { method: "GET" }, signal, opts.timeoutMs))).trim();
    } catch (error) {
      if (!isWocNotFoundError(error) && !(error instanceof TypeError && !opts.signal.aborted)) throw error;
      // The single-transaction hex index can lag the bulk index. This POST only reads.
      const rows = await readWithRetry(network, "/txs/hex", WOC_MSG.TX_RAW, opts, signal =>
        fetchJson<unknown>(network, "/txs/hex", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ txids: [normalized] }),
        }, signal, opts.timeoutMs));
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.txid !== normalized || typeof rows[0]?.hex !== "string") throw error;
      const hex = rows[0].hex as string;
      if (await calcCanonicalTxidFromRawTxHex(hex) !== normalized) throw new Error("WOC bulk raw transaction txid mismatch");
      return hex;
    }
    return parseRawTransaction(body);
  }

  function parseRawTransaction(text: string): string {
    const body = text.trim();
    let raw: unknown = body;
    if (body.startsWith("{") || body.startsWith("[") || body.startsWith('"')) {
      raw = JSON.parse(body) as unknown;
    }
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (!raw || typeof raw !== "object") throw new Error("WOC raw transaction response is invalid");
    const candidate = raw as Record<string, unknown>;
    for (const key of ["hex", "tx_hex", "rawtx", "rawTxHex", "transaction"] as const) {
      if (typeof candidate[key] === "string") return candidate[key] as string;
    }
    throw new Error("WOC raw transaction response has no hex");
  }

  function getFeeRecommendation(network: BsvNetwork, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }) {
    return enqueue({ priority: priorityOf(opts.priority ?? "background"), signal: opts.signal, label: WOC_MSG.FEE_RECOMMENDATION,
      fn: async signal => parseWocFeeRecommendation(await fetchJson<unknown>(network, "/feerecommendation", { method: "GET" }, signal, opts.timeoutMs)) });
  }

  async function getChainTip(network: BsvNetwork, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }) {
    const raw = await readWithRetry(network, "/chain/info", WOC_MSG.CHAIN_HEIGHT, opts,
      signal => fetchJson<unknown>(network, "/chain/info", { method: "GET" }, signal, opts.timeoutMs));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("WOC chain info response is invalid");
    const info = raw as Record<string, unknown>;
    const height = info.blocks ?? info.height;
    if (typeof height !== "number" || !Number.isSafeInteger(height) || height < 0) throw new Error("WOC chain info response has no valid height");
    const hash = info.bestblockhash;
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/iu.test(hash)) throw new Error("WOC chain info response has no valid best block hash");
    return { height, blockHash: hash.toLowerCase() };
  }

  function getSpentOutput(network: BsvNetwork, txid: string, vout: number, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocSpentOutput | null> {
    const normalized = normalizeTxidHex(txid);
    if (!/^[0-9a-f]{64}$/.test(normalized) || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) return Promise.reject(new TypeError("WOC spent output outpoint is invalid"));
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"), signal: opts.signal, label: WOC_MSG.TX_SPENT_OUTPUT,
      fn: async (signal) => {
        let raw: unknown;
        try {
          raw = await fetchJson<unknown>(network, `/tx/${encodeURIComponent(normalized)}/${vout}/spent`, { method: "GET" }, signal, opts.timeoutMs);
        } catch (error) {
          if (isWocNotFoundError(error)) return null;
          throw error;
        }
        try { return parseSpentOutput(raw); }
        catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: 200, body: JSON.stringify(raw) }); }
      }
    });
  }

  function getSpentOutputs(network: BsvNetwork, outpoints: WocOutpoint[], opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocSpentResult[]> {
    validateSpentOutpoints(outpoints);
    const frozen = outpoints.map(p => ({ ...p }));
    return enqueue({ priority: priorityOf(opts.priority ?? "background"), signal: opts.signal, label: WOC_MSG.TX_SPENT_OUTPUTS,
      fn: async signal => parseSpentBatch(frozen, await fetchJson<unknown>(network, "/utxos/spent", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ utxos: frozen }),
      }, signal, opts.timeoutMs)),
    });
  }

  function broadcast(network: BsvNetwork, rawTxHex: string, opts: { signal: AbortSignal; timeoutMs?: number; diagnostic?: LogContext }): Promise<WocBroadcastResult> {
    return enqueue({
      priority: WOC_PRIORITY.broadcast,
      signal: opts.signal,
      label: WOC_MSG.TX_BROADCAST,
      fn: async (signal) => {
        // 关键修复（硬切换 003 收尾）：必须先发 /tx/raw，再做本地 canonical
        // 计算。旧实现先 await calcCanonicalTxidFromRawTxHex 会让 broadcast
        // 任务在 fetchJson 之前先让出执行权；pump 继续 while 循环时趁机拉起
        // background 任务的 fetch，破坏 broadcast 优先级（order[1] 变成
        // background 而不是 /tx/raw）。
        const ctl = new AbortController();
        const onAbort = () => ctl.abort(signal.reason);
        if (signal.aborted) ctl.abort(signal.reason);
        else signal.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => ctl.abort(new Error("timeout")), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        try {
          traceDev("keymaster.woc", "broadcast.dispatch", () => ({network, url: fullUrl(network, "/tx/raw"), transactionBytes: rawTxHex.length / 2, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}), opts.diagnostic ?? {});
          // Read text even for 4xx/5xx: the exact body is part of the funds decision.
          const res = await fetchResponse(network, "/tx/raw", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ txhex: rawTxHex }),
          }, ctl.signal);
          const evidence = { status: res.status, statusText: res.statusText, body: await res.text() };
          if (res.status === 429) applyBackoff(parseRetryAfter(res.headers.get("retry-after")), "429 Too Many Requests");
          const canonicalTxid = await calcCanonicalTxidFromRawTxHex(rawTxHex);
          traceDev("keymaster.woc", "broadcast.receipt", () => ({network, canonicalTxid, status: evidence.status, statusText: evidence.statusText}), opts.diagnostic ?? {});
          const result = normalizeWocBroadcastReceipt(canonicalTxid, evidence);
          resetBackoff();
          return result;
        } catch (error) {
          traceDev("keymaster.woc", "broadcast.failed", () => ({ network, aborted: ctl.signal.aborted, error }), { ...(opts.diagnostic ?? {}), level: "error" });
          throw error;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
        }
      }
    });
  }

  function stasListTokens(network: BsvNetwork, address: string, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<WocStasTokenEntry[]> {
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.STAS_LIST_TOKENS,
      fn: async (signal) => {
        let raw: { result?: Array<{ symbol: string; issuer?: string; balance: number }> };
        try {
          raw = await fetchJson<{
            result?: Array<{ symbol: string; issuer?: string; balance: number }>;
          }>(
            network,
            `/token/stas/${encodeURIComponent(address)}/balance`,
            { method: "GET" },
            signal,
            opts.timeoutMs
          );
        } catch (err) {
          if (isWocNotFoundError(err)) return [];
          throw err;
        }
        return (raw.result ?? []).map((t) => ({
          symbol: t.symbol,
          issuer: t.issuer,
          balance: Number.isFinite(t.balance) ? t.balance : 0
        }));
      }
    });
  }

  function txOutputScript(network: BsvNetwork, txid: string, vout: number, opts: { signal: AbortSignal; priority?: WocRequestPriority; timeoutMs?: number }): Promise<Uint8Array> {
    return enqueue({
      priority: priorityOf(opts.priority ?? "background"),
      signal: opts.signal,
      label: WOC_MSG.TX_OUTPUT_SCRIPT,
      fn: async (signal) => {
        const text = await fetchText(
          network,
          `/tx/${encodeURIComponent(txid)}/out/${encodeURIComponent(String(vout))}/hex`,
          { method: "GET" },
          signal,
          opts.timeoutMs
        );
        const hex = text.trim();
        if (hex.length === 0) {
          throw new Error("WOC output script is empty");
        }
        if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
          throw new Error("WOC output script is not valid hex");
        }
        const bytes = hexToBytes(hex);
        if (bytes.length === 0) {
          throw new Error("WOC output script is empty");
        }
        return bytes;
      }
    });
  }

  /**
   * 业务插件层：把 wocService 投递给 messageBus 的消息翻译为 actor 内部
   * endpoint 调用。这里保持 WocService 公开 API 行为完全等价。
   */
  async function dispatch(type: string, message: Message): Promise<unknown> {
    if (disposed) throw new Error("WOC actor is disposed");
    const signal = message.signal;
    if (!signal) {
      throw new Error(`MessageBus delivered a woc.* message without signal: type=${type}`);
    }
    const payload = message.payload as WocCommonPayload;
    const opts = {
      signal,
      priority: payload.priority ?? "background",
      timeoutMs: payload.timeoutMs
    };
    switch (type) {
      case WOC_MSG.BALANCE_CONFIRMED: {
        const p = payload as WocBalancePayload;
        return getAddressConfirmedBalance(p.network, p.address, opts);
      }
      case WOC_MSG.BALANCE_UNCONFIRMED: {
        const p = payload as WocBalancePayload;
        return getAddressUnconfirmedBalance(p.network, p.address, opts);
      }
      case WOC_MSG.UTXOS_ALL: {
        const p = payload as WocUtxosPayload;
        return getAddressUnspentAll(p.network, p.address, opts);
      }
      case WOC_MSG.HISTORY_CONFIRMED: {
        const p = payload as WocHistoryPayload;
        return listAddressConfirmedHistory(p.network, p.address, p.page, opts);
      }
      case WOC_MSG.HISTORY_UNCONFIRMED: {
        const p = payload as WocHistoryPayload;
        return listAddressUnconfirmedHistory(p.network, p.address, opts);
      }
      case WOC_MSG.TX_OBSERVATION: {
        const p = payload as WocTransactionObservationPayload;
        return getTransactionObservation(p.network, p.canonicalTxid, opts);
      }
      case WOC_MSG.FEE_RECOMMENDATION: return getFeeRecommendation((payload as WocChainHeightPayload).network, opts);
      case WOC_MSG.CHAIN_HEIGHT: {
        const p = payload as WocChainHeightPayload;
        return getChainTip(p.network, opts);
      }
      case WOC_MSG.TX_SPENT_OUTPUTS: {
        const p = payload as WocSpentOutputsPayload;
        return getSpentOutputs(p.network, p.outpoints, opts);
      }
      case WOC_MSG.TX_SPENT_OUTPUT: {
        const p = payload as WocSpentOutputPayload;
        return getSpentOutput(p.network, p.txid, p.vout, opts);
      }
      case WOC_MSG.CHAIN_READ: {
        const p = payload as WocCommonPayload & { network: BsvNetwork; path: string };
        return readWithRetry(p.network, p.path, type, opts,
          requestSignal => fetchJson(p.network, p.path, { method: "GET" }, requestSignal, opts.timeoutMs, true));
      }
      case WOC_MSG.CHAIN_TRANSACTION_BATCH: {
        const p = payload as WocCommonPayload & { network: BsvNetwork; txids: string[]; mode: "raw" | "status" };
        const path = p.mode === "raw" ? "/txs/hex" : "/txs/status";
        return readWithRetry(p.network, path, type, opts, requestSignal => fetchJson(p.network, path, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txids: p.txids }),
        }, requestSignal, opts.timeoutMs));
      }
      case WOC_MSG.TX_RAW: {
        const p = payload as WocRawTransactionPayload;
        return getRawTransaction(p.network, p.txid, opts);
      }
      case WOC_MSG.TX_BROADCAST: {
        const p = payload as WocBroadcastPayload;
        return broadcast(p.network, p.rawTxHex, { signal, timeoutMs: opts.timeoutMs, diagnostic: p.diagnostic });
      }
      case WOC_MSG.STAS_LIST_TOKENS: {
        const p = payload as WocStasListTokensPayload;
        return stasListTokens(p.network, p.address, opts);
      }
      case WOC_MSG.TX_OUTPUT_SCRIPT: {
        const p = payload as WocTxOutputScriptPayload;
        return txOutputScript(p.network, p.txid, p.vout, opts);
      }
      default:
        throw new Error(`Unknown WOC message type: ${type}`);
    }
  }

  function attach(bus: MessageBus): void {
    if (messageBus) {
      // 幂等：若已 attach 同一 bus 直接返回；不同 bus 先 detach。
      if (messageBus === bus) return;
      detach();
    }
    messageBus = bus;
    for (const type of [
      WOC_MSG.BALANCE_CONFIRMED,
      WOC_MSG.BALANCE_UNCONFIRMED,
      WOC_MSG.UTXOS_ALL,
      WOC_MSG.HISTORY_CONFIRMED,
      WOC_MSG.HISTORY_UNCONFIRMED,
      WOC_MSG.TX_OBSERVATION,
      WOC_MSG.CHAIN_HEIGHT,
      WOC_MSG.FEE_RECOMMENDATION,
      WOC_MSG.TX_SPENT_OUTPUT,
      WOC_MSG.TX_SPENT_OUTPUTS,
      WOC_MSG.CHAIN_READ,
      WOC_MSG.CHAIN_TRANSACTION_BATCH,
      WOC_MSG.TX_RAW,
      WOC_MSG.TX_BROADCAST,
      WOC_MSG.STAS_LIST_TOKENS,
      WOC_MSG.TX_OUTPUT_SCRIPT
    ]) {
      const off = bus.handle(type, (message) => dispatch(type, message), {
        target: WOC_ACTOR_TARGET,
        concurrency: WOC_ACTOR_ACCEPT_CONCURRENCY
      });
      unsubscribers.push(off);
    }
  }

  function detach(): void {
    for (const off of unsubscribers.splice(0, unsubscribers.length)) {
      try { off(); } catch { /* 静默 */ }
    }
    messageBus = null;
  }

  return {
    attach,
    detach,
    getConfig: () => ({ ...cfg() }),
    updateConfig(input) {
      // 已有生效配置直接合并；尚无则先用本次输入补全，缺失字段才按显式网络查缺省。
      // baseUrl 锁定只读，缺失时直接用锁定值，不涉及网络选择。
      const base = config ?? pendingInitial;
      const next: WocConfig = { ...base, ...input } as WocConfig;
      if (next.baseUrl === undefined) next.baseUrl = WOC_BASE_URL;
      if (next.requestsPerSecond === undefined && config === undefined) {
        next.requestsPerSecond = normalizeWocConfig(pendingInitial, options.network()).requestsPerSecond;
      }
      if (input.baseUrl !== undefined) next.baseUrl = input.baseUrl.replace(/\/+$/, "");
      if (input.requestsPerSecond !== undefined) {
        if (!(input.requestsPerSecond > 0)) {
          throw new Error("requestsPerSecond must be a positive number");
        }
        next.requestsPerSecond = input.requestsPerSecond;
      }
      config = next;
      emitConfig();
      schedulePump();
      return { ...config };
    },
    onConfigChange(handler) {
      configListeners.add(handler);
      return () => configListeners.delete(handler);
    },
    getQueueSnapshot: snapshot,
    onQueueChange(handler) {
      queueListeners.add(handler);
      return () => queueListeners.delete(handler);
    },
    ready: async () => undefined,
    dispose() {
      if (disposed) return;
      disposed = true;
      detach();
      for (const e of queue.splice(0, queue.length)) {
        e.reject(new Error("WOC actor is disposed"));
      }
      emitSnapshot();
    }
  };
}

// 内部 payload 公共形状（仅 actor 内部 switch 用，避免每个 case 重复 cast）。
interface WocCommonPayload {
  priority?: WocRequestPriority;
  timeoutMs?: number;
}
