// 启动库装配（细则 §二）：单文件事务、实例绑定登记、清理意图与中断恢复。
//
// 初始化顺序：复查无已提交 Key → 登记 prepared 绑定 → 按声明建插件库 →
// 单事务条件提交 Key 与 committed 绑定。prepared 记录不表示已初始化；
// 中断后只有 prepared 绑定与按公钥命名的空业务库，重导同公钥直接续用。
// 退出只条件删除 Key 与绑定，不写清理意图、不删业务库。重置先持久化清理
// 意图，失败不得开始删库；清理只作用于意图中的目标公钥。
import type { PluginDatabaseInstanceRecord } from "@keymaster/contracts";
import type {
  VaultFileTransaction,
  WalletObject,
  WalletVaultLifecycleStore,
} from "@keymaster/contracts/storage-internal";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import { BOOTSTRAP_DATABASE_NAME, validateStoragePublicKeyHex } from "@keymaster/contracts";
import {
  openBootstrapDatabase,
  deletePluginDatabase,
  type BootstrapDatabase,
  type BootstrapFileCondition,
} from "@keymaster/runtime/storage";
import { withPluginDatabaseLifecycleLock, type PluginDatabaseRegistry } from "./pluginDatabases.js";

function corrupt(message: string): StorageRuntimeError {
  return new StorageRuntimeError("storage_wallet_corrupt", message);
}

/** 从标准 KeyHold 字节解析公钥（仅作存储定位；Key 有效性由 Vault 解析校验）。 */
function parseKeyPublicKeyHex(bytes: Uint8Array): string {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    return validateStoragePublicKeyHex((parsed as { publicKeyHex?: unknown }).publicKeyHex as string);
  } catch {
    throw corrupt("Wallet Key public key is missing or invalid");
  }
}

function toWalletObject(record: { path: string; bytes: Uint8Array; revision: number; contentType?: string; updatedAt: number }): WalletObject {
  return {
    path: record.path,
    bytes: record.bytes,
    revision: record.revision,
    size: record.bytes.byteLength,
    lastModified: new Date(record.updatedAt).toISOString(),
    contentType: record.contentType,
  };
}

export interface BootstrapSqliteHooks {
  /** 确保该公钥共享 SQLite 库与全部域 Schema 就绪（新建/重建后、冷启动恢复时）。 */
  ensureForPublicKey(publicKeyHex: string): Promise<void>;
  /** 关闭并删除该公钥共享 SQLite 池；失败向上抛，不得谎报清理成功。 */
  deleteForPublicKey(publicKeyHex: string): Promise<void>;
}

export interface BootstrapEngineHooks {
  onBlocked?: () => void;
  sqlite?: BootstrapSqliteHooks;
}

