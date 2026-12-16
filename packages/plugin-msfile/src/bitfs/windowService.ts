export { BITFS_WINDOW_CAPABILITY } from "@keymaster/contracts";
export type { BitfsWindowService } from "@keymaster/contracts";
import type {
  BitfsSettingsSnapshot, BitfsWindowService, CoordinatorBitfsControl, MsFileArbitrationConnectionStatus,
  MsFileArbitrationTask, MsFileBitfsBuyerSettings, MsFileCoordinatorControl,
} from "@keymaster/contracts";
import type { BitfsBuyerWindowRuntime } from "./buyerWindowRuntime.js";

export function createBitfsWindowSettings(coordinator: MsFileCoordinatorControl, lifetime: AbortSignal) {
  async function control<T>(operation: CoordinatorBitfsControl, signal?: AbortSignal): Promise<T> {
    lifetime.throwIfAborted();
    const result = await coordinator.msfileControl(operation, signal ? AbortSignal.any([signal, lifetime]) : lifetime);
    lifetime.throwIfAborted();
    if (result.status !== "ok") throw new Error("message" in result ? result.message : "BitFS is unavailable");
    return result.value as T;
  }
  return {
    getSettingsSnapshot: () => control<BitfsSettingsSnapshot>({ type: "bitfs.settings.get" }),
    updateSellerSettings: (input: Partial<BitfsSettingsSnapshot["sellerSettings"]>) =>
      control<void>({ type: "bitfs.settings.seller.update", input }),
    resetSellerSettings: (keys?: (keyof BitfsSettingsSnapshot["sellerSettings"])[]) =>
      control<void>({ type: "bitfs.settings.seller.reset", keys }),
    getBitfsBuyerSettings: () => control<MsFileBitfsBuyerSettings>({ type: "bitfs.settings.buyer.get" }),
    updateBitfsBuyerSettings: (input: Partial<MsFileBitfsBuyerSettings>) =>
      control<void>({ type: "bitfs.settings.buyer.update", input }),
    resetBitfsBuyerSettings: (keys?: (keyof MsFileBitfsBuyerSettings)[]) =>
      control<void>({ type: "bitfs.settings.buyer.reset", keys }),
    testArbitrationService: ({ publicKeyHex, address }: { publicKeyHex: string; address: string }, signal?: AbortSignal) =>
      control<MsFileArbitrationConnectionStatus>({ type: "bitfs.arbitration.test", publicKeyHex, address }, signal),
    listBitfsArbitrations: () => control<MsFileArbitrationTask[]>({ type: "bitfs.arbitration.list" }),
    operateBitfsArbitration: (sessionId: string, action: "submit" | "retrieve" | "check") =>
      control<void>({ type: "bitfs.arbitration.operate", sessionId, action }),
  };
}

export function createBitfsWindowService(
  settings: ReturnType<typeof createBitfsWindowSettings>, buyer: BitfsBuyerWindowRuntime, signal: AbortSignal,
): BitfsWindowService {
  function scoped<Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) {
    return async (...args: Args): Promise<Result> => {
      signal.throwIfAborted();
      const result = await run(...args);
      signal.throwIfAborted();
      return result;
    };
  }
  return Object.freeze({
    ...settings,
    publishBitfsDemand: scoped((seed: string) => buyer.publishBitfsDemand(seed)),
    resumeBitfsDownload: scoped(buyer.resumeBitfsDownload),
    getBitfsDemand: scoped((seed: string) => buyer.getBitfsDemand(seed)),
    startBitfsPurchase: scoped((seed: string, sessionId: string, price?: string) => buyer.startBitfsPurchase(seed, sessionId, price)),
    cancelBitfsPurchase: scoped((seed: string, _sessionId: string) => buyer.cancelBitfsPurchase(seed)),
    cancelBitfsDemand: scoped(buyer.cancelBitfsDemand),
    setDownloadPrice: scoped((seed: string, taskId: string, price: string) => buyer.setDownloadPrice(seed, taskId, price, signal)),
  });
}
