import { WALLET_KEYHOLD_PATH, WALLET_NETWORK_PATH } from "@keymaster/contracts";
import type { VaultFileTransaction, WalletStore, WalletVaultLifecycleStore } from "@keymaster/contracts/storage-internal";
import { createIndexedDbWalletStore } from "./indexedDbWalletStore.js";
import { createWalletStoreActivity } from "./walletStoreActivity.js";


/** 每个 Coordinator 共用一个惰性打开的引擎。Vault 只拿固定文件事务，无法指定路径。 */
export function createWalletEngine(changed: () => void) {
  const activity = createWalletStoreActivity(changed);
  let store: WalletStore | undefined;
  const open = () => store ??= activity.wrap(createIndexedDbWalletStore());
  const files: VaultFileTransaction = {
    readBootstrapFiles: () => open().readBootstrapFiles(),
    commit: (files, key, network) => open().batch({
      operations: [
        { type: "put", path: WALLET_KEYHOLD_PATH, bytes: files.key, contentType: "application/json" },
        { type: "put", path: WALLET_NETWORK_PATH, bytes: files.network, contentType: "application/json" },
      ],
      conditions: [
        { ...key, path: WALLET_KEYHOLD_PATH },
        { ...network, path: WALLET_NETWORK_PATH },
      ],
    }),
  };
  const lifecycle: Omit<WalletVaultLifecycleStore, "initializeKey"> = {
    cleanupLegacyMarkers: () => open().cleanupLegacyMarkers?.() ?? Promise.resolve(),
    resetWallet: options => open().resetWallet(options),
  };
  return {
    files, lifecycle, snapshot: activity.snapshot,
    current: () => store,
    persistence: async () => await store?.persistence() ?? { persisted: false },
  };
}
