// MSFile 共享系统仓的绑定仓句柄契约与纯函数。
//
// 钱包和所有 Connect 应用共用唯一系统仓：无应用仓、无目录、无路径，
// 文件以 Seed Hash 为唯一标识，只记录首次成功入库的来源。Runtime owns
// IndexedDB 并实现本接口；插件只消费系统仓句柄，不能自开库或传入库名。
// 本文件只含类型与无 I/O 纯函数。

/** 文件名原文上限（UTF-8 字节）；不做路径、空白或大小写改写。 */
export const MSFILE_NAME_MAX_BYTES = 1024;
/** 简介上限（UTF-8 字节）。 */
export const MSFILE_DESCRIPTION_MAX_BYTES = 2048;
/** 列表/搜索分页的默认页长。 */
export const MSFILE_VOLUME_PAGE_LIMIT = 100;
/** 列表/搜索分页的硬上限。 */
export const MSFILE_VOLUME_PAGE_LIMIT_MAX = 500;

export type MsFileVolumeErrorCode =
  | "invalid-name"
  | "already-exists"
  | "not-found"
  | "stale-import"
  | "import-not-found"
  | "invalid-import"
  | "invalid-hash"
  | "invalid-description"
  | "invalid-source"
  | "cancelled"
  | "storage";

/** 文件仓领域错误；稳定 code 供调用方映射展示，不解析 message。 */
export class MsFileVolumeError extends Error {
  constructor(public readonly code: MsFileVolumeErrorCode, message?: string) {
    super(message ?? code);
    this.name = "MsFileVolumeError";
  }
}

export function isMsFileVolumeError(value: unknown): value is MsFileVolumeError {
  return value instanceof MsFileVolumeError;
}

const utf8Encoder = new TextEncoder();

function utf8Bytes(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function failName(message: string): never {
  throw new MsFileVolumeError("invalid-name", message);
}

/**
 * 校验文件名原文。全部有效 UTF-8 字符（合法 Unicode 标量）原样保留，
 * 包括斜杠、反斜杠、首尾空白与 Emoji；仅拒绝空名、孤立代理项与超长名。
 * 搜索归一化只作用于索引副本，不回写原名。
 */
export function assertMsFileFileName(input: unknown): string {
  if (typeof input !== "string" || input.length === 0) failName("文件名不能为空");
  for (const codePoint of input) {
    const code = codePoint.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) failName("文件名包含孤立代理项，不是有效文本");
  }
  if (utf8Bytes(input) > MSFILE_NAME_MAX_BYTES) failName("文件名长度超出上限");
  return input;
}

/** 校验来源公钥形状（压缩公钥小写 hex）。 */
const SOURCE_PUBLIC_KEY_PATTERN = /^(02|03)[0-9a-f]{64}$/u;

export function isValidMsFileSourcePublicKeyHex(value: unknown): value is string {
  return typeof value === "string" && SOURCE_PUBLIC_KEY_PATTERN.test(value);
}

/** 校验简介上限（UTF-8 字节）。 */
export function assertMsFileDescription(value: unknown): string {
  if (typeof value !== "string") throw new MsFileVolumeError("invalid-description", "简介必须是字符串");
  if (utf8Bytes(value) > MSFILE_DESCRIPTION_MAX_BYTES) throw new MsFileVolumeError("invalid-description", "简介超出长度上限");
  return value;
}

/** 仅对文件名原文做 NFKC 归一化与小写转换，生成搜索名（索引副本）。 */
export function makeMsFileSearchName(fileName: string): string {
  return fileName.normalize("NFKC").toLowerCase();
}

/**
 * 按 Unicode 码点提取去重的单字与相邻双字搜索词。
 * 结果顺序确定（首次出现序），供 multiEntry 索引写入。
 */
export function makeMsFileSearchTokens(searchName: string): string[] {
  const points = Array.from(searchName);
  const tokens: string[] = [];
  const seen = new Set<string>();
  const push = (token: string) => {
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
  };
  for (const point of points) push(point);
  for (let index = 0; index + 1 < points.length; index += 1) push(points[index]! + points[index + 1]!);
  return tokens;
}

/** 查询归一化与搜索名生成完全一致。 */
export function normalizeMsFileSearchQuery(query: string): string {
  return makeMsFileSearchName(query);
}

