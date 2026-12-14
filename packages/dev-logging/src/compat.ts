import type { LogOptions, Logger } from "./sdk.ts";
import { createLogger, inferLogLevel } from "./sdk.ts";
import { devLoggingActive } from "./runtime.ts";
import { sanitizeDiagnosticText, sanitizeDiagnosticValue } from "./sanitize.ts";

export { sanitizeDiagnosticText, sanitizeDiagnosticValue };

/** Backward-compatible options for existing `traceDev` call sites. */
export interface TraceDevOptions extends LogOptions {}

const loggers = new Map<string, Logger>();

function loggerFor(source: string): Logger {
  let logger = loggers.get(source);
  if (!logger) {
    logger = createLogger(source);
    loggers.set(source, logger);
  }
  return logger;
}

/**
 * Compatibility entry point for existing structured diagnostics.
 *
 * It keeps the historical `source`/`event`/`details` contract and the
 * `[bitfs-debug]` console mirror, while forwarding the same event to the local
 * collector. Production mode returns before the details callback is called.
 */
export function traceDev(
  source: string,
  event: string,
  details: () => unknown = () => ({}),
  options: TraceDevOptions = {},
): void {
  if (!devLoggingActive()) return;
  try {
    const normalizedSource = source.trim() || "keymaster";
    const level = options.level ?? inferLogLevel(event);
    const logger = loggerFor(normalizedSource);
    switch (level) {
      case "trace": logger.trace(event, details, options); break;
      case "debug": logger.debug(event, details, options); break;
      case "info": logger.info(event, details, options); break;
      case "warn": logger.warn(event, details, options); break;
      case "error": logger.error(event, details, options); break;
      case "fatal": logger.fatal(event, details, options); break;
    }
  } catch {
    // Logging must never change signatures, funds or I/O outcomes.
  }
}
