import type { NetworkIdentity } from "./networkIdentity.js";
// packages/contracts/src/msfile.ts
// MSFile 客户端能力契约；人类可读说明见 docs/MSFile.md。
import { defineCapability } from "webloom-framework";
//
// 设计缘由：
//   - 内部受信任插件消费 `msfile.service` 的 stat/readSeed/readBlock；
//   - 不受信任 Connect App 只能走 `connect` gateway，由 plugin-connect 用
//     持久 session 快照 + MessageEvent.origin 构造 App context；
//   - Seed/Block 区分只选择金额策略与内容校验规则，不进入 wire；
//   - 金额一律使用规范十进制字符串，只在 Frame codec 边界转成 CBOR uint64，
//     避免 JavaScript number 丢失精度；
//   - 本文件只允许类型、字面量常量与无依赖纯函数。

import type { BinaryField } from "./protocol.js";

/** libp2p protocol ID；wire 真值来自 MSFile Proxy Wire Messages v1。 */
export const MSFILE_PROTOCOL_ID = "/msfile/1.0.0";

/** Frame / 内容硬上限。与 wire 规范一致，两层共同执行。 */
export const MSFILE_MAX_HEADER_BYTES = 65536;
export const MSFILE_MAX_SEED_BYTES = 16 * 1024 * 1024;
export const MSFILE_MAX_BLOCK_BYTES = 256 * 1024;
export const MSFILE_MAX_CONTENT_BYTES = MSFILE_MAX_SEED_BYTES;
export const MSFILE_MAX_ERROR_MESSAGE_BYTES = 1024;
export const MSFILE_BLOCK_SIZE_BYTES = 256 * 1024;
export const MSFILE_DIGEST_SIZE_BYTES = 32;

/**
 * 旧 MSE/转封装播放器的兼容常量。
 *
 * 保留旧后端源码供兼容测试；当前原生 Range
 * 播放器、插件设置页和 Resource Store 均不读取这些字段。
 */
export const MSFILE_MEDIA_PREFETCH_BLOCKS_DEFAULT = 5;
export const MSFILE_MEDIA_PREFETCH_BLOCKS_MIN = 2;
export const MSFILE_MEDIA_PREFETCH_BLOCKS_MAX = 64;

/**
 * MSFile 读取并发建议值。
 *
 * 这些值是设置页的一键恢复值，不是技术硬上限。硬上限依据浏览器内存
 * 压力预算单独定义，避免把推荐配置误当成所有设备都适用的固定值。
 */
export const MSFILE_READ_CONCURRENCY_RECOMMENDED: Readonly<MsFileReadConcurrencySettings> = Object.freeze({
  mediaBlockReadConcurrency: 2,
  globalSeedReadConcurrency: 4,
  globalBlockReadConcurrency: 8,
  globalStatConcurrency: 4,
});

/**
 * 读取并发技术硬上限。
 *
 * 依据：见 docs/MSFile.md 的并发设置说明。
 * 浏览器压力测试验证了 8 × 16 MiB + 32 × 256 KiB = 136 MiB 的最坏桥接
 * attachment 分配与释放；它们与上面的建议值刻意不同，并为媒体解码、页面
 * 和 Supplier 协议开销保留余量。媒体值还必须满足 media <= globalBlock。
 */
export const MSFILE_READ_CONCURRENCY_HARD_LIMITS: Readonly<MsFileReadConcurrencySettings> = Object.freeze({
  mediaBlockReadConcurrency: 16,
  globalSeedReadConcurrency: 8,
  globalBlockReadConcurrency: 32,
  globalStatConcurrency: 16,
});

/** 原生 Range 媒体 Session 创建时固定采用的 Block 并发默认值。 */
export const MSFILE_MEDIA_BLOCK_READ_CONCURRENCY_DEFAULT = MSFILE_READ_CONCURRENCY_RECOMMENDED.mediaBlockReadConcurrency;
export const MSFILE_MEDIA_BLOCK_READ_CONCURRENCY_MIN = 1;
export const MSFILE_MEDIA_BLOCK_READ_CONCURRENCY_MAX = MSFILE_READ_CONCURRENCY_HARD_LIMITS.mediaBlockReadConcurrency;

export interface MsFileReadConcurrencySettings {
  /** 单个媒体 Session 同时进入 Supplier Read 的 Block 数。 */
  mediaBlockReadConcurrency: number;
  /** 整个 Keymaster 同时读取的 Seed 数。 */
  globalSeedReadConcurrency: number;
  /** 整个 Keymaster 同时读取的 Block 数。 */
  globalBlockReadConcurrency: number;
  /** 整个 Keymaster 同时执行的 Stat 数。 */
  globalStatConcurrency: number;
}

/** 单个内容对象的最高金额。规范十进制字符串："0" 表示显式不限。 */
export type MsFileSatoshiAmount = string;

/** 单个 Seed/Block 的网络缺省价格上限；返回副本，防止调用方改写全局值。 */
export function msFileDefaultPriceSettings(network: "main" | "test"): MsFileGlobalPriceSettings {
  if (network === "test") return { seedMaxPriceSatoshis: "20", blockMaxPriceSatoshis: "30" };
  if (network === "main") return { seedMaxPriceSatoshis: "200", blockMaxPriceSatoshis: "300" };
  throw new TypeError("MSFile price defaults require a valid wallet network");
}

export interface MsFileGlobalPriceSettings {
  seedMaxPriceSatoshis: MsFileSatoshiAmount;
  blockMaxPriceSatoshis: MsFileSatoshiAmount;
}

/** App 级覆盖。字段缺失表示继承全局设置；不使用 `0` 表达缺失。 */
export interface MsFileAppPriceOverride {
  seedMaxPriceSatoshis?: MsFileSatoshiAmount;
  blockMaxPriceSatoshis?: MsFileSatoshiAmount;
}

/**
 * 解析规范十进制金额。
 *
 * 规则（施工单 §2.5）：
 *   - 只接受 `0` 或不带前导零的十进制正整数；
 *   - 范围 `0..2^64-1`；
 *   - 缺失 / 空串 / 非法输入返回 undefined，调用方不得把 undefined 变成 "0"。
 */
export function normalizeMsFileSatoshiAmount(input: unknown): MsFileSatoshiAmount | undefined {
  if (typeof input !== "string") return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(input)) return undefined;
  if (input.length > 1 && input.charCodeAt(0) === 0x30) return undefined;
  const value = BigInt(input);
  if (value > 0xffffffffffffffffn) return undefined;
  return input;
}

/** 把规范金额转成 wire 边界的 bigint。非规范输入 fail closed。 */
export function msFileSatoshiAmountToBigInt(input: MsFileSatoshiAmount): bigint | undefined {
  const normalized = normalizeMsFileSatoshiAmount(input);
  if (normalized === undefined) return undefined;
  return BigInt(normalized);
}

/** 校验并规范化媒体 Block 读取并发数；非法值返回 undefined，由调用方拒绝保存。 */
export function normalizeMsFileMediaBlockReadConcurrency(input: unknown): number | undefined {
  if (!Number.isSafeInteger(input)) return undefined;
  const value = input as number;
  if (
    value < MSFILE_MEDIA_BLOCK_READ_CONCURRENCY_MIN ||
    value > MSFILE_MEDIA_BLOCK_READ_CONCURRENCY_MAX
  ) return undefined;
  return value;
}

