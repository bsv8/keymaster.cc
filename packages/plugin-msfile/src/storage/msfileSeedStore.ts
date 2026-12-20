// MSFile 专用文件仓的种子编排层：只消费 Runtime 绑定仓句柄（MsFileVolume），
// 不接触任何路径存储。上传分块、摘要与种子哈希全部调用 `masterseed`
// (`keymaster-seed-v1`) 官方 SDK；本文件只编排：
//   - 源文件两遍读取（先算种子，再登记导入、写入缺失块、短事务提交）；
//   - 验货内容（购买/NAS）的块→种子顺序提交，远端建议名只取末级名放根目录；
//   - 按哈希读取完整内容、校验与已提交描述查询。

import {
  BLOCK_SIZE_BIGINT,
  ERROR_CODES,
  createSeed,
  expectedBlockSize,
  isMasterSeedError,
  readBlockHash,
  type RandomAccessSeed,
} from "masterseed";
import type { MsFileFileEntry, MsFileSeedStat, MsFileSourceType, MsFileVolume } from "@keymaster/contracts";
import { MsFileVolumeError, assertMsFileFileName } from "@keymaster/contracts";
import { sanitizeMsFileFilename } from "../fileAssembly.js";
import { normalizeMsFileMediaType } from "../filePreviewPolicy.js";
import type { CommitContent, MsFileSeedMeta, MsFileSeedReadResult, MsFileSeedSource, MsFileSeedStoreProgress, MsFileSeedUploadResult, MsFileSeedVerifyResult } from "../msfile/public/types.js";
export type { CommitContent, MsFileSeedEntry, MsFileSeedMeta, MsFileSeedReadResult, MsFileSeedSource, MsFileSeedStoreProgress, MsFileSeedUploadResult, MsFileSeedVerifyResult } from "../msfile/public/types.js";

export const MSFILE_SEED_BLOCK_WRITE_CONCURRENCY = 4;
/** 经 Worker 直读/直写块时的并行度；Provider 往返延迟是主要成本。 */
export const MSFILE_SEED_WORKER_BLOCK_CONCURRENCY = 8;
export const MSFILE_SEED_BLOCK_READ_CONCURRENCY = 4;

const HASH_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u;
const MAX_MEDIA_TYPE_BYTES = 255;
const UINT64_MAX = 0xffffffffffffffffn;
const DEFAULT_MEDIA_TYPE = "application/octet-stream";

/** 稳定错误码；页面按码映射 i18n，不解析 message。 */
export type MsFileSeedStoreErrorCode =
  | "invalid-hash"
  | "invalid-source"
  | "source-changed"
  | "missing-seed"
  | "missing-meta"
  | "missing-block"
  | "invalid-meta"
  | "invalid-name"
  | "already-exists"
  | "stale-import"
  | "not-found"
  | "file-changed"
  | "integrity"
  | "cancelled"
  | "storage"
  | "internal";

export class MsFileSeedStoreError extends Error {
  constructor(public readonly code: MsFileSeedStoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = "MsFileSeedStoreError";
  }
}

export function isMsFileSeedStoreError(value: unknown): value is MsFileSeedStoreError {
  return value instanceof MsFileSeedStoreError;
}

/** 已提交内容的按哈希描述（代表文件行派生）。 */
export interface MsFileLocalSeedDescriptor {
  meta: MsFileSeedMeta;
}

function fail(code: MsFileSeedStoreErrorCode, message: string): never {
  throw new MsFileSeedStoreError(code, message);
}

export function isMsFileSeedHashHex(value: unknown): value is string {
  return typeof value === "string" && HASH_HEX_PATTERN.test(value);
}

function assertSeedHashHex(value: string): string {
  if (!isMsFileSeedHashHex(value)) fail("invalid-hash", "seed hash must be 64 lower-case hex characters");
  return value;
}

