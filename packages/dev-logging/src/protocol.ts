/**
 * Dev log wire protocol. This file is intentionally dependency-free: it is
 * shared by the browser SDK, the Vite bridge, the local collector and the CLI.
 * Never put transport or Node-only imports here.
 */

export const DEV_LOG_PROTOCOL_VERSION = 2 as const;
/** Collector WebSocket endpoint path (the Go service accepts upgrades here). */
export const DEV_LOG_WS_PATH = "/v1/ws" as const;
/** Browser-side same-origin bridge path served by the Vite plugin. */
export const DEV_LOG_BRIDGE_PATH = "/__dev/logs" as const;
export const DEV_LOG_PROJECT = "keymaster.cc" as const;

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type LogKind = "diagnostic" | "contract";
export type RuntimeType = "window" | "shared-worker" | "worker" | "service-worker";
export type LogOrder = "asc" | "desc";

export const LOG_LEVELS: readonly LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
export const LOG_KINDS: readonly LogKind[] = ["diagnostic", "contract"];
export const RUNTIME_TYPES: readonly RuntimeType[] = ["window", "shared-worker", "worker", "service-worker"];

/** Public business references. Values are strings so they can be indexed and queried by the CLI. */
export type LogRefs = Readonly<Record<string, string>>;

/** Explicit correlation context. Never keep one mutable "current trace" global: pass this object. */
export interface LogContext {
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly sessionId?: string;
  readonly refs?: LogRefs;
}

/** One event as produced by a runtime. The collector adds cursor/receivedAt. */
export interface LogEvent {
  readonly version: typeof DEV_LOG_PROTOCOL_VERSION;
  readonly eventId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly runtimeType: RuntimeType;
  readonly sequence: number;
  readonly timestamp: string;
  readonly monotonicMs: number;
  readonly level: LogLevel;
  readonly kind: LogKind;
  readonly source: string;
  readonly event: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly refs?: LogRefs;
  readonly details?: unknown;
  readonly durationMs?: number;
}

/** Cumulative counters carried with each batch so missing events remain explainable. */
export interface LogBatchStats {
  readonly dropped: number;
  readonly overflow: number;
  readonly retries: number;
  readonly sentBefore: number;
}

export interface LogBatch {
  readonly version: typeof DEV_LOG_PROTOCOL_VERSION;
  readonly runId: string;
  readonly runtimeId: string;
  readonly runtimeType: RuntimeType;
  readonly sessionId: string;
  readonly batchId: string;
  readonly sentAt: string;
  readonly events: readonly LogEvent[];
  readonly stats: LogBatchStats;
}

export interface IngestResult {
  readonly accepted: number;
  readonly duplicates: number;
  readonly rejected: number;
  readonly lastCursor?: number;
}

/** An event returned by the collector: the wire event plus collector-owned coordinates. */
export interface StoredLogEvent extends LogEvent {
  readonly cursor: number;
  readonly receivedAt: string;
}

export interface LogQuery {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly runtimeId?: string;
  readonly source?: string;
  readonly event?: string;
  readonly level?: LogLevel;
  readonly levels?: readonly LogLevel[];
  readonly kind?: LogKind;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly refs?: LogRefs;
  readonly from?: string;
  readonly to?: string;
  readonly afterCursor?: number;
  readonly beforeCursor?: number;
  readonly limit?: number;
  readonly order?: LogOrder;
  readonly fields?: readonly string[];
  readonly countOnly?: boolean;
}

export interface LogQueryResult {
  readonly events: readonly StoredLogEvent[];
  readonly nextCursor?: number;
  readonly hasMore: boolean;
  readonly count?: number;
}

export interface LogTraceResult {
  readonly traceId: string;
  readonly events: readonly StoredLogEvent[];
  readonly truncated: boolean;
}

export interface RuntimeIntegrity {
  readonly runId: string;
  readonly runtimeId: string;
  readonly runtimeType: string;
  readonly sessionId?: string;
  readonly status: "complete" | "incomplete" | "unknown";
  readonly reasons: readonly string[];
  readonly firstSequence?: number;
  readonly lastSequence?: number;
  readonly eventCount: number;
  readonly distinctSequences: number;
  readonly missingSequences: number;
  readonly duplicateSequences: number;
  readonly droppedEvents: number;
  readonly overflowEvents: number;
  readonly rejectedEvents: number;
  readonly startedSeen: boolean;
  readonly stoppingSeen: boolean;
  readonly stoppedSeen: boolean;
  readonly lastCursor?: number;
  readonly lastSeenAt?: string;
}