export function createBootstrapEngine(registry: PluginDatabaseRegistry, hooks: BootstrapEngineHooks = {}) {
  let databasePromise: Promise<BootstrapDatabase> | undefined;
  const database = (): Promise<BootstrapDatabase> => databasePromise ??= openBootstrapDatabase({
    onBlocked: hooks.onBlocked,
  });

  function forgetDatabase(): void {
    databasePromise = undefined;
  }

  async function prepareCreate(publicKeyHex: string): Promise<void> {
    const boot = await database();
    const current = await boot.readKeyAndInstance();
    if (current.key) return; // 已有钱包：由 commitKey 的条件创建拒绝。
    // 登记 prepared 绑定（归属可证）；绝不删除其它公钥或本公钥既有业务库——
    // 退出后重导同公钥必须续用原数据，空库孤儿也只是按公钥命名、无害。
    await boot.putInstance({
      publicKeyHex,
      backend: "software",
      state: "prepared",
      pluginIds: registry.definitions.map((definition) => definition.pluginId),
      createdAt: Date.now(),
    });
    await registry.ensureForPublicKey(publicKeyHex);
    // 共享 SQLite 库同样须在 Key 提交前就绪；失败则本次创建不成立（不落半成品钱包）。
    await hooks.sqlite?.ensureForPublicKey(publicKeyHex);
  }

  async function commitFiles(
    files: { key: Uint8Array },
    keyCondition: BootstrapFileCondition,
  ) {
    const boot = await database();
    if (keyCondition.ifNoneMatch === true) {
      const publicKeyHex = parseKeyPublicKeyHex(files.key);
      await prepareCreate(publicKeyHex);
      const instance: PluginDatabaseInstanceRecord = {
        publicKeyHex,
        backend: "software",
        state: "committed",
        pluginIds: registry.definitions.map((definition) => definition.pluginId),
        createdAt: Date.now(),
      };
      const result = await boot.commitKey({ bytes: files.key, keyCondition, instance });
      return { keyRevision: result.keyRevision };
    }
    const current = await boot.readKeyAndInstance();
    if (!current.key || !current.instance || current.instance.record.state !== "committed") {
      throw corrupt("Wallet instance binding is missing");
    }
    if (parseKeyPublicKeyHex(files.key) !== current.instance.record.publicKeyHex) {
      throw corrupt("Wallet Key does not match the instance binding");
    }
    const result = await boot.commitKey({
      bytes: files.key,
      keyCondition,
      instance: current.instance.record,
      instanceCondition: { ifRevision: current.instance.revision },
    });
    return { keyRevision: result.keyRevision };
  }

  const fileTransaction: VaultFileTransaction = {
    async readBootstrapFiles() {
      const boot = await database();
      const { key, instance } = await boot.readKeyAndInstance();
      return {
        ...(key ? { key: toWalletObject(key) } : {}),
        ...(instance ? { instance: instance.record } : {}),
      };
    },
    async commit(files, key) {
      await withPluginDatabaseLifecycleLock(async () => {
        await commitFiles(files, key);
      });
      return {
        paths: ["key.json"],
        committedAt: new Date().toISOString(),
      };
    },
  };

  const lifecycle: Omit<WalletVaultLifecycleStore, "initializeKey"> = {
    async exitWallet(input) {
      // 只条件删除当前 Key 与已提交绑定；业务库、附属存储与磁盘原件不动。
      await withPluginDatabaseLifecycleLock(async () => {
        const boot = await database();
        await boot.deleteKeyAndInstance(input);
      });
    },
    async resetWallet(options) {
      const keepWallet = options?.keepWallet === true;
      let clearedAt = new Date().toISOString();
      await withPluginDatabaseLifecycleLock(async () => {
        const boot = await database();
        const { key, instance } = await boot.readKeyAndInstance();
        if (!key || !instance || instance.record.state !== "committed") {
          // 缺少可信公钥绑定：明确报告受阻，禁止扩大删除范围。
          throw corrupt("缺少可信公钥绑定，清理已阻断");
        }
        const publicKeyHex = validateStoragePublicKeyHex(instance.record.publicKeyHex);
        if (parseKeyPublicKeyHex(key.bytes) !== publicKeyHex) {
          throw corrupt("Wallet Key does not match the instance binding");
        }
        const pluginIds = [...new Set([
          ...(instance.record.pluginIds ?? []),
          ...registry.definitions.map((definition) => definition.pluginId),
        ])];
        // 清理意图持久化失败时不得开始删库：本行抛错即中止整个清理。
        await boot.putCleanupIntent({
          action: keepWallet ? "keep-wallet" : "delete-all",
          publicKeyHex,
          pluginIds,
          createdAt: Date.now(),
        });
        await registry.deleteForPublicKey(publicKeyHex, pluginIds);
        await hooks.sqlite?.deleteForPublicKey(publicKeyHex);
        if (keepWallet) {
          // Key 与绑定保留在启动库不删除；业务存储重建为空结构。
          await registry.ensureForPublicKey(publicKeyHex);
          await hooks.sqlite?.ensureForPublicKey(publicKeyHex);
          registry.closeAll();
          await boot.clearCleanupIntent();
        } else {
          registry.closeAll();
          boot.close();
          forgetDatabase();
          await deletePluginDatabase(BOOTSTRAP_DATABASE_NAME, { onBlocked: hooks.onBlocked });
        }
        clearedAt = new Date().toISOString();
      });
      return { clearedAt };
    },
  };

  /**
   * 冷启动恢复：清理意图未完成时先完成删库/重建，完成后才允许判定启动状态。
   * 意图读取失败必须向上抛（不得当作不存在继续正常冷启动）。
   */
  async function resumeCleanupIntent(): Promise<void> {
    await withPluginDatabaseLifecycleLock(async () => {
      const boot = await database();
      const intent = await boot.getCleanupIntent();
      if (!intent) return;
      let publicKeyHex: string;
      try {
        publicKeyHex = validateStoragePublicKeyHex(intent.publicKeyHex);
      } catch {
        throw corrupt("清理意图缺少可信公钥，恢复已阻断");
      }
      await registry.deleteForPublicKey(publicKeyHex, intent.pluginIds);
      await hooks.sqlite?.deleteForPublicKey(publicKeyHex);
      if (intent.action === "keep-wallet") {
        await registry.ensureForPublicKey(publicKeyHex);
        await hooks.sqlite?.ensureForPublicKey(publicKeyHex);
        registry.closeAll();
        await boot.clearCleanupIntent();
        return;
      }
      registry.closeAll();
      boot.close();
      forgetDatabase();
      await deletePluginDatabase(BOOTSTRAP_DATABASE_NAME, { onBlocked: hooks.onBlocked });
    });
  }

  async function persistence(): Promise<{ persisted: boolean; usageBytes?: number; quotaBytes?: number }> {
    try {
      const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
      if (!storage) return { persisted: false };
      const persisted = await storage.persisted();
      return { persisted };
    } catch {
      return { persisted: false };
    }
  }

  return {
    files: fileTransaction,
    lifecycle,
    database,
    resumeCleanupIntent,
    persistence,
    close: () => {
      void databasePromise?.then((boot) => boot.close()).catch(() => undefined);
      forgetDatabase();
    },
  };
}

export type BootstrapEngine = ReturnType<typeof createBootstrapEngine>;