// MasterSeed 清单由连续的 32 字节块键组成，读取键不需要重算内容摘要。
function seedLayout(bytes: Uint8Array) {
  if (bytes.byteLength % 32 !== 0) fail("invalid-source", "Seed 清单长度无效");
  return { seedSize: BigInt(bytes.byteLength), blockCount: BigInt(bytes.byteLength / 32) };
}

export function seedBlockHashes(seedBytes: Uint8Array): string[] {
  const hashes: string[] = [];
  for (let offset = 0; offset + 32 <= seedBytes.byteLength; offset += 32) {
    let hex = "";
    for (const byte of seedBytes.subarray(offset, offset + 32)) hex += byte.toString(16).padStart(2, "0");
    hashes.push(hex);
  }
  return hashes;
}

/** 把远端建议名收敛为安全末级名（购买/NAS 入库用）；无目录语义。 */
export function sanitizeMsFileSeedFileName(value: string, fallback: string): string {
  return sanitizeMsFileFilename(value, fallback);
}

/** 把浏览器提供的信息收敛为规范内允许的 mediaType。 */
export function normalizeMsFileSeedMediaType(value: string): string {
  const normalized = normalizeMsFileMediaType(value);
  if (normalized.length < 1 || normalized.length > MAX_MEDIA_TYPE_BYTES || !MEDIA_TYPE_PATTERN.test(normalized)) return DEFAULT_MEDIA_TYPE;
  return normalized;
}

function toStoreError(cause: unknown, fallback: MsFileSeedStoreErrorCode): MsFileSeedStoreError {
  if (isMsFileSeedStoreError(cause)) return cause;
  if (cause instanceof MsFileVolumeError) {
    switch (cause.code) {
      case "invalid-name": return new MsFileSeedStoreError("invalid-name", cause.message);
      case "already-exists": return new MsFileSeedStoreError("already-exists", cause.message);
      case "stale-import": return new MsFileSeedStoreError("stale-import", cause.message);
      case "not-found": return new MsFileSeedStoreError("not-found", cause.message);
      case "invalid-hash": return new MsFileSeedStoreError("invalid-hash", cause.message);
      case "cancelled": return new MsFileSeedStoreError("cancelled", cause.message);
      case "invalid-source": return new MsFileSeedStoreError("invalid-source", cause.message);
      case "invalid-description": return new MsFileSeedStoreError("invalid-source", cause.message);
      case "invalid-import": return new MsFileSeedStoreError("integrity", cause.message);
      case "import-not-found": return new MsFileSeedStoreError("stale-import", cause.message);
      default: return new MsFileSeedStoreError(fallback, cause.message);
    }
  }
  if (isMasterSeedError(cause)) {
    switch (cause.code) {
      case ERROR_CODES.ABORTED: return new MsFileSeedStoreError("cancelled", cause.message);
      case ERROR_CODES.READ_FAILED:
      case ERROR_CODES.WRITE_FAILED: return new MsFileSeedStoreError("storage", cause.message);
      default: return new MsFileSeedStoreError("integrity", cause.message);
    }
  }
  if (cause instanceof DOMException && cause.name === "AbortError") return new MsFileSeedStoreError("cancelled", cause.message);
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/abort|cancel/iu.test(message)) return new MsFileSeedStoreError("cancelled", message);
  return new MsFileSeedStoreError(fallback, message);
}

function checkSourceSize(source: MsFileSeedSource): void {
  if (source.size < 0n || source.size > UINT64_MAX) fail("invalid-source", "source size is out of range");
  if (source.size > BigInt(Number.MAX_SAFE_INTEGER)) fail("invalid-source", "source is too large for this browser");
}

function createSeedRandomAccess(seedBytes: Uint8Array): RandomAccessSeed {
  return {
    async readAt(offset: bigint, length: number): Promise<Uint8Array> {
      const start = Number(offset);
      const end = start + length;
      if (!Number.isSafeInteger(start) || start < 0 || length < 0 || end > seedBytes.byteLength) {
        throw new MsFileSeedStoreError("integrity", "seed offset is outside the seed file");
      }
      return seedBytes.subarray(start, end);
    },
  };
}

