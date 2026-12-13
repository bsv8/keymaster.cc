import type { createP2pkhWorkerRuntime } from "../worker.js";

export default function workerPlugin(runtime: ReturnType<typeof createP2pkhWorkerRuntime>) {
  return runtime.plugin;
}
