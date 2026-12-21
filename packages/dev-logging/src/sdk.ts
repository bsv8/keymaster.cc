import {
  DEV_LOG_PROTOCOL_VERSION,
  MAX_EVENT_BYTES,
  type LogContext,
  type LogEvent,
  type LogKind,
  type LogLevel,
  type LogRefs,
} from "./protocol.ts";
import { sanitizeLogDetails, sanitizeLogRefs } from "./sanitize.ts";
import { createEventId, devLoggingActive, devLogRuntime, type DevLogRuntime } from "./runtime.ts";
import {
  DevLogTransport,
  type DevLogMessageHandler,
  type DevLogTargetInfo,
  type TransportStats,
} from "./transport.ts";

export type { DevLogMessageHandler, DevLogTargetInfo };
import {
  CONTRACT_EVENTS,
  type ContractEventDetails,
  type ContractEventKey,
} from "./contracts.ts";

const PROMOTED_REF_KEYS = [
  "transferId", "allocationId", "submissionId", "purchaseId", "taskId", "sessionId",
  "seedHashHex", "seedHash", "txid", "txId", "canonicalTxid", "poolId", "requestId",
  "requestIdHex", "connectionId", "applicationKey", "supplierId", "providerId",
  "outpoint", "blockHash", "demandId", "quoteId", "channelId", "deliveryId",
] as const;

export interface LogOptions extends LogContext {
  readonly level?: LogLevel;
  readonly kind?: LogKind;
  readonly durationMs?: number;
  readonly immediate?: boolean;
}

export interface Logger {
  readonly source: string;
  readonly context: LogContext;
  trace(event: string, details?: () => unknown, options?: LogOptions): void;
  debug(event: string, details?: () => unknown, options?: LogOptions): void;
  info(event: string, details?: () => unknown, options?: LogOptions): void;
  warn(event: string, details?: () => unknown, options?: LogOptions): void;
  error(event: string, details?: () => unknown, options?: LogOptions): void;
  fatal(event: string, details?: () => unknown, options?: LogOptions): void;
  contract<K extends ContractEventKey>(key: K, details: ContractEventDetails<K> | (() => unknown), options?: LogOptions): void;
  child(sourceSuffix: string, context?: LogContext): Logger;
  withContext(context: LogContext): Logger;
}

let transport: DevLogTransport | undefined;
let sequence = 0;
let started = false;
let stopHookInstalled = false;
let stopSignaled = false;
let explicitlyStopped = false;
let activeRuntime: DevLogRuntime | undefined;

function runtime(): DevLogRuntime {
  if (!activeRuntime) activeRuntime = devLogRuntime();
  return activeRuntime;
}

let messageHandler: DevLogMessageHandler | undefined;

function ensureTransport(): DevLogTransport {
  const current = runtime();
  if (!transport) {
    transport = new DevLogTransport(current);
    transport.setMessageHandler((message, reply) => messageHandler?.(message, reply));
  }
  return transport;
}

/**
 * Register the handler for transport messages this package does not
 * interpret. The dev-only debug session (separate module, loaded only in
 * dev builds) uses this for eval.request; production log transport never
 * references evaluation code.
 */
export function installDevLogMessageHandler(handler: DevLogMessageHandler): () => void {
  messageHandler = handler;
  const current = ensureTransport();
  current.start();
  return () => {
    if (messageHandler === handler) messageHandler = undefined;
  };
}

/** Current online target identity for the Debug settings page. */
export function getDevLogTargetInfo(): DevLogTargetInfo {
  if (!devLoggingActive()) return { connected: false };
  const current = ensureTransport();
  current.start();
  return current.targetInfo();
}

export function onDevLogTargetChange(listener: (info: DevLogTargetInfo) => void): () => void {
  if (!devLoggingActive()) return () => undefined;
  return ensureTransport().onTargetChange(listener);
}

/** Begin (or keep) the collector connection without emitting an event. */
export function startDevLogTransport(): void {
  if (!devLoggingActive()) return;
  ensureTransport().start();
}

