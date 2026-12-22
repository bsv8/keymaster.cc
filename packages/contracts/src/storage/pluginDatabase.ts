// 插件数据库定义与连接契约（细则 §一）。
//
// 每个需要持久化的插件在自身源码中导出一份 PluginDatabaseDefinition：
// 稳定 pluginId、正整数版本、按旧版本建表或逐版升级的 upgrade、关闭连接时
// 的资源释放逻辑。装配代码收集全部声明并核对发行目录；无声明不创建空库。
// 数据库建立不依赖解锁后的页面、联网或业务服务启动。

/** 插件数据库定义。upgrade 只在升级事务内创建或删除表和索引。 */
export interface PluginDatabaseDefinition {
  readonly pluginId: string;
  readonly version: number;
  upgrade(db: IDBDatabase, transaction: IDBTransaction, oldVersion: number, newVersion: number): void;
  /** 连接关闭时的资源释放逻辑（可选）。 */
  onClose?(): void;
}

/**
 * 已打开的插件数据库连接。业务仓储持有本连接并在其上执行事务；
 * 不提供按库名、表名任意读写的通用 RPC，连接只能由装配按插件归属签发。
 */
export interface PluginDatabaseConnection {
  readonly name: string;
  readonly definition: PluginDatabaseDefinition;
  readonly database: IDBDatabase;
  isClosed(): boolean;
  close(): void;
  /**
   * 在固定 store 集合上执行一次事务：work 必须只等待本事务内的请求，
   * 网络、签名、加解密与大文件计算放在事务外。等待 transaction complete
   * 才返回成功；异常中止整笔事务。
   */
  run<T>(storeNames: readonly string[], mode: IDBTransactionMode, work: (transaction: IDBTransaction) => T | Promise<T>): Promise<T>;
}

/**
 * 启动库名称（v2 硬切命名空间）。旧库 `keymaster.cc.bootstrap` 原样保留、
 * 不读不删；新命名空间不含构建号、日期、运行代次或导入 UUID。
 */
export const BOOTSTRAP_DATABASE_NAME = "keymaster.cc.bootstrap.v2";

const STORAGE_PUBLIC_KEY_PATTERN = /^(02|03)[0-9a-f]{64}$/u;

/**
 * 规范化按公钥稳定定位存储的公钥（小写压缩公钥 hex）。它只是定位依据，
 * 不能替代 Key 验证；非法值直接拒绝，避免把任意字符串变成库名。
 */
export function validateStoragePublicKeyHex(value: string): string {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!STORAGE_PUBLIC_KEY_PATTERN.test(normalized)) {
    throw new Error("Storage public key is not a compressed public key hex");
  }
  return normalized;
}

/** 插件库命名：以规范公钥稳定定位；同公钥重复导入续用同一库，不按导入次序分库。 */
export function pluginDatabaseName(publicKeyHex: string, pluginId: string): string {
  const key = validateStoragePublicKeyHex(publicKeyHex);
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(pluginId)) {
    throw new Error(`Invalid pluginId for database name: ${pluginId}`);
  }
  return `keymaster.cc.plugin.v2.${key}.${pluginId}`;
}

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

/** 清理意图（持久化于启动库 meta 区，与 Key 文件分开保存）；只指向目标公钥的存储。 */
export interface PluginDatabaseCleanupIntent {
  action: "delete-all" | "keep-wallet";
  publicKeyHex: string;
  /** 需删除的插件 ID 全集（含已退役但已登记归属者）。 */
  pluginIds: string[];
  createdAt: number;
}

/**
 * 实例归属记录（启动库 meta）：与 `key.json` 同事务提交 committed 记录。
 * `prepared` 只表示一次未提交的创建准备，不能单独表示已初始化；退出当前
 * 钱包删除 committed 绑定记录，业务库（按公钥命名）原样保留。
 */
export interface PluginDatabaseInstanceRecord {
  publicKeyHex: string;
  backend: "software";
  state: "prepared" | "committed";
  pluginIds: string[];
  createdAt: number;
}
