import { defineWorkerRequestRoute } from "@keymaster/contracts";
import { executeWorkerUnlock } from "./coordinator.js";
import type { RunGeneration, CoordinatorResponse, CoordinatorCryptoOperation, CoordinatorVaultOperation } from "@keymaster/contracts";
import type { KeyIdentity } from "@keymaster/contracts";
import { executeWalletControl, executeVaultOperation as executeOwnedVaultOperation } from "./coordinator.js";
import type { CoordinatorVaultStatus, CoordinatorClientRequest, VaultWorkerWalletControl } from "@keymaster/contracts";
import type { createVaultWorkerKeys } from "./workerKeys.js";
import type { createVaultWalletWorker } from "./workerWallet.js";
export interface VaultWorkerOperationsPorts {
  keys: ReturnType<typeof createVaultWorkerKeys>;
  wallet: ReturnType<typeof createVaultWalletWorker>;
  session(): Readonly<{ vaultStatus: CoordinatorVaultStatus; runGeneration: string; storagePublicKeyHex: string; activePublicKeyHex?: string }>;
  commit(patch: Partial<ReturnType<VaultWorkerOperationsPorts["session"]>>): void;
  revealScreen(password: string): Promise<void>;
  beforeActivate(): Promise<void>;
  peerRevoked(peerId: string): boolean;
  publishWallet(): void;
  publishSession(cause: "unlock" | "lock" | "change-password" | "reset-wallet" | "exit-wallet"): void;
  clearActivationCredential(): void;
  storage: {
    persistence: VaultWorkerWalletControl["persistence"];
    cancelRequests(): void; failure(error: unknown): void; errorResponse(requestId: string, error: unknown): CoordinatorResponse; changed(): void; discardBinding(): void
  };
  binding: { complete(cause?: "initialize" | "unlock"): Promise<void> };
  io: {
    run<T>(kind: "read" | "write", signal: AbortSignal | undefined, execute: () => Promise<T>, options: { auditOperation: "vault.operation" | "vault.unlock" | "service.crypto.sign"; allowLocalLock?: boolean; allowLocalOwnerTransition?: boolean; walletMigration?: boolean; durableLease?: boolean }): Promise<T>
  };
}
/** Vault 仓库操作归插件；公共层仅提交会话与提供 I/O 栅栏。无硬件、无迁移、无审批。 */
export function createVaultWorkerOperations(ports: VaultWorkerOperationsPorts) {
  function clearVaultOperationSecrets(operation: CoordinatorVaultOperation): void {
    switch (operation.type) {
      case "verifyPassword":
        operation.password = "";
        return;
      case "changePassword":
        operation.oldPassword = "";
        operation.newPassword = "";
        return;
      case "sealLocalSecret":
        operation.plaintext.fill(0);
        return;
      default:
        return;
    }
  }

  async function handleUnlock(
    requestId: string,
    request: { kind: "unlock"; password: string; expectedRunGeneration: RunGeneration }
  ): Promise<CoordinatorResponse> {
    try {
      return await ports.io.run(
        "write",
        undefined,
        () => handleUnlockUnsafe(requestId, request),
        { allowLocalLock: true, allowLocalOwnerTransition: true, auditOperation: "vault.unlock" },
      );
    } finally {
      request.password = "";
    }
  }

  async function handleUnlockUnsafe(requestId: string, request: { kind: "unlock"; password: string; expectedRunGeneration: RunGeneration }): Promise<CoordinatorResponse> {
    if (ports.session().vaultStatus !== "unlocked") await ports.beforeActivate();
    return executeWorkerUnlock(requestId, request, {
      session: () => ports.session(),
      revealScreen: ports.revealScreen,
      coldStart: async () => ports.wallet.storageColdStartState ?? await ports.wallet.walletLifecycle?.coldStart(),
      lifecycle: ports.wallet.requireWalletLifecycle,
      completeBinding: ports.binding.complete,
      storageFailed: ports.storage.failure,
      clearFailedSession: () => { ports.commit({ vaultStatus: "locked" }); ports.commit({ activePublicKeyHex: undefined }); ports.keys.dropActivePrivateKey(); },
      storageError: ports.storage.errorResponse,
    });
  }

  async function handleVaultOperation(requestId: string, request: { kind: "vault.operation"; operation: CoordinatorVaultOperation }): Promise<CoordinatorResponse> {
    try {
      const ioKind = vaultOperationIoKind(request.operation);
      const result = await ports.io.run(
        ioKind,
        undefined,
        () => executeVaultOperation(request.operation),
        {
          allowLocalLock: true,
          allowLocalOwnerTransition: true,
          auditOperation: "vault.operation",
          durableLease: ioKind === "write",
        },
      );
      return { requestId, runGeneration: ports.session().runGeneration, ack: { status: "ok" }, operationResult: result };
    } catch (err) {
      ports.storage.failure(err);
      return ports.storage.errorResponse(requestId, err);
    } finally {
      clearVaultOperationSecrets(request.operation);
    }
  }

  function vaultOperationIoKind(operation: CoordinatorVaultOperation): "read" | "write" {
    switch (operation.type) {
      case "verifyPassword":
      case "exportKeyHold":
      case "getCurrentKey":
        return "read";
      default:
        return "write";
    }
  }

  function currentKeySummary(): KeyIdentity | undefined {
    return ports.keys.coordinatorActiveKeySummary();
  }

  function adoptUnlockedKey(input: {
    identity: import("@keymaster/contracts").KeyIdentity;
    privateKeyBytes: Uint8Array;
    publicKeyHex: string;
    runGeneration: string;
  }): void {
    ports.storage.cancelRequests();
    ports.commit({ runGeneration: input.runGeneration });
    ports.commit({ storagePublicKeyHex: input.publicKeyHex });
    ports.commit({ vaultStatus: "unlocked" });
    ports.commit({ activePublicKeyHex: input.publicKeyHex });
    ports.keys.replaceActivePrivateKey(input.privateKeyBytes);
    ports.keys.setCoordinatorActiveKeySummary(input.identity);
    ports.publishWallet();
    ports.clearActivationCredential();
  }

  async function executeVaultOperation(operation: CoordinatorVaultOperation): Promise<unknown> {
    const epoch = ports.session().runGeneration;
    const owner = ports.session().activePublicKeyHex;
    return executeOwnedVaultOperation(operation, {
      lifecycle: ports.wallet.requireWalletLifecycle,
      currentKey: currentKeySummary,
      passwordChanged: () => {
        ports.storage.changed();
        ports.publishSession("change-password");
      },
      renamed: (label) => {
        const summary = ports.keys.coordinatorActiveKeySummary();
        if (summary) ports.keys.setCoordinatorActiveKeySummary({ ...summary, label });
      },
      assertSecretSession: () => {
        if (ports.session().vaultStatus !== "unlocked" || ports.session().runGeneration !== epoch || ports.session().activePublicKeyHex !== owner) throw new Error("Vault secret session is unavailable");
      },
      deriveLocalSecretKey: (scope) => ports.keys.vaultKeySession.deriveLocalSecretKey(scope),
    });
  }

  async function handleCrypto(
    requestId: string,
    request: { kind: "crypto"; operation: CoordinatorCryptoOperation; expectedRunGeneration: RunGeneration }
  ): Promise<CoordinatorResponse> {
    if (ports.session().vaultStatus !== "unlocked") {
      return {
        requestId,
        runGeneration: ports.session().runGeneration,
        ack: { status: "blocked", reason: { key: "background.blocked.unlock", fallback: "Vault is locked" } },
      };
    }

    if (request.expectedRunGeneration !== ports.session().runGeneration) {
      return {
        requestId,
        runGeneration: ports.session().runGeneration,
        ack: { status: "stale-epoch" },
      };
    }

    if (!ports.keys.hasActiveWalletCrypto()) {
      return {
        requestId,
        runGeneration: ports.session().runGeneration,
        ack: { status: "blocked", reason: { key: "background.blocked.noActiveKey", fallback: "No active key" } },
      };
    }

    try {
      const result = await ports.io.run(
        "write",
        undefined,
        () => ports.keys.executeActiveWalletCrypto(request.operation),
        {
          auditOperation: "service.crypto.sign",
          durableLease: false,
        },
      );

      if (request.expectedRunGeneration !== ports.session().runGeneration || ports.session().vaultStatus !== "unlocked" || !ports.keys.hasActiveWalletCrypto()) {
        return {
          requestId,
          runGeneration: ports.session().runGeneration,
          ack: { status: "stale-epoch" },
        };
      }

      return {
        requestId,
        runGeneration: ports.session().runGeneration,
        ack: { status: "ok" },
        cryptoResult: result,
      };
    } catch (err) {
      return {
        requestId,
        runGeneration: ports.session().runGeneration,
        ack: { status: "error", message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  const walletControl: VaultWorkerWalletControl = {
    coldStart: () => ports.wallet.requireWalletLifecycle().coldStart(),
    persistence: ports.storage.persistence,
    async execute(control) {
      if (control.type === "initialize") return ports.wallet.initializeWallet(control.plan);
      if (control.type === "status" || control.type === "summary" || control.type === "cold-start") throw new Error("Storage projection is not a Vault command");
      const { executeWalletControl } = await import("./coordinator.js");
      return executeWalletControl(control, {
        lifecycle: ports.wallet.requireWalletLifecycle(),
        reset() {
          ports.storage.discardBinding();
          ports.commit({ vaultStatus: "uninitialized" });
          ports.commit({ storagePublicKeyHex: "" });
          ports.commit({ activePublicKeyHex: undefined });
          ports.wallet.storageColdStartState = { state: "uninitialized" };
          ports.keys.setCoordinatorActiveKeySummary(undefined);
          ports.keys.dropActivePrivateKey();
          ports.storage.changed();
          ports.publishSession("reset-wallet");
        },
        exit() {
          // 退出已由宿主终止当前运行并换代；这里只同步未初始化投影。业务
          // 存储与绑定句柄不删除（重新导入同身份后按新运行续用）。
          ports.storage.discardBinding();
          ports.commit({ vaultStatus: "uninitialized" });
          ports.commit({ storagePublicKeyHex: "" });
          ports.commit({ activePublicKeyHex: undefined });
          ports.wallet.storageColdStartState = { state: "uninitialized" };
          ports.keys.setCoordinatorActiveKeySummary(undefined);
          ports.keys.dropActivePrivateKey();
          ports.storage.changed();
          ports.publishSession("exit-wallet");
        },
      });
    },
  };
  const route = defineWorkerRequestRoute<Extract<CoordinatorClientRequest, { kind: "unlock" | "vault.operation" | "crypto" }>>({
    kinds: ["unlock", "vault.operation", "crypto"],
    policy(request) {
      return {
        scheduling: request.kind === "vault.operation" && ["getCurrentKey"].includes(request.operation.type) ? "parallel" : "serial",
        validateEpoch: true,
      };
    },
    async execute(request, call) {
      if (request.kind === "unlock") return handleUnlock(call.requestId, request);
      if (request.kind === "crypto") return handleCrypto(call.requestId, request);
      return handleVaultOperation(call.requestId, request);
    },
  });
  return { route, walletControl, handleUnlock, handleUnlockUnsafe, handleVaultOperation, vaultOperationIoKind, currentKeySummary, adoptUnlockedKey, executeVaultOperation, handleCrypto, clearVaultOperationSecrets };
}