/**
 * 固定大小并发池。首个失败取消其余任务并保留原始错误；父信号取消时
 * 以 `cancelled` 收尾。空任务直接返回。
 */
async function runPool(
  count: number,
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (index: number, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (count <= 0) return;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  let next = 0;
  let firstError: unknown;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (controller.signal.aborted) return;
      const index = next;
      next += 1;
      if (index >= count) return;
      try {
        await worker(index, controller.signal);
      } catch (error) {
        firstError ??= error;
        controller.abort();
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, count) }, () => runWorker()));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (firstError !== undefined) throw firstError;
  if (signal?.aborted) fail("cancelled", "operation was cancelled");
}

async function createSeedBytesFromSource(
  source: MsFileSeedSource,
  signal: AbortSignal | undefined,
  onProgress: ((progress: MsFileSeedStoreProgress) => void) | undefined,
): Promise<{ seedBytes: Uint8Array; seedHashHex: string; sourceSize: bigint; seedSize: bigint; blockCount: bigint }> {
  const digests: Uint8Array[] = [];
  const totalBytes = source.size.toString();
  let readBytes = 0n;
  const countingStream = async function* (): AsyncIterable<Uint8Array> {
    for await (const chunk of source.stream({ ...(signal === undefined ? {} : { signal }) })) {
      if (!(chunk instanceof Uint8Array)) throw new MsFileSeedStoreError("invalid-source", "source stream yielded a non-Uint8Array chunk");
      readBytes += BigInt(chunk.byteLength);
      if (readBytes > source.size) throw new MsFileSeedStoreError("source-changed", "source grew while hashing");
      onProgress?.({ phase: "hashing", completedBytes: readBytes.toString(), totalBytes });
      yield chunk;
    }
  };
  const info = await createSeed(countingStream(), { write: (bytes) => { digests.push(bytes); } }, signal);
  if (info.sourceSize !== source.size || readBytes !== source.size) {
    throw new MsFileSeedStoreError("source-changed", "source size changed while hashing");
  }
  const seedSize = Number(info.seedSize);
  const seedBytes = new Uint8Array(seedSize);
  let offset = 0;
  for (const digest of digests) {
    seedBytes.set(digest, offset);
    offset += digest.byteLength;
  }
  if (offset !== seedSize) throw new MsFileSeedStoreError("internal", "seed assembly mismatch");
  return { seedBytes, seedHashHex: info.seedHashHex, sourceSize: info.sourceSize, seedSize: info.seedSize, blockCount: info.blockCount };
}

/** 仓首次使用时清理上轮中断的在途导入（候选不可见，只清登记与孤儿块）。 */
const recoveredVolumes = new WeakSet<MsFileVolume>();
export async function recoverVolumeImports(volume: MsFileVolume): Promise<void> {
  if (recoveredVolumes.has(volume)) return;
  recoveredVolumes.add(volume);
  try {
    // 所有权在引擎内判定：只清理确认失去所有者的登记，活跃导入不受影响。
    await volume.recoverStaleImports();
  } catch (cause) {
    recoveredVolumes.delete(volume);
    console.error("MSFile import recovery failed", cause);
  }
}

/** 先登记全部块引用（存在性检查前），关闭「检查后被回收」竞态窗口。 */
async function declareAllBlockRefs(
  volume: MsFileVolume,
  importId: string,
  seedHashHex: string,
  uniqueHashes: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  for (let start = 0; start < uniqueHashes.length; start += 64) {
    await volume.putImportBlocks(
      importId,
      seedHashHex,
      uniqueHashes.slice(start, start + 64).map((blockHashHex) => ({ blockHashHex })),
      signal,
    );
  }
}

async function alreadyPresentBlocks(volume: MsFileVolume, seedHashHex: string, hashes: readonly string[]): Promise<Set<string>> {
  const present = new Set<string>();
  for (let offset = 0; offset < hashes.length; offset += 64) {
    const chunk = hashes.slice(offset, offset + 64);
    for (const hash of await volume.hasBlocks(seedHashHex, chunk)) present.add(hash);
  }
  return present;
}

