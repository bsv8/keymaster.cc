import {
  DEV_LOG_PROTOCOL_VERSION,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  type LogBatch,
  type LogEvent,
} from "./protocol.ts";
import { createEventId, type DevLogRuntime } from "./runtime.ts";

const FLUSH_INTERVAL_MS = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_QUEUE_EVENTS = 2_000;
const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000] as const;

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
  readonly lastError?: string;
  readonly lastSuccessAt?: string;
}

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
 * Bounded, batched, same-origin transport. It never calls the logger and never
 * throws into business code; transport failures only update counters and retry
 * state.
 */
export class DevLogTransport {
  private readonly runtime: DevLogRuntime;
  private readonly queue: PendingEvent[] = [];
  private queueBytes = 0;
  private inFlight: Batch | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private sending = false;
  private disposed = false;
  private readonly listeners: Array<() => void> = [];
  private readonly lifecycleHandlers: Array<{ target: EventTarget; type: string; handler: () => void }> = [];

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
  async flush(keepalive = false): Promise<void> {
    if (this.disposed || this.sending) return;
    if (this.retryTimer !== undefined) return;
    const batch = this.inFlight ?? this.takeBatch();
    if (!batch) return;
    this.inFlight = batch;
    this.sending = true;
    let result: "ok" | "retry" | "drop";
    try {
      result = await this.send(batch, keepalive);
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
      // An oversized event must still leave the queue. The SDK limits event
      // size before enqueue, so this path is a final safety valve.
      const next = this.queue.shift();
      if (next) {
        this.queueBytes -= next.bytes;
        this.dropped += 1;
      }
      return undefined;
    }
    return { batchId: createEventId(), events, bytes, attempts: 0 };
  }

  private async send(batch: Batch, keepalive: boolean): Promise<"ok" | "retry" | "drop"> {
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
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(this.runtime.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        credentials: "same-origin",
        // Chromium limits outstanding keepalive bytes. Reserve them for lifecycle flushes.
        keepalive: keepalive && typeof window !== "undefined",
        signal: controller.signal,
      });
      // Release the response pipe promptly, even when the page keeps running for hours.
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) return "ok";
      this.failedRequests += 1;
      this.lastError = `collector HTTP ${response.status}`;
      console.warn("[dev-logging] collector HTTP", response.status, batch.bytes);
      if (response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500) {
        return "retry";
      }
      return "drop";
    } catch (error) {
      this.failedRequests += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn("[dev-logging] send failed", error instanceof Error ? error.name : "unknown", batch.bytes);
      return "retry";
    } finally {
      clearTimeout(timeout);
    }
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
    this.timer = undefined;
    this.retryTimer = undefined;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore listener cleanup failures.
      }
    }
    this.listeners.length = 0;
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
