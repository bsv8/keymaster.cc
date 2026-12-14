import type { RuntimeType } from "./protocol.ts";

declare const __KEYMASTER_DEV_LOG_ENABLED__: boolean | undefined;
declare const __KEYMASTER_DEV_LOG_RUN_ID__: string | undefined;
declare const __KEYMASTER_DEV_LOG_PROJECT__: string | undefined;
declare const __KEYMASTER_DEV_LOG_ENDPOINT__: string | undefined;

interface DevLogImportMetaEnv {
  readonly MODE?: string;
  readonly VITE_KEYMASTER_DEV_LOG_RUN_ID?: string;
  readonly VITE_KEYMASTER_DEV_LOG_ENDPOINT?: string;
}

type DevLogImportMeta = ImportMeta & { readonly env?: DevLogImportMetaEnv };

/**
 * The explicit mode check mirrors the existing Vite rule and deliberately does
 * not rely on `import.meta.env.DEV`: engineering builds the wallet with
 * `vite build --mode dev`, where `DEV` is false but `MODE` is still `dev`.
 */
export function isDevLogMode(): boolean {
  const mode = (import.meta as DevLogImportMeta).env?.MODE;
  return mode === "dev" || mode === "development";
}

/** Compile-time mode plus the Vite define; does not allocate runtime IDs or queues. */
export function devLoggingEnabled(): boolean {
  return isDevLogMode() && injectedEnabled() !== false;
}

function injectedEnabled(): boolean | undefined {
  try {
    return typeof __KEYMASTER_DEV_LOG_ENABLED__ === "boolean" ? __KEYMASTER_DEV_LOG_ENABLED__ : undefined;
  } catch {
    return undefined;
  }
}

function injectedRunId(): string | undefined {
  try {
    return typeof __KEYMASTER_DEV_LOG_RUN_ID__ === "string" && __KEYMASTER_DEV_LOG_RUN_ID__.length > 0
      ? __KEYMASTER_DEV_LOG_RUN_ID__
      : undefined;
  } catch {
    return undefined;
  }
}

function injectedProject(): string | undefined {
  try {
    return typeof __KEYMASTER_DEV_LOG_PROJECT__ === "string" && __KEYMASTER_DEV_LOG_PROJECT__.length > 0
      ? __KEYMASTER_DEV_LOG_PROJECT__
      : undefined;
  } catch {
    return undefined;
  }
}

function injectedEndpoint(): string | undefined {
  try {
    return typeof __KEYMASTER_DEV_LOG_ENDPOINT__ === "string" && __KEYMASTER_DEV_LOG_ENDPOINT__.length > 0
      ? __KEYMASTER_DEV_LOG_ENDPOINT__
      : undefined;
  } catch {
    return undefined;
  }
}

export function detectRuntimeType(): RuntimeType {
  try {
    if (typeof window !== "undefined" && typeof document !== "undefined") return "window";
    const name = (globalThis as { constructor?: { name?: string } }).constructor?.name ?? "";
    if (name === "SharedWorkerGlobalScope") return "shared-worker";
    if (name === "ServiceWorkerGlobalScope") return "service-worker";
    return "worker";
  } catch {
    return "worker";
  }
}

let fallbackCounter = 0;
export function createRuntimeId(): string {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // Fall through to the deterministic-ish fallback.
  }
  fallbackCounter += 1;
  return `dev-runtime-${Date.now().toString(36)}-${fallbackCounter.toString(36)}`;
}

export function createEventId(): string {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // Fall through.
  }
  fallbackCounter += 1;
  return `dev-event-${Date.now().toString(36)}-${fallbackCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function explicitSessionId(): string | undefined {
  const value = (globalThis as { __KEYMASTER_DEV_LOG_SESSION_ID__?: unknown }).__KEYMASTER_DEV_LOG_SESSION_ID__;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

export function createSessionId(): string {
  return explicitSessionId() ?? createRuntimeId();
}

export interface DevLogRuntime {
  readonly enabled: boolean;
  readonly runId: string;
  readonly project: string;
  readonly endpoint: string;
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly runtimeType: RuntimeType;
}

let cached: DevLogRuntime | undefined;

/** Includes the explicit test override; production still has no override. */
export function devLoggingActive(): boolean {
  return devLoggingEnabled() || cached?.enabled === true;
}

export function devLogRuntime(): DevLogRuntime {
  if (cached) return cached;
  const enabled = devLoggingEnabled();
  cached = Object.freeze({
    enabled,
    runId: injectedRunId()
      ?? (import.meta as DevLogImportMeta).env?.VITE_KEYMASTER_DEV_LOG_RUN_ID
      ?? "dev-unknown-run",
    project: injectedProject() ?? "keymaster.cc",
    endpoint: injectedEndpoint()
      ?? (import.meta as DevLogImportMeta).env?.VITE_KEYMASTER_DEV_LOG_ENDPOINT
      ?? "/__dev/logs",
    sessionId: createSessionId(),
    runtimeId: createRuntimeId(),
    runtimeType: detectRuntimeType(),
  });
  return cached;
}

/** Test-only escape hatch; production reads the compiled mode gate. */
export function __setDevLogRuntimeForTests(runtime: DevLogRuntime | undefined): void {
  cached = runtime;
}