export interface IntegrityReport {
  readonly runId: string;
  readonly status: "complete" | "incomplete" | "unknown";
  readonly reasons: readonly string[];
  readonly runtimes: readonly RuntimeIntegrity[];
  readonly runs: {
    readonly startedAt?: string;
    readonly endedAt?: string;
    readonly lastEventAt?: string;
    readonly capacityExceeded: boolean;
  };
}

export type RunStatus = "running" | "passed" | "failed" | "cancelled" | "aborted" | "stopped";

export interface RunInfo {
  readonly runId: string;
  readonly project: string;
  readonly type?: string;
  readonly suite?: string;
  readonly name?: string;
  readonly status: RunStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly lastEventAt?: string;
  readonly lastHeartbeatAt?: string;
  readonly eventCount: number;
  readonly sessionCount: number;
  readonly runtimeCount: number;
  readonly dbBytes: number;
  readonly active: boolean;
  readonly dbPath: string;
}

export interface RunRegistration {
  readonly runId: string;
  readonly project?: string;
  readonly type?: string;
  readonly suite?: string;
  readonly name?: string;
  readonly startedAt?: string;
}

export interface RunFinish {
  readonly status: Exclude<RunStatus, "running">;
  readonly endedAt?: string;
}

export interface SessionInfo {
  readonly sessionId: string;
  readonly firstSeenAt?: string;
  readonly lastSeenAt?: string;
  readonly eventCount: number;
  readonly runtimeCount: number;
  readonly firstCursor?: number;
  readonly lastCursor?: number;
}

export interface RuntimeInfo extends RuntimeIntegrity {
  readonly firstSeenAt?: string;
  readonly lastSeenAt?: string;
  readonly lastCursor?: number;
}

export interface SummaryReport {
  readonly run: RunInfo;
  readonly levels: Readonly<Record<LogLevel, number>>;
  readonly kinds: Readonly<Record<LogKind, number>>;
  readonly sources: readonly { readonly source: string; readonly count: number }[];
  readonly sessions: number;
  readonly runtimes: readonly RuntimeInfo[];
  readonly recentErrors: readonly StoredLogEvent[];
  readonly slowEvents: readonly StoredLogEvent[];
  readonly openTraces: readonly {
    readonly traceId: string;
    readonly lastEvent: string;
    readonly lastSource: string;
    readonly lastAt?: string;
    readonly eventCount: number;
  }[];
  readonly integrity: IntegrityReport;
}

export interface CollectorHealth {
  readonly status: "ok";
  readonly version: number;
  readonly project: string;
  readonly dbPath: string;
  readonly dbBytes: number;
  readonly runs: number;
  readonly activeRuns: number;
  readonly events: number;
  readonly subscribers: number;
  readonly uptimeMs: number;
  readonly startedAt: string;
}

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

// ---------------------------------------------------------------------------
// WebSocket v2 envelope. Every connection starts with a hello frame; the
// service token only ever travels in that frame and browser connections are
// terminated at the Vite bridge, which sends the token on their behalf.
// ---------------------------------------------------------------------------

export type DevLogConnectionKind = "browser" | "client" | "cli" | "lifecycle";

export const DEV_LOG_OPS = {
  health: "health",
  runsList: "runs.list",
  runsGet: "runs.get",
  runRegister: "run.register",
  runHeartbeat: "run.heartbeat",
  runFinish: "run.finish",
  eventsQuery: "events.query",
  eventsTrace: "events.trace",
  summary: "summary",
  integrity: "integrity",
  sessions: "sessions",
  runtimes: "runtimes",
  targetsList: "targets.list",
  evalRequest: "eval.request",
} as const;
export type DevLogOp = (typeof DEV_LOG_OPS)[keyof typeof DEV_LOG_OPS];

export interface DevLogHelloMsg {
  readonly type: "hello";
  readonly protocol: typeof DEV_LOG_PROTOCOL_VERSION;
  readonly token?: string;
  readonly kind: DevLogConnectionKind;
  readonly runId?: string;
  readonly owner?: string;
  readonly runtimeId?: string;
  readonly runtimeType?: RuntimeType;
  readonly sessionId?: string;
  readonly associatedSessionIds?: readonly string[];
}