/** 校验规范 uint64 十进制字符串并返回。 */
export function assertCanonicalUint64Decimal(value: unknown, label = "数值"): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value)) {
    throw new MsFileVolumeError("invalid-import", `${label}必须是规范 uint64 十进制字符串`);
  }
  if (BigInt(value) > 0xffffffffffffffffn) throw new MsFileVolumeError("invalid-import", `${label}超出 uint64`);
  return value;
}

/** 大小范围索引用等宽补零键，避免字典序错误。 */
export function makeMsFileSizeKey(fileSizeBytes: string): string {
  return assertCanonicalUint64Decimal(fileSizeBytes, "文件大小").padStart(20, "0");
}

/** 首次成功入库的来源类型：直接导入，或经 BitFS 采购验收入库。 */
export type MsFileSourceType = "import" | "purchase";

/** 系统仓内出现过的来源（类型 + 公钥），供来源筛选选项去重。 */
export interface MsFileSourceOption {
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
}

/**
 * 已提交文件（主键即身份）。同名不同哈希可共存；相同哈希只有一条记录，
 * 首次来源不可变。媒体类型、大小与搜索键为派生字段。
 */
export interface MsFileFileEntry {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
  /** createdAt 的兼容别名（与创建时间同一瞬间）。 */
  storedAt: string;
  updatedAt: string;
  /** 独立售价（Seed 价，单位聪字符串）；显式零价保留，未单独定价时缺省。 */
  sellerSeedPriceSatoshis?: string;
  /** 独立售价（完整块价，单位聪字符串）；显式零价保留，未单独定价时缺省。 */
  sellerFullBlockPriceSatoshis?: string;
}

/** 按哈希查询的已提交内容描述。 */
export interface MsFileSeedStat {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
  storedAt: string;
}

export interface MsFileSeedSummary {
  seedHashHex: string;
  fileName: string;
  mediaType: string;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
}

export interface MsFileSeedVerifyResult {
  metaAvailable: boolean;
  seedPresent: boolean;
  seedValid: boolean;
  metaConsistent: boolean;
  blockCount: string;
  missingBlocks: number;
  complete: boolean;
}