/** 校验完整读取并发设置；任一字段非法或关系不满足时整体拒绝。 */
export function normalizeMsFileReadConcurrencySettings(input: unknown): MsFileReadConcurrencySettings | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  const mediaBlockReadConcurrency = normalizeMsFileMediaBlockReadConcurrency(record.mediaBlockReadConcurrency);
  const globalSeedReadConcurrency = normalizeMsFileConcurrencyValue(
    record.globalSeedReadConcurrency,
    MSFILE_READ_CONCURRENCY_HARD_LIMITS.globalSeedReadConcurrency,
  );
  const globalBlockReadConcurrency = normalizeMsFileConcurrencyValue(
    record.globalBlockReadConcurrency,
    MSFILE_READ_CONCURRENCY_HARD_LIMITS.globalBlockReadConcurrency,
  );
  const globalStatConcurrency = normalizeMsFileConcurrencyValue(
    record.globalStatConcurrency,
    MSFILE_READ_CONCURRENCY_HARD_LIMITS.globalStatConcurrency,
  );
  if (mediaBlockReadConcurrency === undefined || globalSeedReadConcurrency === undefined ||
    globalBlockReadConcurrency === undefined || globalStatConcurrency === undefined ||
    mediaBlockReadConcurrency > globalBlockReadConcurrency) return undefined;
  return { mediaBlockReadConcurrency, globalSeedReadConcurrency, globalBlockReadConcurrency, globalStatConcurrency };
}

function normalizeMsFileConcurrencyValue(input: unknown, max: number): number | undefined {
  if (!Number.isSafeInteger(input)) return undefined;
  const value = input as number;
  return value >= 1 && value <= max ? value : undefined;
}

/** 64 位小写 hex（32 字节内容哈希）。 */
export function isValidMsFileHashHex(input: unknown): input is string {
  return typeof input === "string" && /^[0-9a-f]{64}$/.test(input);
}

/** 66 位小写 hex 且首字节 02/03（33 字节压缩 secp256k1 公钥）。 */
export function isValidMsFileSupplierPublicKeyHex(input: unknown): input is string {
  return typeof input === "string" && /^(02|03)[0-9a-f]{64}$/.test(input);
}

/** Keymaster 内置本地 BitFS 来源的稳定路由标识。 */
export const MSFILE_LOCAL_SOURCE_ID = "local-bitfs";

/** MSFile 来源类型；本地来源不经过 `/msfile/1.0.0`。 */
export type MsFileSourceKind = "local-bitfs" | "remote-proxy";

/** 根据远程供应商身份生成不会与本地来源冲突的稳定路由标识。 */
export function msFileRemoteSourceId(supplierPublicKeyHex: string): string {
  if (!isValidMsFileSupplierPublicKeyHex(supplierPublicKeyHex)) throw new TypeError("MSFile 远程来源公钥不合法");
  return `remote-proxy:${supplierPublicKeyHex}`;
}

/** 校验 MSFile 来源路由标识；拒绝路径字符和无界文本。 */
export function isValidMsFileSourceId(input: unknown): input is string {
  return typeof input === "string"
    && (input === MSFILE_LOCAL_SOURCE_ID || /^remote-proxy:(02|03)[0-9a-f]{64}$/u.test(input));
}

/** 稳定来源策略键：owner + origin。展示名和市场收录状态不改变许可。 */
export interface MsFileAppIdentityKey {
  ownerPublicKeyHex: string;
  origin: string;
}

export function msFileAppPolicyKeyString(key: MsFileAppIdentityKey): string {
  return `${key.ownerPublicKeyHex}|${key.origin}`;
}

/* ============== Stat ============== */

export type MsFileStatInput = {
  seedHashHex: string;
  signal?: AbortSignal;
};

export interface MsFileStatParams {
  walletPublicKeyHex: string;
  seedHashHex: string;
}

export interface MsFileStatAvailableEntry {
  supplierPublicKeyHex: string;
  status: "available";
  recommendedFilename: string;
  /** 十进制字符串形式的 uint64 字节数。 */
  fileSizeBytes: MsFileSatoshiAmount;
  mediaType: string;
}

export interface MsFileStatAbsentEntry {
  supplierPublicKeyHex: string;
  status: "absent";
}

export interface MsFileStatDiscoveringEntry {
  supplierPublicKeyHex: string;
  status: "discovering";
  retryAfterMs: number;
}

export interface MsFileStatQuotedEntry {
  supplierPublicKeyHex: string;
  status: "quoted";
  recommendedFilename: string;
  fileSizeBytes: MsFileSatoshiAmount;
  mediaType: string;
  minSeedPriceSatoshis: MsFileSatoshiAmount;
  maxSeedPriceSatoshis: MsFileSatoshiAmount;
  minFullBlockPriceSatoshis: MsFileSatoshiAmount;
  maxFullBlockPriceSatoshis: MsFileSatoshiAmount;
}

/** 网络错误不得折叠成 absent。 */
export interface MsFileStatNetworkErrorEntry {
  supplierPublicKeyHex: string;
  status: "network-error";
}

export type MsFileSupplierStat =
  | MsFileStatAvailableEntry
  | MsFileStatAbsentEntry
  | MsFileStatDiscoveringEntry
  | MsFileStatQuotedEntry
  | MsFileStatNetworkErrorEntry;

/** 远程 Proxy 结果补充来源路由信息后的公共视图。 */
type MsFileRemoteSourceStat<T> = T extends MsFileSupplierStat
  ? T & { /** 稳定来源路由标识。 */ sourceId: string; /** 固定为远程 Proxy。 */ sourceKind: "remote-proxy" }
  : never;

/** local 结果没有远程供应商公钥，不能用假公钥占位。 */
type MsFileLocalSourceStat<T> = T extends MsFileSupplierStat
  ? Omit<T, "supplierPublicKeyHex"> & { /** 固定本地路由标识。 */ sourceId: typeof MSFILE_LOCAL_SOURCE_ID; /** 固定为本地 BitFS。 */ sourceKind: "local-bitfs" }
  : never;

/** 统一 MSFile API 返回的 local/remote 来源状态。 */
export type MsFileSourceStat = MsFileRemoteSourceStat<MsFileSupplierStat> | MsFileLocalSourceStat<MsFileSupplierStat>;

export interface MsFileStatResult {
  seedHashHex: string;
  /** 所有本地与远程来源；本地来源固定排在第一位。 */
  sources: MsFileSourceStat[];
}

/* ============== Read ============== */

export interface MsFileReadSeedInput {
  /** 要读取的来源路由标识。 */
  sourceId: string;
  seedHashHex: string;
  signal?: AbortSignal;
}

export interface MsFileReadBlockInput {
  /** 要读取的来源路由标识。 */
  sourceId: string;
  /** Block 所属 Seed；用于本地精确寻址和关系校验。 */
  seedHashHex: string;
  blockHashHex: string;
  signal?: AbortSignal;
}

export interface MsFileSeedReadParams {
  walletPublicKeyHex: string;
  /** 要读取的来源路由标识。 */
  sourceId: string;
  seedHashHex: string;
}

export interface MsFileBlockReadParams {
  walletPublicKeyHex: string;
  /** 要读取的来源路由标识。 */
  sourceId: string;
  /** Block 所属 Seed；remote wire 不发送该字段。 */
  seedHashHex: string;
  blockHashHex: string;
}

export interface MsFileReadResult {
  contentHashHex: string;
  content: BinaryField;
}