/**
 * Declare which window sessions this runtime serves. The Coordinator
 * SharedWorker calls this as windows open/close so the collector can
 * associate it with each window's Dev Log ID.
 */
export function setDevLogAssociatedSessionIds(ids: readonly string[]): void {
  if (!devLoggingActive()) return;
  const current = ensureTransport();
  current.start();
  current.setAssociatedSessionIds(ids);
}

export function getDevLogTransportStats(): TransportStats | undefined {
  return transport?.stats();
}

export function flushDevLogs(): void {
  transport?.flushNow();
}

/** Explicitly end this runtime observation. Browser unload only emits stopping. */
export function stopDevLogRuntime(reason = "explicit"): void {
  if (!shouldLog()) return;
  try {
    ensureTransport();
    emitSdkEvent("runtime.stopped", "info", { reason });
    explicitlyStopped = true;
    flushDevLogs();
  } catch {
    // Logging must never change business outcomes.
  }
}

function nowMs(): number {
  try {
    return performance.now();
  } catch {
    return Date.now();
  }
}

function shouldLog(): boolean {
  return devLoggingActive() && !explicitlyStopped;
}

function signalStopping(reason: string): void {
  if (stopSignaled) return;
  stopSignaled = true;
  emitSdkEvent("runtime.stopping", "info", { reason });
  flushDevLogs();
}

function installStopHook(): void {
  if (stopHookInstalled) return;
  stopHookInstalled = true;
  const target = globalThis as unknown as EventTarget;
  if (typeof target.addEventListener !== "function") return;
  try {
    target.addEventListener("pagehide", () => signalStopping("pagehide"));
    target.addEventListener("beforeunload", () => signalStopping("beforeunload"));
    target.addEventListener("visibilitychange", () => {
      const document = (globalThis as { document?: Document }).document;
      if (!document) return;
      if (document.visibilityState === "hidden") {
        emitSdkEvent("runtime.suspended", "info", { reason: "visibility-hidden" });
      } else if (document.visibilityState === "visible") {
        stopSignaled = false;
        emitSdkEvent("runtime.resumed", "info", { reason: "visibility-visible" });
      }
    });
  } catch {
    // Worker scopes without page lifecycle events keep integrity "unknown".
  }
}

function emitSdkEvent(event: string, level: LogLevel, details: unknown): void {
  if (!shouldLog()) return;
  ensureTransport();
  if (!started) {
    started = true;
    const current = runtime();
    const eventValue = makeEvent("dev-logging.sdk", "runtime.started", "info", {
      traceId: undefined,
      spanId: undefined,
      parentSpanId: undefined,
      sessionId: current.sessionId,
      refs: undefined,
    }, () => ({ runtimeType: current.runtimeType, project: current.project }), undefined, undefined);
    if (eventValue) transport?.enqueue(eventValue, false);
    installStopHook();
  }
  const current = runtime();
  const eventValue = makeEvent("dev-logging.sdk", event, level, {
    traceId: undefined,
    spanId: undefined,
    parentSpanId: undefined,
    sessionId: current.sessionId,
    refs: undefined,
  }, () => details, undefined, undefined);
  if (eventValue) transport?.enqueue(eventValue, false);
}

export function inferLogLevel(event: string, explicit?: LogLevel): LogLevel {
  if (explicit) return explicit;
  if (/(?:^|[._-])(?:fatal|panic)(?:$|[._-])/iu.test(event)) return "fatal";
  if (/(?:^|[._-])(?:failed|failure|error|exception|rejected|denied)(?:$|[._-])/iu.test(event)) return "error";
  if (/(?:^|[._-])(?:warn|retry|retrying|paused|blocked|unavailable|degraded|aborted|timeout)(?:$|[._-])/iu.test(event)) return "warn";
  if (/(?:^|[._-])(?:start|started|begin|ready|opened|unlocked|completed|complete|finished|closed|stored|received|done)(?:$|[._-])/iu.test(event)) return "info";
  return "debug";
}

function shouldSendImmediately(level: LogLevel): boolean {
  return level === "error" || level === "fatal";
}

