/**
 * Shared development diagnostics entry point.
 *
 * The implementation lives in `@keymaster/dev-logging` so the same protocol,
 * sanitizer and transport are used by Window, SharedWorker and dedicated
 * workers. This file stays as the stable public import for existing code.
 */
export {
  traceDev,
  createLogger,
  createLogContext,
  startTrace,
  sanitizeDiagnosticText,
  sanitizeDiagnosticValue,
  devLoggingEnabled,
  getDevLogTargetInfo,
  onDevLogTargetChange,
  setDevLogAssociatedSessionIds,
  startDevLogTransport,
  type Logger,
  type LogContext,
  type LogOptions,
  type StartedTrace,
  type TraceDevOptions,
  type DevLogTargetInfo,
} from "@keymaster/dev-logging";
export { EMITTED_CONTRACT_EVENTS, isContractEventEmitted } from "@keymaster/dev-logging";
export type { ContractEventDetails, ContractEventKey } from "@keymaster/dev-logging";
