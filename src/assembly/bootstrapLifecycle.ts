// 启动库装配（细则 §二）：双文件事务、实例归属登记、清理意图与中断恢复。
//
// 初始化顺序：复查无已提交 Key → 登记归属 → 按声明建插件库 → 原子提交双文件。
// 中断后：双文件提交前无可用钱包，只回收归属记录可证的孤库；清理意图未完成
// 时冷启动先继续删库/重建，不开放旧钱包。意图持久化失败不得开始删库。
import type {
  VaultFileTransaction,
  WalletObject,
  WalletVaultLifecycleStore,
} from "@keymaster/contracts/storage-internal";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";
import { BOOTSTRAP_DATABASE_NAME, pluginDatabaseName } from "@keymaster/contracts";
import {
  openBootstrapDatabase,
  deletePluginDatabase,
  type BootstrapDatabase,
  type BootstrapFileCondition,
} from "@keymaster/runtime/storage";
import { withPluginDatabaseLifecycleLock, type PluginDatabaseRegistry } from "./pluginDatabases.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function corrupt(message: string): StorageRuntimeError {
  return new StorageRuntimeError("storage_wallet_corrupt", message);
}

function parseWalletGeneration(networkBytes: Uint8Array | undefined): string | undefined {
  if (!networkBytes) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(networkBytes));
    if (!parsed || typeof parsed !== "object") return undefined;
    const generation = (parsed as { walletGeneration?: unknown }).walletGeneration;
    return typeof generation === "string" && UUID_PATTERN.test(generation) ? generation : undefined;
  } catch {
    return undefined;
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
  /** 确保该代次共享 SQLite 库与全部域 Schema 就绪（新建/重建后、冷启动恢复时）。 */
  ensureGeneration(generation: string): Promise<void>;
  /** 关闭并删除该代次共享 SQLite 池；失败向上抛，不得谎报清理成功。 */
  deleteGeneration(generation: string): Promise<void>;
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

  async function prepareCreate(networkBytes: Uint8Array): Promise<void> {
    const boot = await database();
    const files = await boot.readFiles();
    if (files.key || files.network) return; // 已有钱包：由 commitFiles 的条件创建拒绝。
    const generation = parseWalletGeneration(networkBytes);
    if (!generation) throw corrupt("Wallet generation is missing or invalid");
    const previous = await boot.getInstance().catch(() => undefined);
    if (previous) {
      // 只回收归属记录能证明属于本次未提交创建的库（精确命名空间+代次+登记 ID）。
      for (const pluginId of previous.pluginIds) {
        await deletePluginDatabase(pluginDatabaseName(previous.walletGeneration, pluginId), { onBlocked: hooks.onBlocked });
      }
    }
    await boot.putInstance({
      walletGeneration: generation,
      pluginIds: registry.definitions.map((definition) => definition.pluginId),
      createdAt: Date.now(),
    });
    await registry.ensureForGeneration(generation);
    // 共享 SQLite 库同样须在双文件提交前就绪；失败则本次创建不成立（不落半成品钱包）。
    await hooks.sqlite?.ensureGeneration(generation);
  }

  async function commitFiles(
    files: { key: Uint8Array; network: Uint8Array },
    keyCondition: BootstrapFileCondition,
    networkCondition: BootstrapFileCondition,
  ) {
    const boot = await database();
    const isCreate = keyCondition.ifNoneMatch === true && networkCondition.ifNoneMatch === true;
    if (isCreate) await prepareCreate(files.network);
    const result = await boot.commitFiles(files, { key: keyCondition, network: networkCondition });
    return { keyRevision: result.keyRevision, networkRevision: result.networkRevision };
  }

  const fileTransaction: VaultFileTransaction = {
    async readBootstrapFiles() {
      const boot = await database();
      const files = await boot.readFiles();
      return {
        ...(files.key ? { key: toWalletObject(files.key) } : {}),
        ...(files.network ? { network: toWalletObject(files.network) } : {}),
      };
    },
    async commit(files, key, network) {
      await withPluginDatabaseLifecycleLock(async () => {
        await commitFiles(files, key, network);
      });
      return {
        paths: ["key.json", "network.json"],
        committedAt: new Date().toISOString(),
      };
    },
  };

  const lifecycle: Omit<WalletVaultLifecycleStore, "initializeKey"> = {
    async resetWallet(options) {
      const keepWallet = options?.keepWallet === true;
      let clearedAt = new Date().toISOString();
      await withPluginDatabaseLifecycleLock(async () => {
        const boot = await database();
        const files = await boot.readFiles();
        const instance = await boot.getInstance().catch(() => undefined);
        const generation = parseWalletGeneration(files.network?.bytes) ?? instance?.walletGeneration;
        if (!generation || !UUID_PATTERN.test(generation)) {
          // 缺少可信代次：明确报告受阻，禁止扩大删除范围。
          throw corrupt("缺少可信钱包代次，清理已阻断");
        }
        const pluginIds = [...new Set([
          ...(instance?.pluginIds ?? []),
          ...registry.definitions.map((definition) => definition.pluginId),
        ])];
        // 清理意图持久化失败时不得开始删库：本行抛错即中止整个清理。
        await boot.putCleanupIntent({
          action: keepWallet ? "keep-wallet" : "delete-all",
          walletGeneration: generation,
          pluginIds,
          createdAt: Date.now(),
        });
        await registry.deleteForGeneration(generation, pluginIds);
        await hooks.sqlite?.deleteGeneration(generation);
        if (keepWallet) {
          // 双文件原文保留在启动库不删除；插件库全量重建为空结构。
          await registry.ensureForGeneration(generation);
          await hooks.sqlite?.ensureGeneration(generation);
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
      return { walletGeneration: "", clearedAt };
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
      if (!UUID_PATTERN.test(intent.walletGeneration)) {
        throw corrupt("清理意图缺少可信钱包代次，恢复已阻断");
      }
      await registry.deleteForGeneration(intent.walletGeneration, intent.pluginIds);
      await hooks.sqlite?.deleteGeneration(intent.walletGeneration);
      if (intent.action === "keep-wallet") {
        await registry.ensureForGeneration(intent.walletGeneration);
        await hooks.sqlite?.ensureGeneration(intent.walletGeneration);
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