export interface MsFileSearchInput {
  query: string;
  mediaType?: string;
  /** 含下界（字节，规范十进制字符串）。 */
  minSizeBytes?: string;
  /** 不含上界（字节，规范十进制字符串）。 */
  maxSizeBytes?: string;
  /** 按独立定价筛选；集合由查询层（定价服务缓存）提供，仓内不存价格标记。 */
  pricing?: "priced" | "uniform";
  sourceType?: MsFileSourceType;
  sourcePublicKeyHex?: string;
  /** 独立售价哈希集合；仅当 pricing 指定时由查询层传入。 */
  pricedSeedHashes?: ReadonlySet<string>;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface MsFileSearchPage {
  files: MsFileFileEntry[];
  nextCursor?: string;
}

export interface MsFileSeedPageInput {
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface MsFileSeedPage {
  seeds: MsFileSeedSummary[];
  nextCursor?: string;
}

export interface MsFileSeedHashPageInput {
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface MsFileSeedHashPage {
  /** 已提交文件 Hash，按字典序分页；不含任何元数据。 */
  seedHashHexes: string[];
  nextCursor?: string;
}

export interface MsFileImportRegistration {
  importId: string;
}

export interface MsFileCommitInput {
  importId: string;
  seedHashHex: string;
  seedBytes: Uint8Array;
  /** 文件名原文（纯文本，不解析路径）。 */
  fileName: string;
  fileSizeBytes: string;
  blockCount: number;
  mediaType: string;
  description?: string;
  /** 首次入库来源；仅新增时写入，已存在时保留原来源。 */
  sourceType: MsFileSourceType;
  /** 可信主体公钥：钱包操作取钱包公钥，应用操作取已验证应用公钥。 */
  sourcePublicKeyHex: string;
  /** 首次成功入库时间（ISO 8601），由提交端填写。 */
  createdAt: string;
  /** 物理落点子目录段（如采购落桶 ["apps", 买方公钥]）；记录层文件名不受影响，缺省为桶根。 */
  directorySegments?: readonly string[];
  /**
   * 可选块字节来源（采购路径）：组装时直接按哈希读取，不经 MSFile 暂存区复制。
   * 缺省从本导入的 OPFS 暂存区读取。
   */
  readBlockBytes?: (blockHashHex: string) => Promise<Uint8Array | undefined>;
}

export interface MsFileCommitResult {
  /** added 为本次新增；existing 为同哈希已在库，复用原记录（导入方据此报错，采购方直接使用）。 */
  status: "added" | "existing";
  file: MsFileFileEntry;
}

/** 一个已提交 Seed 在某授权桶中的物理位置（只读查看；正式文件由用户在操作系统管理）。 */
export interface MsFileLocationEntry {
  bucketKey: string;
  bucketName: string;
  relativePath: string;
  fileName: string;
  sizeBytes: string;
  lastModifiedMs: number;
}

/**
 * 系统仓事务成功提交后的内容可用性变更通知（派生维护专用，不回滚业务）：
 * addedSeedHashes 为本次新增变为可用的文件，updatedSeedHashes 为改名/改备注的
 * 元数据变更（不触发卖方重建索引或清价），unreferencedSeedHashes 为已无可用
 * 物理位置的文件（退出可售集合；独立售价不因此被清除）。
 */
export interface MsFileVolumeChange {
  addedSeedHashes: string[];
  updatedSeedHashes: string[];
  unreferencedSeedHashes: string[];
}

export interface MsFileStagingImport {
  importId: string;
  candidateSeedHashHex?: string;
  createdAt: string;
}

/**
 * 共享系统仓句柄。所有方法在 Runtime 内组短事务；导入分三段：
 * 登记（beginImport）→ 分批写候选块（putImportBlocks）→ 短事务提交
 * （commitImport）。候选数据在提交前不可见，不参与列表、读取、销售或采集。
 */
/** 磁盘暂存提交意图（采购已验块直落授权磁盘的恢复责任）。 */
export interface MsFileDiskStagingBegin {
  seedHashHex: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  /** 物理落点子目录段（如 ["apps", 买方公钥]）；缺省桶根。 */
  directorySegments?: readonly string[];
}

export interface MsFileDiskStagingComplete {
  stagingId: string;
  seedBytes: Uint8Array;
  fileName: string;
  mediaType: string;
  description?: string;
  createdAt: string;
  /** 来源覆盖（缺省意图登记的来源）：恢复路径按原任务购买方提交。 */
  sourceType?: MsFileSourceType;
  sourcePublicKeyHex?: string;
  /** 落点覆盖（缺省意图登记的目录段）。 */
  directorySegments?: readonly string[];
}

export interface MsFileVolume {
  beginImport(): Promise<MsFileImportRegistration>;
  /**
   * 登记候选内容哈希（哈希计算完成后、复用块检查前调用）。
   * 回收程序据此识别在途引用，避免复用期间块被并发删除回收。
   */
  declareImportCandidate(importId: string, seedHashHex: string): Promise<void>;
  /** 只清理已确认失去所有者（跨实例锁可获取）的中断导入，活跃任务不受影响。 */
  recoverStaleImports(): Promise<void>;
  /**
   * 登记候选块引用并写入缺失块字节（单事务）：每块登记 importBlocks 引用，
   * 在途任务保护全部依赖块（含复用块）；bytes 缺省表示只登记引用不写块，
   * 调用方应在存在性检查前先登记全部块引用，关闭删除回收竞态窗口。
   */
  putImportBlocks(
    importId: string,
    seedHashHex: string,
    blocks: readonly { blockHashHex: string; bytes?: Uint8Array }[],
    signal?: AbortSignal,
  ): Promise<void>;
  /** 返回字节可从已提交物理位置读回的块哈希集合（须有 KV 索引且至少一个位置在册），用于跳过重复写入。 */
  hasBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Set<string>>;
  /**
   * 短事务内按哈希新增文件（含唯一来源），禁止覆盖。哈希已存在时只结束
   * 本任务并返回 existing，由调用方决定报错（导入）或复用（采购）。
   */
  commitImport(input: MsFileCommitInput): Promise<MsFileCommitResult>;
  /**
   * 磁盘暂存（采购路径）：在选定授权桶内建临时文件并持久化提交意图，
   * 已验块按序号写入临时文件（浏览器不存完整内容副本）。
   */
  beginDiskStaging(input: MsFileDiskStagingBegin): Promise<{ stagingId: string }>;
  /** 写入一个已验块到暂存临时文件的对应偏移，并登记块序号/哈希。 */
  writeDiskStagedBlock(input: { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }): Promise<void>;
  /**
   * 批量写入已验块：上层一次提交有限批次，卷层单写者合批一次开流；
   * 任一块失败整批拒绝（已落盘进度不撤销，调用方保留源数据重试）。
   */
  writeDiskStagedBlocks(inputs: readonly { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }[]): Promise<void>;
  /** 后台消费有限数量的回收任务（扫描收尾触发；无桶可扫时亦可独立调用）。 */
  runGcTasks(limit?: number): Promise<void>;
  /** 已暂存块清单（序号 + 哈希），供恢复与进度核对。 */
  listDiskStagedBlocks(stagingId: string): Promise<Array<{ blockIndex: number; blockHashHex: string }>>;
  /** 按 Seed Hash 查进行中的磁盘暂存意图（无则 undefined）。 */
  diskStagingIdForSeed(seedHashHex: string): Promise<string | undefined>;
  /** 读取磁盘暂存块字节（按序号切片）；未暂存返回 undefined。 */
  getDiskStagedBlock(stagingId: string, blockIndex: number): Promise<Uint8Array | undefined>;
  /** 删除单个磁盘暂存块登记（临时文件对应区间留作空洞，完成时按登记集合核对）。 */
  deleteDiskStagedBlock(stagingId: string, blockIndex: number): Promise<void>;
  /**
   * 完成磁盘暂存提交：核对块齐全与 Seed 顺序、目录锁内改名、写 Seed/KV
   * 并单事务发布位置与文件行。Seed 已在库时丢弃临时文件并复用原记录。
   */
  completeDiskStaging(input: MsFileDiskStagingComplete): Promise<MsFileCommitResult>;
  /** 放弃磁盘暂存：删除临时文件与意图（任务终态时调用）。 */
  abortDiskStaging(stagingId: string): Promise<void>;
  abortImport(importId: string, candidateSeedHashHex?: string): Promise<void>;
  cleanupCandidate(seedHashHex: string): Promise<void>;
  listStagingImports(): Promise<MsFileStagingImport[]>;
  /** 平铺列表/搜索：先组合过滤再分页；空 query 即全仓浏览。 */
  search(input: MsFileSearchInput): Promise<MsFileSearchPage>;
  listMediaTypes(signal?: AbortSignal): Promise<string[]>;
  /** 按来源索引去重返回全部出现过的（类型, 公钥）组合。 */
  listSources(signal?: AbortSignal): Promise<MsFileSourceOption[]>;
  getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined>;
  /** 列出该 Seed 的全部物理位置（桶与相对路径，只读）；无位置返回空数组。正式文件的改名/删除由用户在操作系统完成，扫描对账。 */
  listLocations(seedHashHex: string): Promise<MsFileLocationEntry[]>;
  updateFileDescription(seedHashHex: string, description: string): Promise<MsFileFileEntry>;
  statSeed(seedHashHex: string): Promise<MsFileSeedStat | null>;
  listSeeds(input?: MsFileSeedPageInput): Promise<MsFileSeedPage>;
  /** 只分页返回已提交 Hash（供卖方索引构建，不装载元数据或内容字节）。 */
  listCommittedSeedHashes(input?: MsFileSeedHashPageInput): Promise<MsFileSeedHashPage>;
  getSeedBytes(seedHashHex: string): Promise<Uint8Array>;
  getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array>;
  getBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Map<string, Uint8Array>>;
  /**
   * 按 OPFS Seed 顺序分批重建该 Seed 的 Block 反向索引（不重哈希磁盘文件；
   * Seed 缺失时从可读原文件恢复）。getBlock/getBlocks 普通未命中不自动调用：
   * 仅索引未建完或已确认块属 Seed 但 KV 缺失/损坏时合并重建。
   */
  rebuildBlockIndexes(seedHashHex: string): Promise<void>;
  readRange(seedHashHex: string, offset: number, length: number, signal?: AbortSignal): Promise<{ fileSizeBytes: number; mediaType: string; bytes?: Uint8Array } | undefined>;
  verifySeed(seedHashHex: string): Promise<MsFileSeedVerifyResult>;
  close(): void;
}
