import {
  DEV_LOG_PROTOCOL_VERSION,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  type DevLogBatchMsg,
  type DevLogHelloMsg,
  type LogBatch,
  type LogEvent,
} from "./protocol.ts";
import { createEventId, type DevLogRuntime } from "./runtime.ts";

const FLUSH_INTERVAL_MS = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_QUEUE_EVENTS = 2_000;
const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000] as const;
const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 5_000;
const RETRYABLE_ERROR_CODES = new Set([
  "run_capacity_exceeded", "ingest_failed", "store_error", "collector_unavailable",
]);

interface PendingEvent {
  readonly event: LogEvent;
  readonly bytes: number;
}

interface Batch {
  readonly batchId: string;
  readonly events: PendingEvent[];
  readonly bytes: number;
  attempts: number;
}

export interface TransportStats {
  readonly dropped: number;
  readonly overflow: number;
  readonly retries: number;
  readonly sentBefore: number;
  readonly sentBatches: number;
  readonly sentEvents: number;
  readonly failedRequests: number;
  readonly queueEvents: number;
  readonly queueBytes: number;
  readonly inFlightEvents: number;
  readonly connected: boolean;
  readonly devLogId?: string;
  readonly lastError?: string;
  readonly lastSuccessAt?: string;
}

export interface DevLogTargetInfo {
  readonly devLogId?: string;
  readonly connected: boolean;
}

/** Generic hook for messages the transport itself does not handle (debug session registers here in dev builds only). */
export type DevLogMessageHandler = (
  message: Record<string, unknown>,
  reply: (message: unknown) => void,
) => void;

type AckOutcome =
  | { readonly kind: "ack" }
  | { readonly kind: "error"; readonly code: string; readonly message: string };

function utf8Length(value: string): number {
  try {
    return new TextEncoder().encode(value).byteLength;
  } catch {
    return value.length * 2;
  }
}

function schedule(callback: () => void, delay: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delay);
  try {
    (timer as { unref?: () => void }).unref?.();
  } catch {
    // Browser timers have no unref.
  }
  return timer;
}

/**
 * Bounded, batched, WebSocket transport. Batches are only dropped after the
 * collector confirms ingestion (batch.ack); an unconfirmed batch is resent
 * after reconnect with the same batchId and deduplicated server-side.
 * It never calls the logger and never throws into business code.
 */
export class DevLogTransport {
  private readonly runtime: DevLogRuntime;
  private readonly queue: PendingEvent[] = [];
  private queueBytes = 0;
  private inFlight: Batch | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelay = RECONNECT_BASE_MS;
  private sending = false;
  private disposed = false;
  private readonly listeners: Array<() => void> = [];
  private readonly targetListeners = new Set<(info: DevLogTargetInfo) => void>();
  private readonly lifecycleHandlers: Array<{ target: EventTarget; type: string; handler: () => void }> = [];

  private socket: WebSocket | undefined;
  private socketState: "connecting" | "online" | "disconnected" = "disconnected";
  private devLogId: string | undefined;
  private associatedSessionIds: string[] = [];
  private messageHandler: DevLogMessageHandler | undefined;
  private readonly pendingAcks = new Map<string, (outcome: AckOutcome) => void>();
  private onlineWaiters: Array<(online: boolean) => void> = [];

  private dropped = 0;
  private overflow = 0;
  private retries = 0;
  private sentBefore = 0;
  private sentBatches = 0;
  private sentEvents = 0;
  private failedRequests = 0;
  private lastError: string | undefined;
  private lastSuccessAt: string | undefined;

  constructor(runtime: DevLogRuntime) {
    this.runtime = runtime;
    this.installLifecycleHooks();
  }

  get queueLength(): number {
    return this.queue.length + (this.inFlight?.events.length ?? 0);
  }

  targetInfo(): DevLogTargetInfo {
    return {
      connected: this.socketState === "online",
      ...(this.devLogId ? { devLogId: this.devLogId } : {}),
    };
  }

  onTargetChange(listener: (info: DevLogTargetInfo) => void): () => void {
    this.targetListeners.add(listener);
    return () => { this.targetListeners.delete(listener); };
  }

  private notifyTarget(): void {
    const info = this.targetInfo();
    for (const listener of [...this.targetListeners]) {
      try { listener(info); } catch { /* listeners must not break transport */ }
    }
  }

  setMessageHandler(handler: DevLogMessageHandler | undefined): void {
    this.messageHandler = handler;
  }

  sendMessage(message: unknown): boolean {
    return this.sendSocket(message);
  }

