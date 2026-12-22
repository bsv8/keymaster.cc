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
import { BUILTIN_PLUGIN_DEFINITIONS } from "@keymaster/contracts";

export const PLUGIN_DATABASE_DEFINITIONS: readonly PluginDatabaseDefinition[] = Object.freeze([]);

const LIFECYCLE_LOCK_NAME = "keymaster.cc.plugin-database.lifecycle";

/** 测试域夹具（无钱包文件）使用的固定测试公钥，仅用于本机测试数据库隔离。 */
export const TEST_WALLET_PUBLIC_KEY_HEX = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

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
  readonly publicKeyHex: string;
  definitionFor(pluginId: string): PluginDatabaseDefinition;
  has(pluginId: string): boolean;
  /** 为当前公钥打开或升级全部已声明插件库（建库从版本零、升级逐版）。 */
  ensureForPublicKey(publicKeyHex: string): Promise<Map<string, PluginDatabaseConnection>>;
  /** 打开单个插件库（绑定时惰性）；公钥未就绪时抛错。 */
  open(pluginId: string): Promise<PluginDatabaseConnection>;
  /** 只切换当前公钥（不打开库）；公钥变化时关闭旧连接。 */
  setPublicKey(publicKeyHex: string): void;
  /** 已打开连接（同步）；未打开返回 undefined。 */
  connection(pluginId: string): PluginDatabaseConnection | undefined;
  requireConnection(pluginId: string): PluginDatabaseConnection;
  closeAll(): void;
  /** 关闭连接后精确逐库删除并等待实际结果；重复删除视为完成。 */
  deleteForPublicKey(publicKeyHex: string, pluginIds: readonly string[]): Promise<void>;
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

  let publicKeyHex = "";
  const connections = new Map<string, PluginDatabaseConnection>();
  const opening = new Map<string, Promise<PluginDatabaseConnection>>();

  function definitionFor(pluginId: string): PluginDatabaseDefinition {
    const definition = byId.get(pluginId);
    if (!definition) throw new Error(`No plugin database definition for ${pluginId}`);
    return definition;
  }

  async function openOne(pluginId: string, forPublicKey: string): Promise<PluginDatabaseConnection> {
    const cached = connections.get(pluginId);
    if (cached && !cached.isClosed() && publicKeyHex === forPublicKey) return cached;
    const pending = opening.get(pluginId);
    if (pending && publicKeyHex === forPublicKey) return pending;
    const definition = definitionFor(pluginId);
    const name = pluginDatabaseName(forPublicKey, pluginId);
    const promise = openPluginDatabase(name, definition, {
      onBlocked: () => hooks.onBlocked?.(pluginId),
      onVersionChange: () => {
        if (connections.get(pluginId)?.database === undefined) return;
        const current = connections.get(pluginId);
        if (current && current.name === name) connections.delete(pluginId);
      },
    }).then((connection) => {
      const wrapped = hooks.wrapConnection ? hooks.wrapConnection(connection, pluginId) : connection;
      if (publicKeyHex === forPublicKey) connections.set(pluginId, wrapped);
      return wrapped;
    }).finally(() => {
      if (opening.get(pluginId) === promise) opening.delete(pluginId);
    });
    opening.set(pluginId, promise);
    return promise;
  }

  return {
    definitions: PLUGIN_DATABASE_DEFINITIONS,
    get publicKeyHex() { return publicKeyHex; },
    definitionFor,
    has: (pluginId) => byId.has(pluginId),
    async ensureForPublicKey(nextPublicKey) {
      if (publicKeyHex && publicKeyHex !== nextPublicKey) {
        for (const connection of connections.values()) connection.close();
        connections.clear();
        opening.clear();
      }
      publicKeyHex = nextPublicKey;
      const opened = new Map<string, PluginDatabaseConnection>();
      for (const pluginId of byId.keys()) {
        opened.set(pluginId, await openOne(pluginId, nextPublicKey));
      }
      return opened;
    },
    async open(pluginId) {
      if (!publicKeyHex) throw new Error("Plugin database publicKeyHex is not ready");
      return openOne(pluginId, publicKeyHex);
    },
    setPublicKey(nextPublicKey) {
      if (publicKeyHex === nextPublicKey) return;
      for (const connection of connections.values()) connection.close();
      connections.clear();
      opening.clear();
      publicKeyHex = nextPublicKey;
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
      publicKeyHex = "";
    },
    async deleteForPublicKey(targetPublicKey, pluginIds) {
      for (const pluginId of pluginIds) {
        const connection = connections.get(pluginId);
        if (connection && publicKeyHex === targetPublicKey) {
          connection.close();
          connections.delete(pluginId);
        }
      }
      for (const pluginId of pluginIds) {
        const name = pluginDatabaseName(targetPublicKey, pluginId);
        await deletePluginDatabase(name, { onBlocked: () => hooks.onBlocked?.(pluginId) });
      }
      if (publicKeyHex === targetPublicKey) publicKeyHex = "";
    },
  };
}