/** Read 内容种类。只用于金额策略与校验规则，不进入 wire。 */
export type MsFileContentKind = "seed" | "block";

/* ============== Supplier 配置 ============== */

export interface MsFileSupplierConfig {
  name: string;
  supplierPublicKeyHex: string;
  addresses: string[];
  enabled: boolean;
  /**
   * 系统内置供应商：由平台常量提供，始终存在且启用。
   * 不能删除或改写；持久化的同名 Key 记录不得覆盖它。
   */
  builtin?: boolean;
}

/** 当前 Key 的 BitFS 卖方持久化设置。 */
export interface MsFileSellerSettings {
  /** 单个 Seed 的售价（聪）。 */
  seedPriceSatoshis: MsFileSatoshiAmount;
  /** 一个完整 256 KiB Block 的售价（聪）。 */
  fullBlockPriceSatoshis: MsFileSatoshiAmount;
  /** 卖方每次接受的最大 Block 数，签名报价承诺，1–64。 */
  maxBlocksPerBatch: number;
  /** StreamSeed 节点的卖方报价批量上限（1–64）。 */
  streamSeedMaxBlocksPerBatch: number;
  /** 报价有效时间（秒）。 */
  quoteLifetimeSeconds: number;
  /** 在线交付后等待付款的秒数；重登不恢复倒计时。 */
  paymentTimeoutSeconds: number;
  /** 卖方接受的仲裁方压缩公钥列表。 */
  supportedArbiterPublicKeys: string[];
  /** 当前 Key 同时处理的销售会话上限。 */
  maxConcurrentSales: number;
  /** 卖方预签时要求距离退款到期至少剩余的区块数；低于此值拒绝新开池。 */
  minRefundDelayBlocks: number;
}

/** 当前 Key 的 BitFS 买方自动购买策略；强制下载限额按任务单独设置。 */
export interface MsFileBitfsBuyerSettings {
  /** 是否在单块报价不高于自动购买上限时自动开始购买；旧配置缺失时关闭。 */
  buyerAutoPurchaseEnabled: boolean;
  /** 自动购买允许的单个完整 Block 最高价，单位聪；不限制整份文件总价。 */
  maxFullBlockPriceSatoshis: MsFileSatoshiAmount;
  /** BitFS 买方同时处理的文件任务上限。 */
  maxConcurrentDownloads: number;
  /** 新费用池退款等待的区块数；开池时加到真实链高度，池内付款保持该到期高度。 */
  refundDelayBlocks: number;
  /** 静态文件买方单次请求的块数上限（1–64）。 */
  poolBlocks: number;
  /** StreamSeed 节点买方单次请求的块数上限（1–64）。 */
  streamSeedPoolBlocks: number;
  /** 下载策略器：任务内总席位（基础 + 浮动），最小 2、上限 16。 */
  schedulerTotalSeats: number;
  /** 每个真实卖家可提供的正文下载席位数（1–16）。 */
  schedulerSeatsPerSeller: number;
  /** 下载策略器：浮动位（未测速在席卖家上限），1–总席位−1。 */
  schedulerFloatingSeats: number;
  /** 下载策略器：请求停摆超时（毫秒，100–60000）；连续这么久没有新字节即判停摆。 */
  schedulerRequestTimeoutMs: number;
  /** 下载策略器开关：`off` 阻止新购买；`on` 由下载策略器决策（缺省开启）。 */
  schedulerMode: "off" | "on";
}

/** 自动购买安全缺省值；升级旧配置时必须保持关闭。 */
export const MSFILE_BITFS_BUYER_SETTINGS_DEFAULT: Readonly<MsFileBitfsBuyerSettings> = Object.freeze({
  buyerAutoPurchaseEnabled: false,
  maxFullBlockPriceSatoshis: "0",
  maxConcurrentDownloads: 1,
  refundDelayBlocks: 5,
  poolBlocks: 4,
  streamSeedPoolBlocks: 32,
  schedulerTotalSeats: 8,
  schedulerSeatsPerSeller: 1,
  schedulerFloatingSeats: 2,
  schedulerRequestTimeoutMs: 5_000,
  schedulerMode: "on",
});

/** BitFS 买方并发范围；任务数有界，避免报价洪峰同时占用资金和连接。 */
export const MSFILE_BITFS_BUYER_LIMITS = Object.freeze({
  maxConcurrentDownloads: 16,
  /** 单次请求的块数上限，与卖方协议上限一致。 */
  poolBlocks: 64,
  /** 下载策略器总席位上限。 */
  schedulerTotalSeats: 16,
  schedulerSeatsPerSeller: 16,
  /** 下载策略器请求停摆超时上限（毫秒）；下限为 100 毫秒。 */
  schedulerRequestTimeoutMs: 60_000,
  /** nLockTime 小于 500000000 才按区块高度解释；开池还须检查当前高度之和。 */
  refundDelayBlocks: 499_999_999,
});

/** 严格校验买方设置；非法输入整体拒绝保存。 */
export function normalizeMsFileBitfsBuyerSettings(input: unknown): MsFileBitfsBuyerSettings | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const maxFullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(value.maxFullBlockPriceSatoshis);
  const refundDelayBlocks = value.refundDelayBlocks === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.refundDelayBlocks : value.refundDelayBlocks;
  const poolBlocks = value.poolBlocks === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.poolBlocks : value.poolBlocks;
  const streamSeedPoolBlocks = value.streamSeedPoolBlocks === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.streamSeedPoolBlocks : value.streamSeedPoolBlocks;
  const schedulerTotalSeats = value.schedulerTotalSeats === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.schedulerTotalSeats : value.schedulerTotalSeats;
  const schedulerSeatsPerSeller = value.schedulerSeatsPerSeller === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.schedulerSeatsPerSeller : value.schedulerSeatsPerSeller;
  const schedulerFloatingSeats = value.schedulerFloatingSeats === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.schedulerFloatingSeats : value.schedulerFloatingSeats;
  const schedulerRequestTimeoutMs = value.schedulerRequestTimeoutMs === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.schedulerRequestTimeoutMs : value.schedulerRequestTimeoutMs;
  const schedulerMode = value.schedulerMode === undefined ? MSFILE_BITFS_BUYER_SETTINGS_DEFAULT.schedulerMode : value.schedulerMode;
  if (typeof value.buyerAutoPurchaseEnabled !== "boolean"
    || maxFullBlockPriceSatoshis === undefined
    || !Number.isSafeInteger(value.maxConcurrentDownloads)
    || (value.maxConcurrentDownloads as number) < 1
    || (value.maxConcurrentDownloads as number) > MSFILE_BITFS_BUYER_LIMITS.maxConcurrentDownloads
    || !Number.isSafeInteger(refundDelayBlocks)
    || (refundDelayBlocks as number) < 1
    || (refundDelayBlocks as number) > MSFILE_BITFS_BUYER_LIMITS.refundDelayBlocks
    || !Number.isSafeInteger(poolBlocks)
    || (poolBlocks as number) < 1
    || (poolBlocks as number) > MSFILE_BITFS_BUYER_LIMITS.poolBlocks
    || !Number.isSafeInteger(streamSeedPoolBlocks)
    || (streamSeedPoolBlocks as number) < 1
    || (streamSeedPoolBlocks as number) > MSFILE_BITFS_BUYER_LIMITS.poolBlocks
    || !Number.isSafeInteger(schedulerTotalSeats)
    || (schedulerTotalSeats as number) < 2
    || (schedulerTotalSeats as number) > MSFILE_BITFS_BUYER_LIMITS.schedulerTotalSeats
    || !Number.isSafeInteger(schedulerSeatsPerSeller)
    || (schedulerSeatsPerSeller as number) < 1
    || (schedulerSeatsPerSeller as number) > MSFILE_BITFS_BUYER_LIMITS.schedulerSeatsPerSeller
    || !Number.isSafeInteger(schedulerFloatingSeats)
    || (schedulerFloatingSeats as number) < 1
    || (schedulerFloatingSeats as number) >= (schedulerTotalSeats as number)
    || !Number.isSafeInteger(schedulerRequestTimeoutMs)
    || (schedulerRequestTimeoutMs as number) < 100
    || (schedulerRequestTimeoutMs as number) > MSFILE_BITFS_BUYER_LIMITS.schedulerRequestTimeoutMs
    || (schedulerMode !== "off" && schedulerMode !== "on")) return undefined;
  return {
    buyerAutoPurchaseEnabled: value.buyerAutoPurchaseEnabled,
    maxFullBlockPriceSatoshis,
    maxConcurrentDownloads: value.maxConcurrentDownloads as number,
    refundDelayBlocks: refundDelayBlocks as number,
    poolBlocks: poolBlocks as number,
    streamSeedPoolBlocks: streamSeedPoolBlocks as number,
    schedulerTotalSeats: schedulerTotalSeats as number,
    schedulerSeatsPerSeller: schedulerSeatsPerSeller as number,
    schedulerFloatingSeats: schedulerFloatingSeats as number,
    schedulerRequestTimeoutMs: schedulerRequestTimeoutMs as number,
    schedulerMode,
  };
}

