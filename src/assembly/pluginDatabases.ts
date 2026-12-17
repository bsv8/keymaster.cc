// 插件数据库收集、校验与统一调度（细则 §一）。
//
// 每个持久化插件在自身源码中导出一份数据库定义；本装配从发行目录收集
// 全部声明并核对：拒绝重复、错属（不在发行目录）或未知版本。无声明的
// 插件不创建空库。数据库建立不依赖解锁后的页面、联网或业务服务启动。
// 同源独占锁串行化创建、升级与清理（锁只解决并发，不代替崩溃恢复）。
import type {
  PluginDatabaseConnection,
  PluginDatabaseDefinition,
} from "@keymaster/contracts";
import { pluginDatabaseName } from "@keymaster/contracts";
import { openPluginDatabase, deletePluginDatabase, validatePluginDatabaseDefinition } from "@keymaster/runtime/storage";
import { settingsDatabaseDefinition } from "@keymaster/plugin-settings";
import { satSubscriptionDatabaseDefinition } from "@keymaster/plugin-sat-subscription/coordinator";
import { appsDatabaseDefinition } from "@keymaster/plugin-market/database";
import { protocolDatabaseDefinition } from "@keymaster/plugin-connect/coordinator";
import { aiDatabaseDefinition } from "@keymaster/plugin-ai/database";
import { p2pkhDatabaseDefinition } from "@keymaster/plugin-p2pkh/coordinator";
import { msfileDatabaseDefinition, bitfsDatabaseDefinition } from "@keymaster/plugin-msfile/coordinator";
import { vaultDatabaseDefinition } from "@keymaster/plugin-vault/coordinator";
import { BUILTIN_PLUGIN_DEFINITIONS } from "@keymaster/contracts";

export const PLUGIN_DATABASE_DEFINITIONS: readonly PluginDatabaseDefinition[] = Object.freeze([
  settingsDatabaseDefinition,
  satSubscriptionDatabaseDefinition,
  appsDatabaseDefinition,
  protocolDatabaseDefinition,
  aiDatabaseDefinition,
  p2pkhDatabaseDefinition,
  msfileDatabaseDefinition,
  bitfsDatabaseDefinition,
  vaultDatabaseDefinition,
]);

const LIFECYCLE_LOCK_NAME = "keymaster.cc.plugin-database.lifecycle";

/** 测试域夹具（无钱包文件）使用的固定代次，仅用于本机测试数据库隔离。 */
export const TEST_WALLET_GENERATION = "00000000-0000-4000-8000-000000000001";

/** 独占生命周期操作：创建、升级、清理全程串行。无 Web Locks 时仅本地串行。 */
export async function withPluginDatabaseLifecycleLock<T>(operation: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return operation();
  return locks.request(LIFECYCLE_LOCK_NAME, { mode: "exclusive" }, operation);
}

export interface PluginDatabaseRegistryHooks {
  onBlocked?: (pluginId: string) => void;
  /** 包装一次写事务到最终 I/O 租约的钩子（Coordinator 侧）；返回原连接不变。 */
  wrapConnection?: (connection: PluginDatabaseConnection, pluginId: string) => PluginDatabaseConnection;
}

export interface PluginDatabaseRegistry {
  readonly definitions: readonly PluginDatabaseDefinition[];
  readonly generation: string;
  definitionFor(pluginId: string): PluginDatabaseDefinition;
  has(pluginId: string): boolean;
  /** 为当前代次打开或升级全部已声明插件库（建库从版本零、升级逐版）。 */
  ensureForGeneration(generation: string): Promise<Map<string, PluginDatabaseConnection>>;
  /** 打开单个插件库（绑定时惰性）；代次未就绪时抛错。 */
  open(pluginId: string): Promise<PluginDatabaseConnection>;
  /** 只切换当前代次（不打开库）；代次变化时关闭旧代次连接。 */
  setGeneration(generation: string): void;
  /** 已打开连接（同步）；未打开返回 undefined。 */
  connection(pluginId: string): PluginDatabaseConnection | undefined;
  requireConnection(pluginId: string): PluginDatabaseConnection;
  closeAll(): void;
  /** 关闭连接后精确逐库删除并等待实际结果；重复删除视为完成。 */
  deleteForGeneration(generation: string, pluginIds: readonly string[]): Promise<void>;
}

