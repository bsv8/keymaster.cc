import type { WindowP2pExecutorLane, WindowP2pExecutorLaneContext } from "@keymaster/contracts";
import { MsFileSupplierRuntime } from "./supplierRuntime.js";
import type { MsFileP2pLaneOperation, WindowP2pExecutorConcurrencyConfig } from "./executorTransport.js";

export class MsFileP2pLane implements WindowP2pExecutorLane {
  readonly laneId = "msfile";
  private runtime?: MsFileSupplierRuntime;

  start(context: WindowP2pExecutorLaneContext): void {
    this.runtime = new MsFileSupplierRuntime(context.host as ConstructorParameters<typeof MsFileSupplierRuntime>[0]);
  }

  async stop(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = undefined;
    await runtime?.dispose();
  }

  configure(config: unknown): void {
    this.runtime?.setConcurrencyConfig(config as WindowP2pExecutorConcurrencyConfig);
  }

  async handle(operation: unknown, signal: AbortSignal): Promise<unknown> {
    const runtime = this.runtime;
    const value = operation as MsFileP2pLaneOperation;
    if (!runtime) throw new Error("MSFile lane is not attached");
    switch (value.type) {
      case "stat": return runtime.stat({ ...value, signal });
      case "read": return runtime.read({ ...value, signal });
      case "probe": return runtime.probe({ ...value, signal });
      case "invalidate": await runtime.invalidate(value.supplierPublicKeyHex); return null;
      default: throw new Error("MSFile lane operation is invalid");
    }
  }
}