/** 经 BitFS 报价验签后，可安全展示给买方的摘要。 */
export interface MsFileBitfsQuoteView {
  /** Keymaster 内部买方会话编号。 */
  sessionId: string;
  /** 报价对应的 Seed Hash。 */
  seedHashHex: string;
  /** 报价签名绑定的原文件大小，单位字节。 */
  fileSizeBytes: string;
  /** 已验签卖方压缩公钥。 */
  sellerPublicKeyHex: string;
  /** Seed 单价，单位聪。 */
  seedPriceSatoshis: string;
  /** 完整 Block 单价，单位聪。 */
  fullBlockPriceSatoshis: string;
  /** 清单末项 Hash 的报价，单位聪（卖方签名，买方直接采用）。 */
  tailPriceSatoshis: string;
  /** 卖方签名报价允许的每批最大 Block 数。 */
  maxBlocksPerBatch: number;
  /** 报价有效截止时间，Unix 秒。 */
  quoteExpiresAtUnixSeconds: string;
  /** 卖方建议文件名。 */
  recommendedFilename: string;
  /** 卖方签名声明的规范 MIME。 */
  mediaType: string;
  /** 报价允许的仲裁方压缩公钥；买方只可从此列表选择。 */
  supportedArbiterPublicKeys: string[];
  /** 最近一次已验收并完成付款的 Block 有效传输速度，单位字节/秒；没有样本时为 null。 */
  recentBytesPerSecond?: MsFileSatoshiAmount | null;
}

/** 买方购买阶段；供界面显示，不暴露交易原文。 */
export type MsFileBitfsPurchasePhase =
  /** 正在收集并验签卖家报价；尚未动用买方资金。 */
  | "discovering"
  /** 正在准备并发送开池预签请求。 */
  | "opening"
  /** 已取消正在准备但尚未收到卖方开池预签的流程；资金占用正在释放。 */
  | "cancelling-opening"
  /** 正在广播或核对开池资金交易。 */
  | "funding"
  /** 开池交易结果暂时未知。 */
  | "funding-unknown"
  /** 正在请求或等待 Seed。 */
  | "requesting-seed"
  /** 正在请求或等待文件块。 */
  | "requesting-blocks"
  /** 付款已发送，正在核对池交易。 */
  | "payment-unknown"
  /** 已付款，正在写入本地文件。 */
  | "content-committing"
  /** 文件已写入，正在通过 Kind 12/13 协商关池。 */
  | "closing-pool"
  /** 完整关池交易已发送，正在核对并回收买方余款。 */
  | "close-unknown"
  /** 买方主动取消后，正在与卖方协商关闭费用池。 */
  | "cancelling-pool"
  /** 买方主动取消的关池结果尚未确定；费用池仍受保护。 */
  | "cancel-unknown"
  /** 取消已由链上确认，费用池余款已回收。 */
  | "cancelled"
  /** 退款锁已到期，正在广播买方预签退款。 */
  | "refund-ready"
  /** 退款交易结果尚未确定，资金仍受保护。 */
  | "refund-unknown"
  /** 退款交易已观察，余款已恢复为专款可用余额。 */
  | "refunded"
  /** 文件已验证并写入本地 MSFile。 */
  | "completed"
  /** 买方协议或数据校验失败。 */
  | "failed"
  /** 传输已断开；本地会话证据仍保留。 */
  | "connection-closed";

/** 当前 Seed 的买方购买进度摘要，不包含 wire 或交易原文。 */
export interface MsFileBitfsPurchaseSnapshot {
  /** 被选中的报价会话编号。 */
  sessionId: string;
  /** 买方持久化会话阶段。 */
  phase: MsFileBitfsPurchasePhase;
  /** 本次计划的开池金额；尚未准备时为 null。 */
  openingAmountSatoshis: string | null;
  /** 购买准备已经计算出的费用分项，仅供展示；缺省表示尚未计算或历史记录未保存。 */
  feeBreakdown?: {
    contentBudgetSatoshis: string;
    settlementReserveSatoshis: string;
  };
  /** 用户为本文件选择的完整 Block 最高价；未使用文件专属上限时为 null。 */
  currentMaxFullBlockPriceSatoshis?: MsFileSatoshiAmount | null;
  /** 已验证并暂存的不同 Block 数量。 */
  verifiedBlockCount: number;
  /** 已验证并暂存 Block 的总字节数；底层存储未能提供准确大小时为 null。 */
  verifiedBytes?: MsFileSatoshiAmount | null;
  /** 报价文件的 Block 总数。 */
  totalBlockCount: number | null;
  /** 购买过程中的中文提示；没有错误时为 null。 */
  message: string | null;
}

/** 任务执行时资金账本的独立读模型；删除采购历史不会创建或搬迁费用池。 */
export interface MsFileBitfsFundingPoolSnapshot {
  poolId: string;
  seedHashHex: string;
  network: "main" | "test";
  state: "opening-presign" | "funding-pending" | "funding-failed" | "open" | "recovery-pending" | "closed";
  fundingTxid: string | null;
  openingOutpoint: string | null;
  recoveryTxid: string | null;
  sellerPublicKeyHex: string | null;
  recommendedFilename: string | null;
  poolAmountSatoshis: string | null;
  lockedSatoshis: string | null;
  pendingReturnSatoshis: string | null;
  needsRecovery: boolean;
  historyDeleted: boolean;
  canManage: boolean;
}