export function createPluginDatabaseRegistry(hooks: PluginDatabaseRegistryHooks = {}): PluginDatabaseRegistry {
  // 用 contracts 内置产品目录核对（不引页面 catalog，避免窗口图进入 Worker）。
  const catalogIds = new Set<string>(BUILTIN_PLUGIN_DEFINITIONS.map((plugin) => plugin.id));
  const byId = new Map<string, PluginDatabaseDefinition>();
  for (const definition of PLUGIN_DATABASE_DEFINITIONS) {
    validatePluginDatabaseDefinition(definition);
    if (byId.has(definition.pluginId)) {
      throw new Error(`Duplicate plugin database definition: ${definition.pluginId}`);
    }
    if (!catalogIds.has(definition.pluginId)) {
      throw new Error(`Plugin database definition is not in the release catalog: ${definition.pluginId}`);
    }
    byId.set(definition.pluginId, definition);
  }

  let generation = "";
  const connections = new Map<string, PluginDatabaseConnection>();
  const opening = new Map<string, Promise<PluginDatabaseConnection>>();

  function definitionFor(pluginId: string): PluginDatabaseDefinition {
    const definition = byId.get(pluginId);
    if (!definition) throw new Error(`No plugin database definition for ${pluginId}`);
    return definition;
  }

  async function openOne(pluginId: string, forGeneration: string): Promise<PluginDatabaseConnection> {
    const cached = connections.get(pluginId);
    if (cached && !cached.isClosed() && generation === forGeneration) return cached;
    const pending = opening.get(pluginId);
    if (pending && generation === forGeneration) return pending;
    const definition = definitionFor(pluginId);
    const name = pluginDatabaseName(forGeneration, pluginId);
    const promise = openPluginDatabase(name, definition, {
      onBlocked: () => hooks.onBlocked?.(pluginId),
      onVersionChange: () => {
        if (connections.get(pluginId)?.database === undefined) return;
        const current = connections.get(pluginId);
        if (current && current.name === name) connections.delete(pluginId);
      },
    }).then((connection) => {
      const wrapped = hooks.wrapConnection ? hooks.wrapConnection(connection, pluginId) : connection;
      if (generation === forGeneration) connections.set(pluginId, wrapped);
      return wrapped;
    }).finally(() => {
      if (opening.get(pluginId) === promise) opening.delete(pluginId);
    });
    opening.set(pluginId, promise);
    return promise;
  }

  return {
    definitions: PLUGIN_DATABASE_DEFINITIONS,
    get generation() { return generation; },
    definitionFor,
    has: (pluginId) => byId.has(pluginId),
    async ensureForGeneration(nextGeneration) {
      if (generation && generation !== nextGeneration) {
        for (const connection of connections.values()) connection.close();
        connections.clear();
        opening.clear();
      }
      generation = nextGeneration;
      const opened = new Map<string, PluginDatabaseConnection>();
      for (const pluginId of byId.keys()) {
        opened.set(pluginId, await openOne(pluginId, nextGeneration));
      }
      return opened;
    },
    async open(pluginId) {
      if (!generation) throw new Error("Plugin database generation is not ready");
      return openOne(pluginId, generation);
    },
    setGeneration(nextGeneration) {
      if (generation === nextGeneration) return;
      for (const connection of connections.values()) connection.close();
      connections.clear();
      opening.clear();
      generation = nextGeneration;
    },
    connection(pluginId) {
      const connection = connections.get(pluginId);
      return connection && !connection.isClosed() ? connection : undefined;
    },
    requireConnection(pluginId) {
      const connection = connections.get(pluginId);
      if (!connection || connection.isClosed()) throw new Error(`Plugin database ${pluginId} is not open`);
      return connection;
    },
    closeAll() {
      for (const connection of connections.values()) connection.close();
      connections.clear();
      opening.clear();
      generation = "";
    },
    async deleteForGeneration(targetGeneration, pluginIds) {
      for (const pluginId of pluginIds) {
        const connection = connections.get(pluginId);
        if (connection && generation === targetGeneration) {
          connection.close();
          connections.delete(pluginId);
        }
      }
      for (const pluginId of pluginIds) {
        const name = pluginDatabaseName(targetGeneration, pluginId);
        await deletePluginDatabase(name, { onBlocked: () => hooks.onBlocked?.(pluginId) });
      }
      if (generation === targetGeneration) generation = "";
    },
  };
}