export interface DevLogHelloAckMsg {
  readonly type: "hello.ack";
  readonly protocol: number;
  readonly kind: DevLogConnectionKind;
  readonly runtimeId?: string;
  readonly devLogId?: string;
  readonly serverTime: string;
}

export interface DevLogWireError {
  readonly code: string;
  readonly message: string;
}

export interface DevLogResponseMsg {
  readonly type: "response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly payload?: unknown;
  readonly error?: DevLogWireError;
}

export interface DevLogErrorMsg {
  readonly type: "error";
  readonly requestId?: string;
  readonly code: string;
  readonly message: string;
}

export interface DevLogBatchMsg {
  readonly type: "batch";
  readonly requestId: string;
  readonly batch: LogBatch;
}

export interface DevLogBatchAckMsg {
  readonly type: "batch.ack";
  readonly requestId: string;
  readonly result: IngestResult;
}

export interface DevLogSubscribeMsg {
  readonly type: "subscribe";
  readonly requestId: string;
  readonly subscriptionId: string;
  readonly query: LogQuery;
}

export interface DevLogSubscriptionCancelMsg {
  readonly type: "subscription.cancel";
  readonly requestId: string;
  readonly subscriptionId: string;
}

export interface DevLogSubscriptionAckMsg {
  readonly type: "subscription.ack";
  readonly requestId?: string;
  readonly subscriptionId: string;
  readonly cancelled?: boolean;
}

export interface DevLogSubscriptionEventMsg {
  readonly type: "subscription.event";
  readonly subscriptionId: string;
  readonly event: StoredLogEvent;
}

export interface DevLogAssociateMsg {
  readonly type: "associate";
  readonly associatedSessionIds: readonly string[];
}

export interface DevLogEvalTarget {
  readonly devLogId: string;
  readonly runtimeId?: string;
  readonly runtimeType?: string;
}

export interface DevLogEvalRequestMsg {
  readonly type: "eval.request";
  readonly requestId: string;
  readonly code: string;
  readonly timeoutMs: number;
}

export interface DevLogEvalError {
  readonly kind: string;
  readonly name?: string;
  readonly message: string;
  readonly stack?: string;
}

export interface DevLogEvalResultMsg {
  readonly type: "eval.result";
  readonly requestId: string;
  readonly status: "ok" | "error";
  readonly value?: unknown;
  readonly error?: DevLogEvalError;
}

export interface DevLogEvalPayload {
  readonly runtimeId: string;
  readonly status: "ok" | "error";
  readonly value?: unknown;
  readonly error?: DevLogEvalError;
}

export interface DevLogTargetWindow {
  readonly devLogId: string;
  readonly runtimeId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly connectedAt: string;
}

export interface DevLogTargetRuntime {
  readonly runtimeId: string;
  readonly runtimeType: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly devLogId?: string;
  readonly associatedSessionIds: readonly string[];
  readonly windowDevLogIds: readonly string[];
  readonly connectedAt: string;
}

export interface DevLogTargets {
  readonly windows: readonly DevLogTargetWindow[];
  readonly runtimes: readonly DevLogTargetRuntime[];
}

export const MAX_BATCH_EVENTS = 50;
export const MAX_BATCH_BYTES = 48 * 1024;
export const MAX_EVENT_BYTES = 32 * 1024;
export const MAX_QUERY_LIMIT = 1000;
export const MAX_INGEST_BYTES = 1024 * 1024;
export const DEFAULT_QUERY_LIMIT = 100;

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

export function isLogKind(value: unknown): value is LogKind {
  return typeof value === "string" && (LOG_KINDS as readonly string[]).includes(value);
}

export function isRuntimeType(value: unknown): value is RuntimeType {
  return typeof value === "string" && (RUNTIME_TYPES as readonly string[]).includes(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize refs for indexing. Sensitive-looking keys are dropped by the SDK instead. */
export function normalizeRefs(value: unknown): LogRefs | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(key)) continue;
    if (typeof item === "string") {
      if (item.length > 0 && item.length <= 512) output[key] = item;
    } else if (typeof item === "number" && Number.isFinite(item)) {
      output[key] = String(item);
    } else if (typeof item === "boolean") {
      output[key] = String(item);
    }
  }
  return Object.keys(output).length > 0 ? output : undefined;
}