/** `/msfile/storage` 显示的可恢复 BitFS 购买任务；不含 Artifact、签名或交易原文。 */
export interface MsFileBitfsTaskSnapshot extends MsFileBitfsPurchaseSnapshot {
  /** 用户已删除该次采购历史；必要恢复证据保留，只在资金管理中显示。 */
  historyDeleted?: boolean;
  /** 所属文件采购任务；多卖家会话共享该编号。 */
  taskId?: string;
  /** 独立任务生命周期，与购买阶段和资金状态无关。 */
  taskState?: "active" | "ended";
  /** 已结束原因；结束后资金仍可能待回收。 */
  taskEndReason?: "completed" | "cancelled" | "failed" | "replaced";
  /** 持久调度状态；协议单池完成不能覆盖文件任务错误。 */
  schedulerState?: {
    execution: "ready" | "running" | "waiting" | "paused" | "stopping" | "stopped" | "finished";
    content: "manifest-unknown" | "incomplete" | "complete";
    funds: "none" | "pending" | "settled" | "problem";
    /** 已发授权（含未决责任）的数量，不含准备资金中的工作。 */
    inFlight: number;
    failure: { code: "insufficient-funds"; required: string } | null;
  };
  createdAt?: string;
  updatedAt?: string;
  /** 资金真值来自账本；保存了开池参数不代表已开池。 */
  fundingState?: "not-opened" | "unknown" | "open" | "closed";
  fundingTxid?: string | null;
  poolOutpoint?: string | null;
  refundLockTime?: number | null;
  /** 购买绑定的 Seed Hash。 */
  seedHashHex: string;
  /** 当前购买报价卖家的压缩公钥；仅收集需求报价时还没有卖家，值为 null。 */
  sellerPublicKeyHex: string | null;
  /** 报价给出的建议文件名；旧会话缺少时为 null。 */
  recommendedFilename: string | null;
  /** 报价绑定的文件字节数；旧会话缺少时为 null。 */
  fileSizeBytes: MsFileSatoshiAmount | null;
  /** 完整 Block 单价；旧会话缺少时为 null。 */
  fullBlockPriceSatoshis: MsFileSatoshiAmount | null;
  /** 已由本地 Kind 5/7 验收并应付给卖家的累计金额；尚无付款授权时为 0。 */
  paidSatoshis: MsFileSatoshiAmount;
  /** FundingTx 与当前费用池状态交易已知的矿工费合计。 */
  minerFeeSatoshis: MsFileSatoshiAmount;
  /** 仍处于费用池中或待回收的金额。 */
  lockedSatoshis: MsFileSatoshiAmount;
  /** 已准备但尚未观察回收的买方输出金额。 */
  pendingReturnSatoshis: MsFileSatoshiAmount;
  /** 任务页显示的已验收 Block 字节数；无法准确读取时为 null。 */
  verifiedBytes: MsFileSatoshiAmount | null;
  /** 是否仍处于需求/报价阶段，尚未选择卖家或准备资金。 */
  discoveryOnly?: boolean;
  /** 当前需求收到的已验签报价；可能为空，报价来自当前 Worker 会话。 */
  availableQuotes?: MsFileBitfsQuoteView[];
  /** 当前页面是否可以安全取消；已产生付款签名或卖家离线时为 false。 */
  canCancel?: boolean;
  /** 当前标签页只查看由其他标签页执行的任务。 */
  downloadReadOnly?: boolean;
}

/** 当前 Seed 的 ChannelProtocol 需求与已验证报价视图。 */
export interface MsFileBitfsDemandSnapshot {
  /** Persistent scheduler facts for the associated purchase. */
  taskId?: string;
  funds?: "none" | "pending" | "settled" | "problem";
  taskEndReason?: "completed" | "cancelled" | "failed" | "replaced";
  /** 本轮下载结束的可公开错误类别。 */
  failure?: "insufficient-funds" | "funding-unknown" | "purchase-interrupted";
  /** 当前需求的 Seed Hash。 */
  seedHashHex: string;
  /** 已签名 Hash 请求的 message_id；未发布时为 null。 */
  requestMessageId: string | null;
  /** 需求过期时间，Unix 毫秒；未发布时为 null。 */
  expiresAtMs: number | null;
  /** 通过关联 WebRTC DataChannel 收到并验签的报价。 */
  quotes: MsFileBitfsQuoteView[];
  /** 本轮需求明确启动的购买；不从历史记录自动恢复。 */
  purchase?: MsFileBitfsPurchaseSnapshot | null;
  /** 同文件已有未结束购买时仅提供详情入口，不混入历史金额。 */
  existingPurchaseSessionId?: string | null;
  /** 最近一次购买已结束，且文件已通过当前钱包本地存储检查。 */
  completedPurchase?: {
    taskId: string;
    localFile: Extract<MsFileSourceStat, { sourceKind: "local-bitfs"; status: "available" }>;
  };
  /** 当前标签页只能查看进度。 */
  downloadReadOnly?: boolean;
  /** 下载已停止，保留半成品供查看或删除。 */
  interrupted?: boolean;
  /** 用户为当前 Seed 保存的强制下载上限；不代替全局自动购买价上限。 */
  currentMaxFullBlockPriceSatoshis?: MsFileSatoshiAmount | null;
}

/** 节目级 StreamSeed follow 的单一公开 Hash 需求。 */
export interface MsFileStreamSeedProgramSnapshot {
  streamIdHex: string;
  followed: boolean;
  requestMessageId: string | null;
  /** message_id 解码后的 raw 32 字节小写 hex，不是 base64url 文本。 */
  demandIdHex: string | null;
  demandDigestHex: string | null;
  expiresAtMs: number | null;
}

export type MsFileStreamSeedReadResult =
  | { status: "pending" }
  | { status: "end"; nodeId: string }
  | { status: "available"; nodeId: string; blockLengths: number[]; content: Uint8Array };

/** 卖方缺省值，价格以 mainnet 为基准。 */
export const MSFILE_SELLER_SETTINGS_DEFAULT: Readonly<MsFileSellerSettings> = Object.freeze({
  seedPriceSatoshis: "100",
  fullBlockPriceSatoshis: "100",
  maxBlocksPerBatch: 1,
  streamSeedMaxBlocksPerBatch: 64,
  quoteLifetimeSeconds: 300,
  paymentTimeoutSeconds: 60,
  supportedArbiterPublicKeys: [],
  maxConcurrentSales: 1,
  minRefundDelayBlocks: 4,
});

/** 当前钱包网络的卖方缺省设置。 */
export function msFileDefaultSellerSettings(network: "main" | "test" | undefined): MsFileSellerSettings {
  const price = network === "test" ? "10" : MSFILE_SELLER_SETTINGS_DEFAULT.seedPriceSatoshis;
  return { ...MSFILE_SELLER_SETTINGS_DEFAULT, seedPriceSatoshis: price, fullBlockPriceSatoshis: price, supportedArbiterPublicKeys: [] };
}

/** 卖方设置边界；设置页与 Coordinator DTO 校验共同使用。 */
export const MSFILE_SELLER_LIMITS = Object.freeze({
  /** 报价最短有效秒数。 */
  quoteLifetimeSecondsMin: 30,
  /** 报价最长有效秒数。 */
  quoteLifetimeSecondsMax: 86_400,
  /** 每批 Block 数协议硬上限。 */
  maxBlocksPerBatch: 64,
  /** 同时销售会话硬上限。 */
  maxConcurrentSales: 16,
  /** 可配置仲裁方数量硬上限。 */
  supportedArbiters: 32,
});

