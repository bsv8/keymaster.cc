import type { createVaultWorkerRuntime } from "../worker.js";

export default function workerPlugin(runtime: ReturnType<typeof createVaultWorkerRuntime>) {
  return runtime.plugin;
}
