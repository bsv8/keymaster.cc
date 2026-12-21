import { installDevLogMessageHandler } from "./sdk.ts";
import { serializeEvalValue } from "./eval.ts";

/**
 * Development-only debug session: handles eval.request messages routed by
 * the collector. This module is loaded only through the dev-gated dynamic
 * import in wallet assembly, so production bundles (main, workers, async
 * chunks) contain no evaluation code or catalog logic.
 */

export type DevLogEvalHandler = (code: string) => Promise<unknown>;

const EVAL_TIMEOUT = Symbol("devLogEvalTimeout");

export function installDevLogDebugSession(evalHandler: DevLogEvalHandler): () => void {
  return installDevLogMessageHandler((message, reply) => {
    if (message.type !== "eval.request") return;
    void handleEvalRequest(message, reply, evalHandler);
  });
}

async function handleEvalRequest(
  message: Record<string, unknown>,
  reply: (message: unknown) => void,
  evalHandler: DevLogEvalHandler,
): Promise<void> {
  const requestId = typeof message.requestId === "string" ? message.requestId : "";
  const code = typeof message.code === "string" ? message.code : "";
  const timeoutMs = typeof message.timeoutMs === "number" ? message.timeoutMs : 30_000;
  const boundedTimeout = Math.min(Math.max(timeoutMs || 30_000, 100), 300_000);
  try {
    const handlerPromise = evalHandler(code);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof EVAL_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(EVAL_TIMEOUT), boundedTimeout);
      try { (timer as { unref?: () => void }).unref?.(); } catch { /* browser */ }
    });
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);
    if (result === EVAL_TIMEOUT) {
      reply({
        type: "eval.result", requestId, status: "error",
        error: { kind: "timeout", message: `evaluation exceeded ${boundedTimeout}ms; it may still be running and synchronous code cannot be interrupted` },
      });
      return;
    }
    reply({ type: "eval.result", requestId, status: "ok", value: serializeEvalValue(result) });
  } catch (error) {
    const kind = (error as { devLogKind?: string } | undefined)?.devLogKind ?? "exception";
    const name = error instanceof Error ? error.name : "Error";
    const text = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error && error.stack
      ? error.stack.split("\n").slice(0, 8).join("\n")
      : undefined;
    reply({
      type: "eval.result", requestId, status: "error",
      error: { kind, name, message: text, ...(stack ? { stack } : {}) },
    });
  }
}