/** 严格规范化卖方设置；任一字段不合法时返回 undefined。 */
export function normalizeMsFileSellerSettings(input: unknown): MsFileSellerSettings | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  const seedPriceSatoshis = normalizeMsFileSatoshiAmount(value.seedPriceSatoshis);
  const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(value.fullBlockPriceSatoshis);
  if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) return undefined;
  if (!Number.isSafeInteger(value.quoteLifetimeSeconds)
    || (value.quoteLifetimeSeconds as number) < MSFILE_SELLER_LIMITS.quoteLifetimeSecondsMin
    || (value.quoteLifetimeSeconds as number) > MSFILE_SELLER_LIMITS.quoteLifetimeSecondsMax) return undefined;
  if (!Number.isSafeInteger(value.maxConcurrentSales)
    || (value.maxConcurrentSales as number) < 1
    || (value.maxConcurrentSales as number) > MSFILE_SELLER_LIMITS.maxConcurrentSales) return undefined;
  if (!Array.isArray(value.supportedArbiterPublicKeys)
    || value.supportedArbiterPublicKeys.length > MSFILE_SELLER_LIMITS.supportedArbiters) return undefined;
  const maxBlocksPerBatch = value.maxBlocksPerBatch ?? MSFILE_SELLER_SETTINGS_DEFAULT.maxBlocksPerBatch;
  if (!Number.isSafeInteger(maxBlocksPerBatch) || (maxBlocksPerBatch as number) < 1 || (maxBlocksPerBatch as number) > MSFILE_SELLER_LIMITS.maxBlocksPerBatch) return undefined;
  const streamSeedMaxBlocksPerBatch = value.streamSeedMaxBlocksPerBatch === undefined ? MSFILE_SELLER_SETTINGS_DEFAULT.streamSeedMaxBlocksPerBatch : value.streamSeedMaxBlocksPerBatch;
  if (!Number.isSafeInteger(streamSeedMaxBlocksPerBatch) || (streamSeedMaxBlocksPerBatch as number) < 1 || (streamSeedMaxBlocksPerBatch as number) > MSFILE_SELLER_LIMITS.maxBlocksPerBatch) return undefined;
  const minRefundDelayBlocks = value.minRefundDelayBlocks === undefined ? MSFILE_SELLER_SETTINGS_DEFAULT.minRefundDelayBlocks : value.minRefundDelayBlocks;
  if (!Number.isSafeInteger(minRefundDelayBlocks) || (minRefundDelayBlocks as number) < 1
    || (minRefundDelayBlocks as number) >= 500_000_000) return undefined;
  const paymentTimeoutSeconds = value.paymentTimeoutSeconds ?? 60;
  if (!Number.isSafeInteger(paymentTimeoutSeconds) || (paymentTimeoutSeconds as number) < 1 || (paymentTimeoutSeconds as number) > 86400) return undefined;
  const supportedArbiterPublicKeys: string[] = [];
  for (const item of value.supportedArbiterPublicKeys) {
    if (!isValidMsFileSupplierPublicKeyHex(item) || supportedArbiterPublicKeys.includes(item)) return undefined;
    supportedArbiterPublicKeys.push(item);
  }
  return {
    seedPriceSatoshis,
    fullBlockPriceSatoshis,
    quoteLifetimeSeconds: value.quoteLifetimeSeconds as number,
    paymentTimeoutSeconds: paymentTimeoutSeconds as number,
    supportedArbiterPublicKeys,
    maxConcurrentSales: value.maxConcurrentSales as number,
    minRefundDelayBlocks: minRefundDelayBlocks as number,
    maxBlocksPerBatch: maxBlocksPerBatch as number,
    streamSeedMaxBlocksPerBatch: streamSeedMaxBlocksPerBatch as number,
  };
}

/** 卖方当前可接单状态。 */
export type MsFileSellerRuntimeStatus =
  | "waiting-unlock"
  /** 依赖单元当前不可用，就绪后自动重新装配。 */
  | "waiting-dependency"
  | "indexing"
  | "configuration-error"
  | "ready"
  | "selling"
  | "degraded";

export interface MsFileSupplierAddressProbeResult {
  address: string;
  ok: boolean;
  errorCode?: string;
}

export interface MsFileSupplierProbeResult {
  supplierPublicKeyHex: string;
  peerId: string;
  connected: boolean;
  startedAt: number;
  durationMs: number;
  addresses: MsFileSupplierAddressProbeResult[];
}

/* ============== 设置与授权 ============== */

/** 仲裁操作记录摘要，不携带签名与文件内容。 */
export interface MsFileArbitrationTask {
  sessionId: string;
  seedHashHex: string;
  role: "buyer" | "seller";
  state: string;
  message: string;
  txid: string | null;
  action: "submit" | "retrieve" | "check";
}

/** 当前 owner-session 注入的固定仲裁服务；不能通过卖方设置修改其身份或地址。 */
export interface MsFileArbitrationService {
  name: string;
  publicKeyHex: string;
  address: string;
}

export interface MsFileArbitrationConnectionStatus {
  connected: boolean;
}

export interface MsFileSettingsSnapshot {
  arbitrationServices: MsFileArbitrationService[];
  /** 当前网络的缺省价格；未注入钱包网络的独立测试服务可省略。 */
  defaultPriceSettings?: MsFileGlobalPriceSettings;
  /** 已保存价格或当前网络缺省值；无网络且未配置时为 null。 */
  globalSettings: MsFileGlobalPriceSettings | null;
  /** 单个媒体 Session 的 Block 读取并发数。 */
  mediaBlockReadConcurrency: number;
  /** 整个 Keymaster 的 Seed 读取并发数。 */
  globalSeedReadConcurrency: number;
  /** 整个 Keymaster 的 Block 读取并发数。 */
  globalBlockReadConcurrency: number;
  /** 整个 Keymaster 的 Stat 并发数。 */
  globalStatConcurrency: number;
  suppliers: MsFileSupplierConfig[];
  /** 供应商配置世代；每次变更递增，使旧连接失效。 */
  supplierGeneration: number;
  /** 当前 Key 的卖方配置，缺省售价按钱包网络决定。 */
  sellerSettings: MsFileSellerSettings;
  /** Coordinator 中唯一卖方运行单元的当前状态。 */
  sellerRuntimeStatus: MsFileSellerRuntimeStatus;
}

export interface MsFileAppPolicyRecord {
  key: MsFileAppIdentityKey;
  override: MsFileAppPriceOverride;
  updatedAt: number;
}