function uploadResult(file: MsFileFileEntry, meta: MsFileSeedMeta): MsFileSeedUploadResult {
  return { entry: { seedHashHex: file.seedHashHex, seedPresent: true, meta }, meta };
}

function metaFromFile(file: MsFileFileEntry, blockCount: number, seedSizeBytes: string): MsFileSeedMeta {
  return {
    seedHashHex: file.seedHashHex,
    fileName: file.fileName,
    description: file.description,
    mediaType: file.mediaType,
    fileSizeBytes: file.fileSizeBytes,
    blockCount,
    seedSizeBytes,
    storedAt: file.storedAt,
    sourceType: file.sourceType,
    sourcePublicKeyHex: file.sourcePublicKeyHex,
    createdAt: file.createdAt,
  };
}

function metaFromStat(stat: MsFileSeedStat): MsFileSeedMeta {
  return {
    seedHashHex: stat.seedHashHex,
    fileName: stat.fileName,
    description: stat.description,
    mediaType: stat.mediaType,
    fileSizeBytes: stat.fileSizeBytes,
    blockCount: stat.blockCount,
    seedSizeBytes: stat.seedSizeBytes,
    storedAt: stat.storedAt,
    sourceType: stat.sourceType,
    sourcePublicKeyHex: stat.sourcePublicKeyHex,
    createdAt: stat.createdAt,
  };
}

/**
 * 上传一个源文件：登记导入（不带路径语义）→ 流式算种子 → 跳过已存块写入
 * 缺失块 → 短事务按哈希提交。文件名原文保留；相同哈希再次导入默认报错
 * “文件已存在”，原记录（名称、注释、来源、时间、价格）不变。
 * 提交前候选不可见，失败不触碰已提交内容。
 */
export async function uploadToVolume(input: {
  volume: MsFileVolume;
  source: MsFileSeedSource;
  fileName?: string;
  description?: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt?: string;
  signal?: AbortSignal;
  onProgress?(progress: MsFileSeedStoreProgress): void;
}): Promise<{ file: MsFileFileEntry; seedHashHex: string }> {
  const { volume, source, signal, onProgress } = input;
  let registration: Awaited<ReturnType<MsFileVolume["beginImport"]>> | undefined;
  let candidateHash: string | undefined;
  try {
    await recoverVolumeImports(volume);
    checkSourceSize(source);
    const fileName = assertMsFileFileName(input.fileName ?? source.name);
    registration = await volume.beginImport();
    const seed = await createSeedBytesFromSource(source, signal, onProgress);
    candidateHash = seed.seedHashHex;
    await volume.declareImportCandidate(registration.importId, candidateHash);
    const positionHashes = seedBlockHashes(seed.seedBytes);
    const uniqueHashes = [...new Set(positionHashes)];
    await declareAllBlockRefs(volume, registration.importId, candidateHash, uniqueHashes, signal);
    const present = await alreadyPresentBlocks(volume, candidateHash, uniqueHashes);
    const missingPositions: number[] = [];
    const seenMissing = new Set<string>();
    positionHashes.forEach((hash, index) => {
      if (!present.has(hash) && !seenMissing.has(hash)) {
        seenMissing.add(hash);
        missingPositions.push(index);
      }
    });
    const randomAccess = createSeedRandomAccess(seed.seedBytes);
    let completedBlocks = 0;
    await runPool(missingPositions.length, MSFILE_SEED_BLOCK_WRITE_CONCURRENCY, signal, async (taskIndex, blockSignal) => {
      const blockIndex = missingPositions[taskIndex]!;
      const digest = await readBlockHash(randomAccess, seed.seedSize, BigInt(blockIndex), blockSignal);
      const expectedSize = Number(expectedBlockSize(seed.sourceSize, BigInt(blockIndex)));
      const bytes = await source.read(BigInt(blockIndex) * BLOCK_SIZE_BIGINT, expectedSize, { signal: blockSignal });
      if (bytes.byteLength !== expectedSize) throw new MsFileSeedStoreError("source-changed", "source block size changed while storing");
      await volume.putImportBlocks(registration!.importId, candidateHash!, [{ blockHashHex: digest.toHex(), bytes }], blockSignal);
      completedBlocks += 1;
      onProgress?.({
        phase: "storing-blocks",
        completedBytes: (completedBlocks === positionHashes.length ? seed.sourceSize : BigInt(completedBlocks) * BLOCK_SIZE_BIGINT).toString(),
        totalBytes: seed.sourceSize.toString(),
        completedBlocks,
        totalBlocks: positionHashes.length,
      });
    });
    const committed = await volume.commitImport({
      importId: registration.importId,
      seedHashHex: candidateHash,
      seedBytes: seed.seedBytes,
      fileName,
      fileSizeBytes: seed.sourceSize.toString(),
      blockCount: Number(seed.blockCount),
      mediaType: normalizeMsFileSeedMediaType(source.mediaType),
      ...(input.description === undefined ? {} : { description: input.description }),
      sourceType: input.sourceType,
      sourcePublicKeyHex: input.sourcePublicKeyHex,
      createdAt: input.createdAt ?? new Date().toISOString(),
    });
    if (committed.status === "existing") {
      fail("already-exists", "文件已存在：相同内容的 Seed Hash 已在系统仓中，本次导入未生效。");
    }
    return { file: committed.file, seedHashHex: candidateHash };
  } catch (cause) {
    if (registration) {
      try {
        await volume.abortImport(registration.importId, candidateHash);
      } catch (cleanupCause) {
        console.error("MSFile import cleanup failed", cleanupCause);
      }
    }
    throw toStoreError(cause, "storage");
  }
}

