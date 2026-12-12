import type { BinaryField, BorrowedModuleFileStore, MsFileBitfsDemandSnapshot, MsFileConnectFiles, BitfsConnectService } from "@keymaster/contracts";
import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import { createBrowserMsFileSeedSource } from "./msfileBucketService.js";
import { inspectLocalMsFileSeed, MsFileSeedStoreError, readLocalMsFileRange, readMsFileSeed, storeMsFileSeed } from "./storage/msfileSeedStore.js";
import type { MsFileP2pLaneOperation } from "./executorTransport.js";

function binary(bytes: Uint8Array, mime?: string): BinaryField {
  return { $type: "binary", bytes: Uint8Array.from(bytes).buffer, mime };
}

export function createMsFileConnectFiles(store: BorrowedModuleFileStore, lifetime: AbortSignal): MsFileConnectFiles {
  const bind = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime]) : lifetime;
  const listeners = new Set<(seedHashHex: string) => void>();
  lifetime.addEventListener("abort", () => listeners.clear(), { once: true });
  return {
    subscribeStored(listener) {
      lifetime.throwIfAborted();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async importFile(input, signal) {
      const source = createBrowserMsFileSeedSource(new File([input.content.bytes], input.fileName, { type: input.content.mime }));
      const { meta } = await storeMsFileSeed({ store, source, signal: bind(signal) });
      for (const listener of listeners) listener(meta.seedHashHex);
      return { seedHashHex: meta.seedHashHex };
    },
    async hasLocal(seedHashHex, signal) {
      return Boolean(await inspectLocalMsFileSeed({ store, seedHashHex, signal: bind(signal) }));
    },
    async readRange(seedHashHex, _taskId, offset, length, signal) {
      const result = await readLocalMsFileRange({ store, seedHashHex, offset, length, signal: bind(signal) });
      if (!result) return {};
      const { fileSizeBytes, mediaType, bytes } = result;
      return { fileSizeBytes, mediaType, ...(bytes ? { content: binary(bytes) } : {}) };
    },
    async readLocal(seedHashHex, signal) {
      try {
        const { seedBytes, parts, meta } = await readMsFileSeed({ store, seedHashHex, signal: bind(signal) });
        const content = new Uint8Array(Number(meta.fileSizeBytes));
        let offset = 0;
        for (const part of parts) {
          content.set(part, offset);
          offset += part.length;
        }
        return { seed: binary(seedBytes), content: binary(content, meta.mediaType) };
      } catch (error) {
        if (error instanceof MsFileSeedStoreError && ["missing-meta", "missing-seed", "missing-block"].includes(error.code)) return undefined;
        throw error;
      }
    },
  };
}

export function createBitfsConnectOperations(
  bridge: WindowP2pExecutorBridge,
  sellerReady: () => boolean,
  lifetime: AbortSignal,
): Omit<BitfsConnectService, "stream" | "getBuyerSettings"> {
  const bind = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime]) : lifetime;
  const request = (operation: MsFileP2pLaneOperation, signal?: AbortSignal) => bridge.request({ type: "lane", laneId: "bitfs", operation }, bind(signal));
  const buyer = (operation: MsFileP2pLaneOperation, signal?: AbortSignal) =>
    request(operation, signal) as Promise<MsFileBitfsDemandSnapshot>;
  return {
    sellerStatus: () => { lifetime.throwIfAborted(); return { ready: sellerReady() }; },
    async readRange(seedHashHex, taskId, offset, length, signal) {
      if (!taskId) return {};
      const range = await request({ type: "bitfs-connect-range", seedHashHex, taskId, offset, length }, signal) as {
        fileSizeBytes?: number; mediaType?: string; content?: Uint8Array;
      };
      return { fileSizeBytes: range.fileSizeBytes, mediaType: range.mediaType, ...(range.content ? { content: binary(range.content) } : {}) };
    },
    discover: (seedHashHex, signal, manualPurchase) => buyer({ type: "bitfs-connect-buyer", action: "discover", seedHashHex, manualPurchase }, signal),
    snapshot: (seedHashHex, signal, taskId) => buyer({ type: "bitfs-connect-buyer", action: "snapshot", seedHashHex, taskId }, signal),
    purchase: (seedHashHex, quote, signal, maxFullBlockPriceSatoshis) =>
      buyer({ type: "bitfs-connect-buyer", action: "purchase", seedHashHex,
        sessionId: quote.sessionId, maxFullBlockPriceSatoshis: maxFullBlockPriceSatoshis ?? quote.fullBlockPriceSatoshis,
        requireNew: maxFullBlockPriceSatoshis !== undefined }, signal),
    async setDownloadPrice(seedHashHex, taskId, maxFullBlockPriceSatoshis, signal) {
      await request({ type: "bitfs-connect-price", seedHashHex, taskId, maxFullBlockPriceSatoshis }, signal);
    },
  };
}