export interface MsFileAppUsageRecord {
  key: MsFileAppIdentityKey;
  appName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface MsFileAppAuthorizationView extends MsFileAppUsageRecord {
  policy: MsFileAppPolicyRecord | null;
}

export interface MsFileAppPriceOverrideUpdate {
  key: MsFileAppIdentityKey;
  override: MsFileAppPriceOverride;
}

export type MsFileServiceStatus =
  | "unconfigured"
  | "ready"
  | "unavailable";

/* ============== 采集上报 ============== */

/** 按上报顺序排列的采集服务。内置服务不能移除。 */
export interface MsFileCollectorConfig {
  endpoints: string[];
  defaultEndpoint: string | null;
  enabled: boolean;
}

/** 每次只改变一个设置，避免覆盖其他页面已保存的服务。 */
export type MsFileCollectorConfigInput =
  | { enabled: boolean }
  | { add: string }
  | { remove: string };

/** 采集服务健康检查结果（GET /v1/health）；测试服务按钮展示用。 */
export interface MsFileCollectorHealthResult {
  /** 健康检查是否通过：HTTP 200 且响应版本为 1、状态为 "ok"。 */
  ok: boolean;
  /** HTTP 状态码；网络不可达等无响应情况为 null。 */
  httpStatus: number | null;
  /** 服务端返回的服务状态字符串（如 "ok"）；无有效响应时为 null。 */
  status: string | null;
  /** 失败原因（网络错误、HTTP 状态或响应不符）；通过时为 null。 */
  error: string | null;
}

/** 采集提交状态摘要；设置页展示用。 */
export interface MsFileCollectorStatus {
  /** 是否启用。Whether collection is enabled. */
  enabled: boolean;
  /** 采集服务地址，按上报顺序排列。 */
  endpoints: string[];
  /** 待提交记录数。Pending record count. */
  pendingCount: number;
  /** 是否有发送中批次。Whether a batch is in flight. */
  inflight: boolean;
  /** 最近成功提交的 UTC 毫秒时间戳，无则为 null。 */
  lastSuccessAt: number | null;
  /** 最近失败原因，无则为 null。 */
  lastError: string | null;
}

/* ============== 超额确认 ============== */

export type MsFileApprovalKind = MsFileContentKind;

export interface MsFilePendingApproval {
  approvalId: string;
  createdAt: number;
  walletPublicKeyHex: string;
  transportOrigin: string;
  ownerPublicKeyHex: string;
  publisherPublicKeyHex: string;
  appId: string;
  appName: string;
  kind: MsFileApprovalKind;
  supplierPublicKeyHex: string;
  contentHashHex: string;
  /** 触发确认时的有效额度；确认界面据此展示"当前额度"。 */
  effectiveMaxPriceSatoshis: MsFileSatoshiAmount;
}

/**
 * 广播到 `msfile.state` topic 的脱敏审批视图。
 *
 * 设计缘由（审查修复）：完整 owner/publisher/supplier/hash/session id 属于
 * 内部策略真值，不得进入跨 tab 状态事件；UI 只需要提示性摘要与 approvalId，
 * 解析时由 Coordinator 用完整记录校验。
 */
export interface MsFilePendingApprovalView {
  approvalId: string;
  createdAt: number;
  appName: string;
  appId: string;
  /** 截断展示用的公钥/哈希前缀（非策略键）。 */
  publisherHint: string;
  supplierHint: string;
  contentHashHint: string;
  kind: MsFileApprovalKind;
  effectiveMaxPriceSatoshis: MsFileSatoshiAmount;
}

export type MsFileApprovalDecision =
  | { action: "reject" }
  | { action: "allow"; scope: "once"; newMaxPriceSatoshis: MsFileSatoshiAmount }
  | { action: "allow"; scope: "always"; newMaxPriceSatoshis: MsFileSatoshiAmount };

/* ============== Connect gateway ============== */

export interface MsFileConnectAppContext extends NetworkIdentity {
  walletPublicKeyHex: string;
  transportOrigin: string;
  ownerPublicKeyHex: string;
  origin: string;
}

/**
 * Connect 专用入口。trusted 插件不得通过它调用；plugin-connect 也不得
 * 绕过它去调 trusted Read。
 */
export interface MsFileConnectGateway {
  stat(ctx: MsFileConnectAppContext, input: Omit<MsFileStatInput, "signal"> & { signal?: AbortSignal }): Promise<MsFileStatResult>;
  readSeed(ctx: MsFileConnectAppContext, input: Omit<MsFileReadSeedInput, "signal"> & { signal?: AbortSignal }): Promise<MsFileReadResult>;
  readBlock(ctx: MsFileConnectAppContext, input: Omit<MsFileReadBlockInput, "signal"> & { signal?: AbortSignal }): Promise<MsFileReadResult>;
}

/* ============== Service ============== */

export interface MsFileService {
  testArbitrationService?(endpoint: Pick<MsFileArbitrationService, "publicKeyHex" | "address">, signal?: AbortSignal): Promise<MsFileArbitrationConnectionStatus>;
  listBitfsArbitrations?(): Promise<MsFileArbitrationTask[]>;
  operateBitfsArbitration?(sessionId: string, action: "submit" | "retrieve" | "check"): Promise<void>;
  status(): MsFileServiceStatus;
  subscribe(listener: () => void): () => void;

  getSettingsSnapshot(): Promise<MsFileSettingsSnapshot>;
  /** 读取四项并发设置；旧数据缺失字段时返回建议值。 */
  getReadConcurrencySettings(): Promise<MsFileReadConcurrencySettings>;
  /** 原子保存四项并发设置；非法输入不得产生部分写入。 */
  updateReadConcurrencySettings(input: MsFileReadConcurrencySettings): Promise<void>;
  /** 一键恢复施工单定义的建议值。 */
  resetReadConcurrencySettings(): Promise<void>;
  updateGlobalPriceSettings(input: MsFileGlobalPriceSettings): Promise<void>;
  /** 原子保存当前 Key 的 BitFS 卖方设置。 */
  updateSellerSettings(input: MsFileSellerSettings): Promise<void>;
  /** 读取当前 Key 的 BitFS 自动购买策略；缺失方法的旧代理按自动购买关闭处理。 */
  getBitfsBuyerSettings?(): Promise<MsFileBitfsBuyerSettings>;
  /** 保存当前 Key 的 BitFS 自动购买策略；不改变已开始的购买任务。 */
  updateBitfsBuyerSettings?(input: MsFileBitfsBuyerSettings): Promise<void>;
  /** 读取采集提交配置（地址、启用开关）。 */
  getCollectorConfig?(): Promise<MsFileCollectorConfig>;
  /** 保存采集提交配置；首次启用会补齐已有完整文件。 */
  updateCollectorConfig?(input: MsFileCollectorConfigInput): Promise<void>;
  /** 读取采集提交状态摘要（待提交数、最近成功/失败）。 */
  getCollectorStatus?(): Promise<MsFileCollectorStatus>;
  /** 测试采集服务健康接口（GET /v1/health）；不提交文件信息，失败也返回结果不抛错。 */
  testCollectorService?(endpoint: string, signal?: AbortSignal): Promise<MsFileCollectorHealthResult>;
  upsertSupplier(input: MsFileSupplierConfig): Promise<void>;
  deleteSupplier(supplierPublicKeyHex: string): Promise<void>;
  probeSupplier(supplierPublicKeyHex: string, signal?: AbortSignal): Promise<MsFileSupplierProbeResult>;
  updateAppPriceOverride(input: MsFileAppPriceOverrideUpdate): Promise<void>;
  clearAppPriceOverride(input: MsFileAppIdentityKey): Promise<void>;

  listAppAuthorizations(): Promise<MsFileAppAuthorizationView[]>;
  /** 脱敏视图；完整审批记录只留在 Coordinator 内部。 */
  listPendingApprovals(): MsFilePendingApprovalView[];
  resolveApproval(approvalId: string, decision: MsFileApprovalDecision): Promise<void>;

  abortSession(walletPublicKeyHex: string): Promise<void>;

  stat(input: MsFileStatInput): Promise<MsFileStatResult>;
  readSeed(input: MsFileReadSeedInput): Promise<MsFileReadResult>;
  readBlock(input: MsFileReadBlockInput): Promise<MsFileReadResult>;