/**
 * 提交经 BitFS 买方验货后的 Seed/Block。
 *
 * 卖方建议名按原文保存（非法时回落安全名）；写入顺序为块 → 短事务提交，
 * 提交前不可见。相同哈希已在库时复用原记录（保留首次来源与元数据），
 * 不重复写入块内容。购买方公钥由调用方从原请求/任务恢复后传入。
 */
export async function commitVerifiedToVolume(input: CommitContent & { volume: MsFileVolume }): Promise<MsFileSeedUploadResult> {
  const { volume, signal } = input;
  const seedHashHex = input.seedHashHex;
  const blocksOption = "blocks" in input ? input.blocks : undefined;
  const readBlockFn = "readBlock" in input ? input.readBlock : undefined;
  const diskStagingId = "diskStagingId" in input ? input.diskStagingId : undefined;
  let registration: Awaited<ReturnType<MsFileVolume["beginImport"]>> | undefined;
  try {
    await recoverVolumeImports(volume);
    assertSeedHashHex(seedHashHex);
    const info = seedLayout(input.seedBytes);
    const totalBlocks = Number(info.blockCount);
    if (blocksOption && blocksOption.length !== totalBlocks) throw new MsFileSeedStoreError("integrity", "purchased block count does not match seed");
    let fileName: string;
    try {
      fileName = assertMsFileFileName(input.fileName);
    } catch {
      fileName = sanitizeMsFileSeedFileName(input.fileName, seedHashHex);
    }
    // 磁盘暂存路径：块已直落授权磁盘，按意图完成提交（不经浏览器暂存复制）。
    if (diskStagingId) {
      const committed = await volume.completeDiskStaging({
        stagingId: diskStagingId,
        seedBytes: input.seedBytes,
        fileName,
        mediaType: normalizeMsFileSeedMediaType(input.mediaType),
        createdAt: input.createdAt ?? new Date().toISOString(),
        sourceType: input.sourceType ?? "purchase",
        sourcePublicKeyHex: input.sourcePublicKeyHex,
        ...(input.directorySegments === undefined ? {} : { directorySegments: input.directorySegments }),
      });
      return uploadResult(committed.file, metaFromFile(committed.file, totalBlocks, String(input.seedBytes.byteLength)));
    }
    registration = await volume.beginImport();
    await volume.declareImportCandidate(registration.importId, seedHashHex);
    const positionHashes = seedBlockHashes(input.seedBytes);
    const uniqueHashes = [...new Set(positionHashes)];
    await declareAllBlockRefs(volume, registration.importId, seedHashHex, uniqueHashes, signal);
    const present = await alreadyPresentBlocks(volume, seedHashHex, uniqueHashes);
    const committedStat = await volume.statSeed(seedHashHex);
    // 每唯一块只取一次字节量尺寸：缺失块取自验货来源；readBlock 路径只量尺寸，
    // 组装时再经来源直读，不写入第二份浏览器暂存。
    const firstPositionByHash = new Map<string, number>();
    positionHashes.forEach((hash, index) => {
      if (!firstPositionByHash.has(hash)) firstPositionByHash.set(hash, index);
    });
    const sizeByHash = new Map<string, number>();
    const missingHashes = uniqueHashes.filter((hash) => !present.has(hash));
    const concurrency = readBlockFn ? 2 : MSFILE_SEED_BLOCK_WRITE_CONCURRENCY;
    await runPool(missingHashes.length, concurrency, signal, async (taskIndex, blockSignal) => {
      const blockHashHex = missingHashes[taskIndex]!;
      const index = firstPositionByHash.get(blockHashHex)!;
      const bytes = readBlockFn
        ? await readBlockFn(index, blockHashHex, blockSignal)
        : blocksOption![index];
      if (!(bytes instanceof Uint8Array)) throw new MsFileSeedStoreError("integrity", "purchased block is not bytes");
      if (bytes.byteLength > 256 * 1024) throw new MsFileSeedStoreError("integrity", "purchased block exceeds limit");
      sizeByHash.set(blockHashHex, bytes.byteLength);
      if (!readBlockFn) {
        await volume.putImportBlocks(registration!.importId, seedHashHex, [{ blockHashHex, bytes }], blockSignal);
      }
    });
    for (const blockHashHex of uniqueHashes) {
      if (sizeByHash.has(blockHashHex)) continue;
      if (blocksOption) {
        sizeByHash.set(blockHashHex, blocksOption[firstPositionByHash.get(blockHashHex)!]!.byteLength);
      } else if (committedStat) {
        sizeByHash.set(blockHashHex, (await volume.getBlock(seedHashHex, blockHashHex)).byteLength);
      } else {
        const index = firstPositionByHash.get(blockHashHex)!;
        const bytes = await readBlockFn!(index, blockHashHex, signal);
        if (!(bytes instanceof Uint8Array)) throw new MsFileSeedStoreError("integrity", "purchased block is not bytes");
        sizeByHash.set(blockHashHex, bytes.byteLength);
      }
    }
    let actualSize = 0n;
    for (const hash of positionHashes) actualSize += BigInt(sizeByHash.get(hash)!);
    const committed = await volume.commitImport({
      importId: registration.importId,
      seedHashHex,
      seedBytes: input.seedBytes,
      fileName,
      fileSizeBytes: actualSize.toString(),
      blockCount: totalBlocks,
      mediaType: normalizeMsFileSeedMediaType(input.mediaType),
      sourceType: input.sourceType ?? "purchase",
      sourcePublicKeyHex: input.sourcePublicKeyHex,
      createdAt: input.createdAt ?? new Date().toISOString(),
      ...(input.directorySegments === undefined ? {} : { directorySegments: input.directorySegments }),
      ...(readBlockFn ? {
        readBlockBytes: async (blockHashHex: string) => {
          const index = firstPositionByHash.get(blockHashHex);
          return index === undefined ? undefined : readBlockFn(index, blockHashHex, signal);
        },
      } : {}),
    });
    return uploadResult(committed.file, metaFromFile(committed.file, totalBlocks, String(input.seedBytes.byteLength)));
  } catch (cause) {
    if (registration) {
      try {
        await volume.abortImport(registration.importId, seedHashHex);
      } catch (cleanupCause) {
        console.error("MSFile purchased commit cleanup failed", cleanupCause);
      }
    }
    throw toStoreError(cause, "storage");
  }
}

