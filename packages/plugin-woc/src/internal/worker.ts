import type { createWocWorkerRuntime } from "../worker.js";

export default function workerPlugin(runtime: ReturnType<typeof createWocWorkerRuntime>) {
  return runtime.plugin;
}