  /** Declare which window sessions this runtime serves (Coordinator side). */
  setAssociatedSessionIds(ids: readonly string[]): void {
    this.associatedSessionIds = [...ids];
    if (this.socketState === "online") this.sendSocket({ type: "associate", associatedSessionIds: this.associatedSessionIds });
  }

  /** Begin connecting (idempotent); called by the SDK on first use. */
  start(): void {
    if (this.disposed) return;
    this.startConnect();
  }

  stats(): TransportStats {
    return {
      dropped: this.dropped,
      overflow: this.overflow,
      retries: this.retries,
      sentBefore: this.sentBefore,
      sentBatches: this.sentBatches,
      sentEvents: this.sentEvents,
      failedRequests: this.failedRequests,
      queueEvents: this.queue.length,
      queueBytes: this.queueBytes,
      inFlightEvents: this.inFlight?.events.length ?? 0,
      connected: this.socketState === "online",
      ...(this.devLogId ? { devLogId: this.devLogId } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastSuccessAt ? { lastSuccessAt: this.lastSuccessAt } : {}),
    };
  }

  enqueue(event: LogEvent, immediate: boolean): void {
    if (this.disposed) return;
    const bytes = utf8Length(JSON.stringify(event));
    this.push({ event, bytes });
    if (immediate) this.scheduleFlush(0);
    else if (this.timer === undefined && this.retryTimer === undefined && !this.inFlight) {
      this.scheduleFlush(FLUSH_INTERVAL_MS);
    }
  }

  private push(pending: PendingEvent): void {
    this.queue.push(pending);
    this.queueBytes += pending.bytes;
    let dropped = 0;
    while (this.queue.length > MAX_QUEUE_EVENTS || this.queueBytes > MAX_QUEUE_BYTES) {
      // Keep the automatic lifecycle markers unless they are the only items
      // left; losing a start marker turns otherwise complete evidence into
      // "unknown" for an avoidable reason.
      const index = this.queue.findIndex((item) =>
        item.event.event !== "runtime.started"
        && item.event.event !== "runtime.stopping"
        && item.event.event !== "runtime.stopped",
      );
      const removed = this.queue.splice(index >= 0 ? index : 0, 1)[0];
      if (!removed) break;
      this.queueBytes -= removed.bytes;
      dropped += 1;
    }
    if (dropped > 0) {
      this.dropped += dropped;
      this.overflow += dropped;
    }
  }

  private scheduleFlush(delay: number): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = schedule(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }

  /** Send one batch. Safe to call from pagehide; never throws. */
  async flush(_keepalive = false): Promise<void> {
    if (this.disposed || this.sending) return;
    if (this.retryTimer !== undefined) return;
    const batch = this.inFlight ?? this.takeBatch();
    if (!batch) return;
    this.inFlight = batch;
    this.sending = true;
    let result: "ok" | "retry" | "drop";
    try {
      result = await this.deliver(batch);
    } finally {
      this.sending = false;
    }
    if (result === "ok") {
      this.inFlight = undefined;
      this.sentBatches += 1;
      this.sentEvents += batch.events.length;
      this.sentBefore = this.sentEvents;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = undefined;
      if (this.queue.length > 0) this.scheduleFlush(0);
      return;
    }
    if (result === "drop") {
      this.inFlight = undefined;
      this.dropped += batch.events.length;
      this.lastError = "collector rejected the batch";
      if (this.queue.length > 0) this.scheduleFlush(0);
      return;
    }
    // Retryable failure. Keep the batch at the front of the logical stream and
    // back off; new events stay in the bounded queue meanwhile.
    batch.attempts += 1;
    this.retries += 1;
    if (batch.attempts > RETRY_DELAYS_MS.length) {
      this.dropped += batch.events.length;
      this.inFlight = undefined;
      this.lastError = "collector unavailable after retries";
      if (this.queue.length > 0) this.scheduleFlush(0);
      return;
    }
    const delay = RETRY_DELAYS_MS[batch.attempts - 1] ?? RETRY_DELAYS_MS.at(-1) ?? 4_000;
    this.retryTimer = schedule(() => {
      this.retryTimer = undefined;
      void this.flush();
    }, delay);
  }

