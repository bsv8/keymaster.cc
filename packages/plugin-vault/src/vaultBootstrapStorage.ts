import type { VaultFileTransaction, WalletVaultFiles, WalletVaultKeyStore, WalletVaultLifecycleStore, WalletWriteCondition } from "@keymaster/contracts/storage-internal";
import { WALLET_KEYHOLD_PATH } from "@keymaster/contracts";

/** Only these two fixed root files are available before identity binding. */
export function createVaultBootstrapStorage(store: VaultFileTransaction, lifecycle: Omit<WalletVaultLifecycleStore, "initializeKey">): { keys: WalletVaultKeyStore; lifecycle: WalletVaultLifecycleStore } {
  async function write(files: WalletVaultFiles, condition: WalletWriteCondition) {
    const before = await store.readBootstrapFiles();
    const result = await store.commit(files,
      condition.ifNoneMatch ? { ifNoneMatch: true } : { ifRevision: condition.ifRevision ?? before.key?.revision ?? 0 },
      condition.ifNoneMatch ? { ifNoneMatch: true } : { ifRevision: before.network?.revision ?? 0 },
    );
    return { path: WALLET_KEYHOLD_PATH, size: files.key.byteLength, revision: (before.key?.revision ?? 0) + 1, lastModified: result.committedAt, contentType: "application/json" };
  }
  return Object.freeze({
    keys: Object.freeze({ readBootstrapFiles: store.readBootstrapFiles, writeKey: write }),
    lifecycle: Object.freeze({
      ...lifecycle,
      async initializeKey(files: WalletVaultFiles) { await write(files, { ifNoneMatch: true }); },
    }),
  });
}