/** 解析已验收 Seed 中按文件顺序排列的块键。 */
export async function inspectPurchasedMsFileSeed(input: {
  /** 文件 Seed Hash。 */
  seedHashHex: string;
  /** exact Seed 原文。 */
  seedBytes: Uint8Array;
}): Promise<{ blockHashesHex: string[]; seedSizeBytes: string }> {
  try {
    const info = seedLayout(input.seedBytes);
    if (info.blockCount > BigInt(Number.MAX_SAFE_INTEGER)) fail("invalid-source", "purchased seed block count is too large");
    const randomAccess = createSeedRandomAccess(input.seedBytes);
    const blockHashesHex: string[] = [];
    for (let index = 0; index < Number(info.blockCount); index += 1) {
      const digest = await readBlockHash(randomAccess, info.seedSize, BigInt(index));
      blockHashesHex.push(digest.toHex());
    }
    return { blockHashesHex, seedSizeBytes: info.seedSize.toString(10) };
  } catch (cause) {
    throw toStoreError(cause, "integrity");
  }
}

/** 只按键读取已提交描述，不枚举块。 */
export async function statVolumeSeed(input: {
  volume: MsFileVolume;
  seedHashHex: string;
  signal?: AbortSignal;
}): Promise<MsFileLocalSeedDescriptor | null> {
  try {
    const stat = await input.volume.statSeed(assertSeedHashHex(input.seedHashHex));
    return stat ? { meta: metaFromStat(stat) } : null;
  } catch (cause) {
    throw toStoreError(cause, "storage");
  }
}