  private takeBatch(): Batch | undefined {
    if (this.queue.length === 0) return undefined;
    const events: PendingEvent[] = [];
    let bytes = 512;
    while (this.queue.length > 0 && events.length < MAX_BATCH_EVENTS) {
      const next = this.queue[0];
      if (!next) break;
      const projected = bytes + next.bytes + 1;
      if (events.length > 0 && projected > MAX_BATCH_BYTES) break;
      this.queue.shift();
      this.queueBytes -= next.bytes;
      events.push(next);
      bytes = projected;
    }
    if (events.length === 0) {
      const next = this.queue.shift();
      if (next) {
        this.queueBytes -= next.bytes;
        this.dropped += 1;
      }
      return undefined;
    }
    return { batchId: createEventId(), events, bytes, attempts: 0 };
  }

  private async deliver(batch: Batch): Promise<"ok" | "retry" | "drop"> {
    const payload: LogBatch = {
      version: DEV_LOG_PROTOCOL_VERSION,
      runId: this.runtime.runId,
      runtimeId: this.runtime.runtimeId,
      runtimeType: this.runtime.runtimeType,
      sessionId: this.runtime.sessionId,
      batchId: batch.batchId,
      sentAt: new Date().toISOString(),
      events: batch.events.map((item) => item.event),
      stats: {
        dropped: this.dropped,
        overflow: this.overflow,
        retries: this.retries,
        sentBefore: this.sentBefore,
      },
    };
    let body: string;
    try {
      body = JSON.stringify(payload);
    } catch {
      this.failedRequests += 1;
      this.lastError = "event batch could not be serialized";
      return "drop";
    }
    if (!(await this.waitForOnline(REQUEST_TIMEOUT_MS))) {
      this.failedRequests += 1;
      this.lastError = "collector unavailable";
      console.warn("[dev-logging] send deferred; collector offline", batch.bytes);
      return "retry";
    }
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return "retry";
    const message: DevLogBatchMsg = { type: "batch", requestId: batch.batchId, batch: payload };
    const outcomePromise = new Promise<AckOutcome>((resolve) => {
      this.pendingAcks.set(batch.batchId, resolve);
    });
    if (!this.sendSocket(message)) {
      this.pendingAcks.delete(batch.batchId);
      return "retry";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), REQUEST_TIMEOUT_MS);
      try { (timer as { unref?: () => void }).unref?.(); } catch { /* browser */ }
    });
    const outcome = await Promise.race([outcomePromise, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === "timeout") {
      this.pendingAcks.delete(batch.batchId);
      this.failedRequests += 1;
      this.lastError = "collector acknowledgment timeout";
      console.warn("[dev-logging] batch acknowledgment timeout", batch.bytes);
      try { socket.close(); } catch { /* forced reconnect via onclose */ }
      return "retry";
    }
    if (outcome.kind === "ack") return "ok";
    this.failedRequests += 1;
    this.lastError = `collector rejected the batch: ${outcome.code}`;
    console.warn("[dev-logging] batch rejected", outcome.code, batch.bytes);
    return RETRYABLE_ERROR_CODES.has(outcome.code) ? "retry" : "drop";
  }

  private sendSocket(message: unknown): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private wsUrl(): string {
    const endpoint = this.runtime.endpoint;
    if (/^wss?:\/\//u.test(endpoint)) return endpoint;
    const location = (globalThis as { location?: { protocol?: string; host?: string } }).location;
    const protocol = location?.protocol === "https:" ? "wss:" : "ws:";
    const host = location?.host || "127.0.0.1";
    return `${protocol}//${host}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
  }

  private waitForOnline(timeoutMs: number): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.socketState === "online") return Promise.resolve(true);
    this.startConnect();
    return new Promise((resolve) => {
      const waiter = (online: boolean) => {
        clearTimeout(timer);
        resolve(online && !this.disposed);
      };
      const timer = schedule(() => {
        this.onlineWaiters = this.onlineWaiters.filter((item) => item !== waiter);
        resolve(false);
      }, timeoutMs);
      this.onlineWaiters.push(waiter);
    });
  }

  private startConnect(): void {
    if (this.disposed || this.socket) return;
    this.socketState = "connecting";
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.wsUrl());
    } catch {
      this.socketState = "disconnected";
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    let gone = false;
    const onGone = () => {
      if (gone) return;
      gone = true;
      if (this.socket !== socket) return;
      this.socket = undefined;
      const wasOnline = this.socketState === "online";
      this.socketState = "disconnected";
      if (this.devLogId !== undefined || wasOnline) {
        this.devLogId = undefined;
        this.notifyTarget();
      }
      for (const resolve of this.pendingAcks.values()) {
        resolve({ kind: "error", code: "collector_unavailable", message: "connection closed" });
      }
      this.pendingAcks.clear();
      if (!this.disposed) this.scheduleReconnect();
    };
    socket.onopen = () => {
      if (this.socket !== socket) return;
      const hello: DevLogHelloMsg = {
        type: "hello",
        protocol: DEV_LOG_PROTOCOL_VERSION,
        kind: "browser",
        runtimeId: this.runtime.runtimeId,
        runtimeType: this.runtime.runtimeType,
        sessionId: this.runtime.sessionId,
        associatedSessionIds: this.associatedSessionIds,
      };
      if (!this.sendSocket(hello)) onGone();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      this.handleMessage(event.data);
    };
    socket.onerror = () => onGone();
    socket.onclose = () => onGone();
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let msg: {
      type?: string; requestId?: string; code?: string; message?: string;
      devLogId?: string; timeoutMs?: number;
    };
    try {
      msg = JSON.parse(data) as typeof msg;
    } catch {
      return;
    }
    switch (msg.type) {
      case "hello.ack": {
        this.socketState = "online";
        this.reconnectDelay = RECONNECT_BASE_MS;
        this.devLogId = typeof msg.devLogId === "string" && msg.devLogId ? msg.devLogId : undefined;
        this.lastError = undefined;
        const waiters = this.onlineWaiters;
        this.onlineWaiters = [];
        for (const resolve of waiters) resolve(true);
        this.notifyTarget();
        // R3: association changes made while the handshake was in flight
        // are not in the hello snapshot; after ack, always re-sync the
        // complete current set (idempotent server-side replacement).
        this.sendSocket({ type: "associate", associatedSessionIds: this.associatedSessionIds });
        if (this.queue.length > 0 || this.inFlight) this.scheduleFlush(0);
        return;
      }
      case "batch.ack": {
        if (typeof msg.requestId !== "string") return;
        const resolve = this.pendingAcks.get(msg.requestId);
        if (resolve) {
          this.pendingAcks.delete(msg.requestId);
          resolve({ kind: "ack" });
        }
        return;
      }
      case "error": {
        if (typeof msg.requestId !== "string" || !msg.requestId) return;
        const resolve = this.pendingAcks.get(msg.requestId);
        if (resolve) {
          this.pendingAcks.delete(msg.requestId);
          resolve({
            kind: "error",
            code: typeof msg.code === "string" ? msg.code : "collector_error",
            message: typeof msg.message === "string" ? msg.message : "",
          });
        }
        return;
      }
      default: {
        if (this.messageHandler) {
          try {
            this.messageHandler(msg as Record<string, unknown>, (message) => { this.sendSocket(message); });
          } catch {
            // Debug-session handlers reply with their own errors; a throw
            // here must never break log transport.
          }
        }
        return;
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== undefined) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = schedule(() => {
      this.reconnectTimer = undefined;
      this.startConnect();
    }, delay);
  }

  /** Best-effort flush when a page is hidden or unloaded. */
  flushNow(): void {
    if (this.disposed) return;
    void this.flush(true);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.timer = undefined;
    this.retryTimer = undefined;
    this.reconnectTimer = undefined;
    for (const resolve of this.pendingAcks.values()) {
      resolve({ kind: "error", code: "collector_unavailable", message: "transport disposed" });
    }
    this.pendingAcks.clear();
    const waiters = this.onlineWaiters;
    this.onlineWaiters = [];
    for (const resolve of waiters) resolve(false);
    try { this.socket?.close(); } catch { /* ignore */ }
    this.socket = undefined;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore listener cleanup failures.
      }
    }
    this.listeners.length = 0;
    this.targetListeners.clear();
    for (const { target, type, handler } of this.lifecycleHandlers) {
      try {
        target.removeEventListener(type, handler);
      } catch {
        // Ignore.
      }
    }
    this.lifecycleHandlers.length = 0;
  }

  private installLifecycleHooks(): void {
    const target = globalThis as unknown as EventTarget;
    if (typeof target.addEventListener !== "function") return;
    const onPageHide = () => this.flushNow();
    const onBeforeUnload = () => this.flushNow();
    const onVisibility = () => {
      if ((globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === "hidden") this.flushNow();
    };
    const add = (type: string, handler: () => void) => {
      try {
        target.addEventListener(type, handler);
        this.lifecycleHandlers.push({ target, type, handler });
      } catch {
        // Some worker scopes do not expose these events.
      }
    };
    add("pagehide", onPageHide);
    add("beforeunload", onBeforeUnload);
    add("visibilitychange", onVisibility);
  }
}