function promotedRefs(details: unknown, explicit: unknown): LogRefs | undefined {
  const base = sanitizeLogRefs(explicit);
  if (details === null || typeof details !== "object" || Array.isArray(details)) return base;
  const output: Record<string, string> = base ? { ...base } : {};
  const source = details as Record<string, unknown>;
  for (const key of PROMOTED_REF_KEYS) {
    if (output[key] !== undefined) continue;
    const value = source[key];
    if (typeof value === "string" && value.length > 0 && value.length <= 512) output[key] = value;
    else if (typeof value === "number" && Number.isFinite(value)) output[key] = String(value);
  }
  return sanitizeLogRefs(output);
}

function makeEvent(
  source: string,
  event: string,
  level: LogLevel,
  context: LogContext,
  detailsFactory: (() => unknown) | undefined,
  kind: LogKind | undefined,
  durationMs?: number,
): LogEvent | undefined {
  const current = runtime();
  if (!current.enabled) return undefined;
  let details: unknown;
  try {
    details = detailsFactory ? detailsFactory() : undefined;
  } catch (error) {
    details = { detailsError: error instanceof Error ? error.message : String(error) };
  }
  const sanitizedDetails = sanitizeLogDetails(details);
  const refs = promotedRefs(details, context.refs);
  const eventValue: LogEvent = {
    version: DEV_LOG_PROTOCOL_VERSION,
    eventId: createEventId(),
    runId: current.runId,
    sessionId: context.sessionId ?? current.sessionId,
    runtimeId: current.runtimeId,
    runtimeType: current.runtimeType,
    sequence: ++sequence,
    timestamp: new Date().toISOString(),
    monotonicMs: nowMs(),
    level,
    kind: kind ?? "diagnostic",
    source,
    event,
    ...(context.traceId ? { traceId: context.traceId } : {}),
    ...(context.spanId ? { spanId: context.spanId } : {}),
    ...(context.parentSpanId ? { parentSpanId: context.parentSpanId } : {}),
    ...(refs ? { refs } : {}),
    ...(sanitizedDetails === undefined ? {} : { details: sanitizedDetails }),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
  let bytes = 0;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(eventValue)).byteLength;
  } catch {
    bytes = MAX_EVENT_BYTES + 1;
  }
  const finalEvent = bytes > MAX_EVENT_BYTES
    ? { ...eventValue, details: { truncated: true, originalBytes: bytes } }
    : eventValue;
  mirrorToConsole(finalEvent);
  return finalEvent;
}

function mirrorToConsole(event: LogEvent): void {
  try {
    const consoleValue = (globalThis as { console?: Console }).console;
    if (!consoleValue?.debug) return;
    // Keep the legacy shape consumed by the existing E2E console capture. The
    // collector is the primary transport; this mirror is a migration bridge.
    consoleValue.debug(`[bitfs-debug] ${JSON.stringify({
      source: event.source,
      event: event.event,
      runtimeId: event.runtimeId,
      sequence: event.sequence,
      time: event.timestamp,
      monotonicMs: event.monotonicMs,
      details: event.details ?? {},
      level: event.level,
      kind: event.kind,
      eventId: event.eventId,
      runId: event.runId,
      sessionId: event.sessionId,
      runtimeType: event.runtimeType,
      ...(event.traceId ? { traceId: event.traceId } : {}),
      ...(event.spanId ? { spanId: event.spanId } : {}),
      ...(event.parentSpanId ? { parentSpanId: event.parentSpanId } : {}),
      ...(event.refs ? { refs: event.refs } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    })}`);
  } catch {
    // Logging must never break the caller.
  }
}

