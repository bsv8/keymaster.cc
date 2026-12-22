// 共享 SQLite 业务库的数据域契约（目标设计见插件数据库设计）。
//
// 每个持久化插件以 pluginId 为域声明：表、按版本迁移、公开视图与已注册语句。
// 业务代码不接触原始 SQLite 连接：只经 SqliteDomainClient 按语句 ID 执行，
// 域所有权与视图授权由 DB Worker 内的 authorizer 在语句准备层强制执行。

/** SQLite 值域：整数允许 BigInt 精确往返（金额不可经 JS number 中转）。 */
export type SqliteValue = string | number | bigint | Uint8Array | null;

export type SqliteParams = readonly SqliteValue[];

export type SqliteRow = Record<string, SqliteValue>;

export interface SqliteStatementDefinition {
  readonly sql: string;
  readonly kind: "read" | "write";
}

/** 一个公开视图：仅投影提供方许可列；消费方必须在 consumes 中声明。 */
export interface SqliteViewDefinition {
  readonly name: string;
  readonly sql: string;
}

export interface SqliteDomainDefinition {
  /** 域所有者插件 ID，同时是 statements/tables/views 的归属键。 */
  readonly pluginId: string;
  readonly version: number;
  /** 本域拥有的表名（执行层按此判定写权限归属）。 */
  readonly tables: readonly string[];
  /** 按目标版本累积的迁移 SQL：新建库从 1 起顺序执行至 version。 */
  readonly migrations: Readonly<Record<number, readonly string[]>>;
  /** 本域提供的公开视图（可空）。先建本域表与视图，再绑定消费权限。 */
  readonly views?: readonly SqliteViewDefinition[];
  /** 本域可消费的公开视图名（提供方必须存在）。 */
  readonly consumes?: readonly string[];
  /** 已注册语句：调用方只传 ID 与参数，SQL 文本不离开域定义。 */
  readonly statements: Readonly<Record<string, SqliteStatementDefinition>>;
}

export interface SqliteStep {
  readonly statementId: string;
  readonly params?: SqliteParams;
  /**
   * 期望本步影响行数；不符则整笔事务回滚并以 storage_conflict 失败。
   * 用于 revision CAS 等条件写，杜绝「先读后写」竞态窗口。
   */
  readonly expectChanges?: number;
}

export interface SqliteStepResult {
  readonly rows: SqliteRow[];
  readonly changes: number;
}

/**
 * 按域签发的受限客户端。由装配层按当前存储公钥创建；
 * 请求经 Leader 标签页的专用 DB Worker 执行，原始连接不外发。
 */
export interface SqliteDomainClient {
  query(domain: string, statementId: string, params?: SqliteParams): Promise<SqliteRow[]>;
  execute(domain: string, statementId: string, params?: SqliteParams): Promise<{ changes: number }>;
  /** 全部步骤在同一事务内执行；任一步失败整笔回滚。 */
  transact(domain: string, steps: readonly SqliteStep[]): Promise<SqliteStepResult[]>;
  /** 等待当前公钥的库就绪（Leader 在线且域 Schema 已建/升级完成）。 */
  ensureReady(): Promise<void>;
  /** 等待指定公钥的库就绪（新建/导入钱包在 Key 提交前调用；既有库续用）。 */
  ensureForPublicKey(publicKeyHex: string): Promise<void>;
  /** 关闭指定公钥的库连接并删除其 OPFS 池目录（重置清理路径调用；退出不调用）。 */
  deleteForPublicKey(publicKeyHex: string): Promise<void>;
  /** 显式撤销指定（公钥，运行代次）的 SQLite 绑定（退出/运行终止排空后调用；不删除池目录）。原始装配客户端实现，业务绑定句柄不提供。 */
  revokeForPublicKey?(publicKeyHex: string, runGeneration: string): Promise<void>;
  /** 打开装配窗口（Coordinator 装配期业务先行授权；正常运行建立后以 endAssembly 关闭）。 */
  beginAssemblyForPublicKey?(publicKeyHex: string, runGeneration: string): Promise<void>;
  /** 关闭装配窗口（发布激活后调用；失败不影响已激活路径，窗口资格由激活观察收口）。 */
  endAssemblyForPublicKey?(publicKeyHex: string, runGeneration: string): Promise<void>;
  close(): void;
}