  /**
   * 为本地缺失的 Seed 发布或复用 ChannelProtocol Hash 需求；不拆分资金。
   * 缺少该可选能力的旧 service 只可执行现有 remote MSFile 读取。
   */
  publishBitfsDemand?(seedHashHex: string): Promise<MsFileBitfsDemandSnapshot>;
  /** 用原下载工作区重新发现卖方并续下。 */
  resumeBitfsDownload?(seedHashHex: string): Promise<MsFileBitfsDemandSnapshot>;
  /** 读取需求编号及其当前已验证报价；不包含原始 wire 或交易证据。 */
  getBitfsDemand?(seedHashHex: string): Promise<MsFileBitfsDemandSnapshot>;
  /** 选择已验签报价并通过其关联 DataChannel 执行买方购买流程。 */
  startBitfsPurchase?(seedHashHex: string, sessionId: string, maxFullBlockPriceSatoshis?: MsFileSatoshiAmount): Promise<MsFileBitfsDemandSnapshot>;
  /** 在尚未产生付款签名时取消购买，并通过 Kind 12/13 协商回收池内余款。 */
  cancelBitfsPurchase?(seedHashHex: string, sessionId: string): Promise<MsFileBitfsDemandSnapshot>;
  /** 停止本地接收该需求的新报价；不会撤回已经发布的公开 Hash 请求。 */
  cancelBitfsDemand?(seedHashHex: string): Promise<void>;

  readonly connect: MsFileConnectGateway;
  readonly connectStream?: {
    follow(streamId: string, enabled: boolean): Promise<MsFileStreamSeedProgramSnapshot>;
    read(streamId: string, nodeId: string, offset: number, length: number, signal?: AbortSignal): Promise<MsFileStreamSeedReadResult>;
  };
  readonly connectContent?: {
    sellerStatus(): { ready: boolean };
    importFile(input: import("keymaster-connect/protocol").MsFileImportParams, signal?: AbortSignal): Promise<{ seedHashHex: string }>;
    readLocal(seedHashHex: string, signal?: AbortSignal): Promise<import("keymaster-connect/protocol").MsFileContentResult | undefined>;
    hasLocal(seedHashHex: string, signal?: AbortSignal): Promise<boolean>;
    readRange(seedHashHex: string, taskId: string | undefined, offset: number, length: number, signal: AbortSignal):
      Promise<import("keymaster-connect/protocol").MsFileContentRangeResult>;
    discover(seedHashHex: string, signal?: AbortSignal, manualPurchase?: boolean): Promise<MsFileBitfsDemandSnapshot>;
    snapshot(seedHashHex: string, signal?: AbortSignal, taskId?: string): Promise<MsFileBitfsDemandSnapshot>;
    purchase(seedHashHex: string, quote: MsFileBitfsQuoteView, signal?: AbortSignal, maxFullBlockPriceSatoshis?: string): Promise<MsFileBitfsDemandSnapshot>;
    setDownloadPrice(seedHashHex: string, taskId: string, maxFullBlockPriceSatoshis: string, signal: AbortSignal): Promise<void>;
  };
}

export type BitfsSettingsSnapshot = Pick<MsFileSettingsSnapshot, "sellerSettings" | "sellerRuntimeStatus" | "arbitrationServices">;
export type BitfsWindowService = Pick<MsFileService,
 "updateSellerSettings" | "getBitfsBuyerSettings" | "updateBitfsBuyerSettings" |
  "testArbitrationService" | "listBitfsArbitrations" | "operateBitfsArbitration" |
  "publishBitfsDemand" | "resumeBitfsDownload" | "getBitfsDemand" | "startBitfsPurchase" |
  "cancelBitfsPurchase" | "cancelBitfsDemand"
> & { getSettingsSnapshot(): Promise<BitfsSettingsSnapshot> };

export const BITFS_WINDOW_CAPABILITY = defineCapability<BitfsWindowService>({ kind: "local", id: "bitfs.window-service", version: "1" });

type ConnectContentPort = NonNullable<MsFileService["connectContent"]>;
export type MsFileConnectFiles = Pick<ConnectContentPort, "importFile" | "readLocal" | "hasLocal" | "readRange"> & {
  subscribeStored(listener: (seedHashHex: string) => void): () => void;
};
export type BitfsConnectService = Pick<ConnectContentPort, "sellerStatus" | "discover" | "snapshot" | "purchase" | "setDownloadPrice"> & {
  readRange: ConnectContentPort["readRange"];
  stream: NonNullable<MsFileService["connectStream"]>;
  getBuyerSettings(): Promise<MsFileBitfsBuyerSettings>;
};
export const MSFILE_CONNECT_FILES_CAPABILITY = defineCapability<MsFileConnectFiles>({
  kind: "local", id: "msfile.connect-files", version: "1",
});
export const BITFS_CONNECT_SERVICE_CAPABILITY = defineCapability<BitfsConnectService>({
  kind: "local", id: "bitfs.connect-service", version: "1",
});

export type MsFileFileService = Omit<MsFileService, Exclude<keyof BitfsWindowService, "getSettingsSnapshot"> | "connectContent" | "connectStream">;

export const MSFILE_SERVICE_CAPABILITY = defineCapability<MsFileFileService>({
  kind: "local",
  id: "msfile.service",
  version: "1",
});

/* ============== 错误码 ============== */

/**
 * 稳定公开错误码。supplier wire error code 保留为内部诊断，不直接外泄；
 * transport timeout/EOF/Reset 不转换为 absent 或 content_not_found。
 *
 * 供应商业务终态与网络失败分开表达（审查修复）：content_not_found /
 * rate_limited 是供应商给出的确定答复，不归入 transport_error。
 */
export type MsFileErrorCode =
  | "msfile_not_configured"
  | "msfile_unavailable"
  | "msfile_identity_required"
  | "msfile_supplier_not_found"
  | "msfile_supplier_disabled"
  | "msfile_invalid_hash"
  | "msfile_price_limit_exceeded"
  | "msfile_integrity_error"
  | "msfile_content_not_found"
  | "msfile_rate_limited"
  /** 供应商侧明确业务失败：price_already_committed / acquisition_failed / internal_error。 */
  | "msfile_supplier_error"
  | "msfile_transport_error"
  | "msfile_protocol_error"
  /** 播放器公共错误码；不把远端原始异常暴露给页面。 */
  | "msfile_media_configuration"
  | "msfile_media_network"
  | "msfile_media_amount"
  | "msfile_media_integrity"
  | "msfile_media_unsupported_container"
  | "msfile_media_unsupported_codec"
  | "msfile_media_browser_capability"
  | "msfile_media_decode_failed"
  | "msfile_media_cancelled";

/** 当前登录会话内已验签的文件需求；只存内存，最多二十条。 */
export interface MsFileHeardDemand {
  requestMessageId: string;
  requesterPublicKeyHex: string;
  seedHashHex: string;
  receivedAtMs: number;
  expiresAtMs: number;
  availability: "checking" | "available" | "missing";
  quoteStatus: "not-quoted" | "unmatched" | "preparing" | "quoted" | "failed";
  quotedAtMs: number | null;
  quoteMessage: string | null;
}
export interface MsFileDemandMonitorSnapshot {
  demands: MsFileHeardDemand[];
  lastReceivedAtMs: number | null;
  network: {
    channel: string;
    subscriptionPhase: string;
    error: string | null;
    suppliers: Array<{ supplierId: string; name: string; connectionState: string; receiving: boolean; subscribed: boolean; error: string | null }>;
  };
}