/** 按 Seed 顺序读取块，保留重复位置。 */
export async function readVolumeSeed(input: {
  volume: MsFileVolume;
  seedHashHex: string;
  signal?: AbortSignal;
  onProgress?(progress: MsFileSeedStoreProgress): void;
}): Promise<MsFileSeedReadResult> {
  const { volume, signal, onProgress } = input;
  try {
    const seedHashHex = assertSeedHashHex(input.seedHashHex);
    const stat = await volume.statSeed(seedHashHex);
    if (!stat) throw new MsFileSeedStoreError("missing-meta", "seed metadata is missing");
    const meta: MsFileSeedMeta = metaFromStat(stat);
    let seedBytes: Uint8Array;
    try {
      seedBytes = await volume.getSeedBytes(seedHashHex);
    } catch {
      throw new MsFileSeedStoreError("missing-seed", "seed file is missing");
    }
    const positionHashes = seedBlockHashes(seedBytes);
    let blocks: Map<string, Uint8Array>;
    try {
      blocks = await volume.getBlocks(seedHashHex, [...new Set(positionHashes)]);
    } catch {
      throw new MsFileSeedStoreError("missing-block", "local Block 不存在");
    }
    const parts = positionHashes.map((hash) => blocks.get(hash)!);
    onProgress?.({ phase: "reading-blocks", completedBytes: meta.fileSizeBytes, totalBytes: meta.fileSizeBytes, completedBlocks: parts.length, totalBlocks: parts.length });
    return { meta, seedBytes, parts };
  } catch (cause) {
    throw toStoreError(cause, "storage");
  }
}

/** 校验条目：存在性与结构完整性检查，不计算 SHA-256。 */
export async function verifyVolumeSeed(input: {
  volume: MsFileVolume;
  seedHashHex: string;
  signal?: AbortSignal;
}): Promise<MsFileSeedVerifyResult> {
  try {
    return await input.volume.verifySeed(assertSeedHashHex(input.seedHashHex));
  } catch (cause) {
    throw toStoreError(cause, "storage");
  }
}
