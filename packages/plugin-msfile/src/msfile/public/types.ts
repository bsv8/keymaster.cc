import type { MsFileFileEntry, MsFileSourceType } from "@keymaster/contracts";
export type { MsFileFileEntry };

export interface MsFileSeedMeta {
  seedHashHex: string;
  fileName: string;
  /** 用户可编辑的注释；为空字符串表示未填写。 */
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
  storedAt: string;
  /** 首次成功入库的来源类型与主体公钥（不变）。 */
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
}

/**
 * 列表条目：`meta/` 是列表真值，一个 meta 文件就是一个条目。
 *
 * 列表阶段只读 `meta/`：不检查种子、不检查块，避免“一来就翻整桶”。
 * 缺失检查是懒的：读取/校验失败后调用方可以把 `seedPresent` 标记为 false；
 * undefined 表示“尚未检查”，不是“存在”。
 */
export interface MsFileSeedEntry {
  seedHashHex: string;
  meta: MsFileSeedMeta | null;
  /**
   * 种子是否存在：懒检测。列表不填；读取/校验/删除发现种子缺失后由调用方标记。
   */
  seedPresent?: boolean;
}

/** 上传源。核心逻辑不依赖浏览器 File，测试用内存实现。 */
export interface MsFileSeedSource {
  readonly name: string;
  readonly mediaType: string;
  readonly size: bigint;
  stream(options: { signal?: AbortSignal }): AsyncIterable<Uint8Array>;
  read(offset: bigint, length: number, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
}

export interface MsFileSeedStoreProgress {
  phase: "hashing" | "storing-blocks" | "reading-blocks";
  completedBytes: string;
  totalBytes: string;
  completedBlocks?: number;
  totalBlocks?: number;
}

export interface MsFileSeedUploadResult {
  entry: MsFileSeedEntry;
  /** 元数据写入成功；与 entry.meta 相同，便于调用方直接展示。 */
  meta: MsFileSeedMeta;
}

export interface MsFileSeedReadResult {
  meta: MsFileSeedMeta;
  seedBytes: Uint8Array;
  /** 按块顺序的已验证内容。 */
  parts: Uint8Array[];
}

/**
 * 桶内“校验”结果：只做存在性与结构完整性检查，不计算任何 SHA-256。
 *
 * 检查项：meta 是否可用且与种子一致、种子是否存在且长度合法、
 * 种子引用的每个块 hash 文件是否存在。内容是否与 hash 相符留给下载路径。
 */
export interface MsFileSeedVerifyResult {
  metaAvailable: boolean;
  seedPresent: boolean;
  /** 种子长度是 32 的整数倍（结构性合法）。 */
  seedValid: boolean;
  /** 元数据存在时与种子长度/块数一致；元数据缺失时视为未检查（true）。 */
  metaConsistent: boolean;
  blockCount: string;
  /** 缺失的块文件个数（按去重后的 hash 位置统计）。 */
  missingBlocks: number;
  complete: boolean;
}

export type CommitContent = {
  /** 报价与购买会话绑定的 Seed Hash。 */
  seedHashHex: string;
  /** exact Seed 原文。 */
  seedBytes: Uint8Array;
  /** 用户可见文件名（原文）。 */
  fileName: string;
  /** 用户可见 MIME 类型。 */
  mediaType: string;
  /** 入库来源类型；BitFS 采购恒为 purchase（缺省）。 */
  sourceType?: MsFileSourceType;
  /**
   * 购买方公钥：发起获取的钱包或应用，由调用方从原请求/任务恢复，
   * 不能因后台执行改记当前钱包。仅本次新增时写入，已存在时保留原来源。
   */
  sourcePublicKeyHex: string;
  /** 物理落点子目录段（如采购落桶 ["apps", 买方公钥]）；缺省为桶根。 */
  directorySegments?: readonly string[];
  /** 首次存入时间（ISO 8601）；缺省为提交时刻。 */
  createdAt?: string;
  /** 取消本次提交。 */
  signal?: AbortSignal;
  /** 显式时钟，仅用于 meta.storedAt。 */
  now?(): number;
} & (
  { blocks: readonly Uint8Array[]; readBlock?: never; diskStagingId?: never }
  | { blocks?: never; readBlock(index: number, hash: string, signal: AbortSignal | undefined): Promise<Uint8Array>; diskStagingId?: never }
  /** 已验块已直落磁盘暂存：按暂存意图完成提交，不再逐块读取。 */
  | { blocks?: never; readBlock?: never; diskStagingId: string }
);