function emit(
  source: string,
  event: string,
  level: LogLevel,
  detailsFactory: (() => unknown) | undefined,
  options: LogOptions | undefined,
  kind: LogKind | undefined,
): void {
  if (!shouldLog()) return;
  try {
    ensureTransport();
    if (!started) {
      started = true;
      const current = runtime();
      const startEvent = makeEvent("dev-logging.sdk", "runtime.started", "info", {
        sessionId: current.sessionId,
      }, () => ({ runtimeType: current.runtimeType, project: current.project }), "diagnostic", undefined);
      if (startEvent) transport?.enqueue(startEvent, false);
      installStopHook();
    }
    const context: LogContext = {
      ...(options?.traceId ? { traceId: options.traceId } : {}),
      ...(options?.spanId ? { spanId: options.spanId } : {}),
      ...(options?.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options?.refs ? { refs: options.refs } : {}),
    };
    const eventValue = makeEvent(source, event, level, context, detailsFactory, kind, options?.durationMs);
    if (eventValue) transport?.enqueue(eventValue, options?.immediate ?? shouldSendImmediately(level));
  } catch {
    // Logging must never change business outcomes.
  }
}

function createLoggerInternal(source: string, context: LogContext): Logger {
  const normalizedSource = source.trim() || "unknown";
  const write = (event: string, details: (() => unknown) | undefined, level: LogLevel, options?: LogOptions) => {
    emit(normalizedSource, event, options?.level ?? level, details, { ...context, ...options }, options?.kind);
  };
  return {
    source: normalizedSource,
    context,
    trace: (event, details, options) => write(event, details, "trace", options),
    debug: (event, details, options) => write(event, details, "debug", options),
    info: (event, details, options) => write(event, details, "info", options),
    warn: (event, details, options) => write(event, details, "warn", options),
    error: (event, details, options) => write(event, details, "error", options),
    fatal: (event, details, options) => write(event, details, "fatal", options),
    contract: (key, details, options) => {
      const definition = CONTRACT_EVENTS[key];
      const factory: () => unknown = typeof details === "function"
        ? details as () => unknown
        : () => details;
      if (!definition) {
        write(String(key), factory, "error", options);
        return;
      }
      emit(
        definition.source,
        definition.event,
        options?.level ?? definition.level,
        factory,
        { ...context, ...options },
        "contract",
      );
    },
    child: (sourceSuffix, extra) => createLoggerInternal(
      sourceSuffix ? `${normalizedSource}.${sourceSuffix}` : normalizedSource,
      { ...context, ...extra },
    ),
    withContext: (extra) => createLoggerInternal(normalizedSource, { ...context, ...extra }),
  };
}

/** Create a logger with an explicit, immutable correlation context. */
export function createLogger(source: string, context: LogContext = {}): Logger {
  return createLoggerInternal(source, context);
}

export interface StartedTrace extends LogContext {
  readonly logger: Logger;
  end(status?: "completed" | "failed", details?: () => unknown, options?: LogOptions): void;
}

/**
 * Build an explicit context without logging. Use this at a business entry
 * point, then pass the returned object through RPC/task boundaries.
 */
export function createLogContext(options: LogContext = {}): LogContext {
  return {
    traceId: options.traceId ?? newId("trace"),
    spanId: options.spanId ?? newId("span"),
    ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : { sessionId: devLogRuntime().sessionId }),
    ...(options.refs ? { refs: options.refs } : {}),
  };
}

function newId(prefix: string): string {
  return createEventId().replace(/^dev-event-/u, `${prefix}-`);
}

/** Start an explicit trace. Callers pass the returned context across boundaries. */
export function startTrace(source: string, options: LogContext & { readonly name?: string } = {}): StartedTrace {
  const traceId = options.traceId ?? newId("trace");
  const spanId = options.spanId ?? newId("span");
  const startedAt = nowMs();
  const logger = createLogger(source, {
    traceId,
    spanId,
    ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.refs ? { refs: options.refs } : {}),
  });
  logger.info(options.name ? `${options.name}.started` : "trace.started", () => (options.refs ? { ...options.refs } : {}));
  return {
    traceId,
    spanId,
    ...(options.parentSpanId ? { parentSpanId: options.parentSpanId } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.refs ? { refs: options.refs } : {}),
    logger,
    end: (status = "completed", details, endOptions) => {
      const payload = { ...endOptions, durationMs: nowMs() - startedAt };
      if (status === "failed") logger.error(options.name ? `${options.name}.failed` : "trace.failed", details, payload);
      else logger.info(options.name ? `${options.name}.completed` : "trace.completed", details, payload);
    },
  };
}
