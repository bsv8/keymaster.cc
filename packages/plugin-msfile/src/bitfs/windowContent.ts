// BitFS 已验暂存内容：按 Seed Hash 分行存于 OPFS bitfs-staging 区
// （<bitfs-staging-v2-<公钥>>/<seed>/seed.bin 与 blocks/<hash>.bin），与外部包
// 的 bitfs-staging/by-seed 路径共用同一物理布局。持有删除栅栏的句柄
// （仲裁恢复路径）在会话进入删除记录后改写 recovery_content 隔离行（SQLite），
// 迟到写入在会话行消失时拒绝。
import { validateStoragePublicKeyHex } from "@keymaster/contracts";
import type { SqliteDomainClient } from "@keymaster/contracts";
import type { MsFileContent } from "../msfileContent.js";
import { readBitfsDeletedHistory, withBitfsContentLock } from "./purchaseRetention.js";

const DOMAIN = "bitfs";

export interface BitfsWindowContentCommit {
  seedHashHex: string;
  fileName: string;
  mediaType: string;
  /** 购买方公钥（由调用方从原请求/任务恢复）。 */
  sourcePublicKeyHex: string;
  /** 物理落点子目录段；缺省由提交方按购买方决定（如 apps/<公钥>）。 */
  directorySegments?: readonly string[];
}

export interface BitfsWindowContentPart {
  seedHashHex: string;
  blockHashHex?: string;
  wire: Uint8Array;
}

export interface BitfsStagingFence {
  owner: string;
  seed: string;
  sessionId: string;
}

export interface BitfsStagingContent {
  getSeed(seedHashHex: string): Promise<Uint8Array | undefined>;
  getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array | undefined>;
  hasStaged(seedHashHex: string): Promise<boolean>;
  listStagedBlockSizes(seedHashHex: string): Promise<Array<{ blockHashHex: string; sizeBytes: number }>>;
  stage(input: BitfsWindowContentPart): Promise<void>;
  deleteStaged(seedHashHex: string): Promise<void>;
  /** 进行中的磁盘暂存意图（无磁盘暂存能力/未开启时 undefined）。 */
  diskStagingId?(seedHashHex: string): Promise<string | undefined>;
}

/** 磁盘暂存接线：内容端口 + 购买方公钥解析（任务恢复的购买方）。 */
export interface BitfsDiskStagingWiring {
  content: MsFileContent;
  ownerPublicKeyHex(): string | undefined;
}

/** Seed 中某 Block Hash 的全部出现序号（同 Hash 可重复出现，组装时须写入每个位置）。 */
export function bitfsSeedAllBlockIndexes(seedBytes: Uint8Array, blockHashHex: string): number[] {
  const indexes: number[] = [];
  for (let offset = 0, index = 0; offset + 32 <= seedBytes.byteLength; offset += 32, index += 1) {
    const hex = [...seedBytes.subarray(offset, offset + 32)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex === blockHashHex) indexes.push(index);
  }
  return indexes;
}

export function bitfsSeedBlockIndex(seedBytes: Uint8Array, blockHashHex: string): number {
  return bitfsSeedAllBlockIndexes(seedBytes, blockHashHex)[0] ?? -1;
}

/**
 * 任务级 Seed 位置索引：建图一次（紧凑排序存储：排序哈希字节阵列 +
 * 平行块序号阵列），查询走二进制查找（重复 Hash 相邻全量返回）。
 * 避免逐块重读/重扫整份 Seed（平方级 → 线性建图 + 对数查询）。
 */
export interface BitfsSeedBlockIndexMap {
  lookupAll(blockHashHex: string): number[];
}

export function buildBitfsSeedBlockIndex(seedBytes: Uint8Array): BitfsSeedBlockIndexMap {
  const count = Math.floor(seedBytes.byteLength / 32);
  const positions = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) positions[i] = i;
  const sortedPositions = [...positions].sort((a, b) => {
    const ao = a * 32;
    const bo = b * 32;
    for (let k = 0; k < 32; k += 1) {
      const diff = seedBytes[ao + k]! - seedBytes[bo + k]!;
      if (diff !== 0) return diff;
    }
    return a - b;
  });
  const sortedHashes = new Uint8Array(count * 32);
  const sortedIndexes = new Uint32Array(count);
  sortedPositions.forEach((position, i) => {
    sortedHashes.set(seedBytes.subarray(position * 32, position * 32 + 32), i * 32);
    sortedIndexes[i] = position;
  });
  const compareAt = (i: number, target: Uint8Array): number => {
    const base = i * 32;
    for (let k = 0; k < 32; k += 1) {
      const diff = sortedHashes[base + k]! - target[k]!;
      if (diff !== 0) return diff;
    }
    return 0;
  };
  return {
    lookupAll(blockHashHex: string): number[] {
      if (!/^[0-9a-f]{64}$/u.test(blockHashHex)) return [];
      const target = new Uint8Array(32);
      for (let i = 0; i < 32; i += 1) target[i] = Number.parseInt(blockHashHex.slice(i * 2, i * 2 + 2), 16);
      let lo = 0;
      let hi = count;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (compareAt(mid, target) < 0) lo = mid + 1;
        else hi = mid;
      }
      const out: number[] = [];
      for (let i = lo; i < count && compareAt(i, target) === 0; i += 1) out.push(sortedIndexes[i]!);
      return out.sort((a, b) => a - b);
    },
  };
}

export interface BitfsSeedBlockIndexCache {
  lookupAll(seedHashHex: string, blockHashHex: string, loadSeedBytes: () => Promise<Uint8Array | undefined>): Promise<number[]>;
}

/** 有界 LRU 缓存（默认最近 4 个 Seed）：任务运行期内建图一次，结束后随实例释放。 */
export function createBitfsSeedBlockIndexCache(maxSeeds = 4): BitfsSeedBlockIndexCache {
  const entries = new Map<string, BitfsSeedBlockIndexMap>();
  return {
    async lookupAll(seedHashHex, blockHashHex, loadSeedBytes) {
      let built = entries.get(seedHashHex);
      if (built) {
        entries.delete(seedHashHex);
        entries.set(seedHashHex, built);
      } else {
        const seedBytes = await loadSeedBytes();
        if (!seedBytes) return [];
        built = buildBitfsSeedBlockIndex(seedBytes);
        entries.set(seedHashHex, built);
        while (entries.size > maxSeeds) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      }
      return built.lookupAll(blockHashHex);
    },
  };
}

/** OPFS 暂存区原始操作（供 bitfsStorePort 的 bitfs-staging 路径共用同一布局）。 */
export interface BitfsOpfsStaging {
  getSeed(seedHashHex: string): Promise<Uint8Array | undefined>;
  putSeed(seedHashHex: string, bytes: Uint8Array): Promise<void>;
  getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array | undefined>;
  putBlock(seedHashHex: string, blockHashHex: string, bytes: Uint8Array): Promise<void>;
  deleteSeedStaging(seedHashHex: string): Promise<void>;
  listBlockHashes(seedHashHex: string): Promise<string[]>;
  hasStaged(seedHashHex: string): Promise<boolean>;
}

const HASH = /^[0-9a-f]{64}$/u;

function assertSeed(seedHashHex: string): string {
  if (!HASH.test(seedHashHex)) throw new Error("BitFS Seed Hash 无效");
  return seedHashHex;
}
function assertBlock(blockHashHex: string): string {
  if (!HASH.test(blockHashHex)) throw new Error("BitFS Block Hash 无效");
  return blockHashHex;
}

async function stagingRoot(publicKeyHex: () => string | undefined): Promise<FileSystemDirectoryHandle> {
  const gen = publicKeyHex();
  if (!gen) throw new Error("当前钱包身份不可用，无法访问 BitFS 暂存");
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(`bitfs-staging-v2-${validateStoragePublicKeyHex(gen)}`, { create: true });
}

async function readOptionalFile(dir: FileSystemDirectoryHandle, name: string): Promise<Uint8Array | undefined> {
  try {
    const handle = await dir.getFileHandle(name);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return undefined;
  }
}

async function writeFileBytes(dir: FileSystemDirectoryHandle, name: string, bytes: Uint8Array): Promise<void> {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes.slice() as Uint8Array<ArrayBuffer>);
    await writable.close();
  } catch (error) {
    try { await writable.abort(); } catch { /* 已中止 */ }
    throw error;
  }
}

export function createBitfsOpfsStaging(publicKeyHex: () => string | undefined): BitfsOpfsStaging {
  const seedDir = async (seed: string, create: boolean): Promise<FileSystemDirectoryHandle> => {
    const root = await stagingRoot(publicKeyHex);
    return root.getDirectoryHandle(seed, { create });
  };
  const blocksDir = async (seed: string, create: boolean): Promise<FileSystemDirectoryHandle> => {
    const dir = await seedDir(seed, create);
    return dir.getDirectoryHandle("blocks", { create });
  };
  return {
    async getSeed(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const dir = await seedDir(seed, false).catch(() => undefined);
      return dir ? readOptionalFile(dir, "seed.bin") : undefined;
    },
    async putSeed(seedHashHex, bytes) {
      const seed = assertSeed(seedHashHex);
      const dir = await seedDir(seed, true);
      await writeFileBytes(dir, "seed.bin", bytes);
    },
    async getBlock(seedHashHex, blockHashHex) {
      const seed = assertSeed(seedHashHex);
      const hash = assertBlock(blockHashHex);
      const dir = await blocksDir(seed, false).catch(() => undefined);
      return dir ? readOptionalFile(dir, `${hash}.bin`) : undefined;
    },
    async putBlock(seedHashHex, blockHashHex, bytes) {
      const seed = assertSeed(seedHashHex);
      const hash = assertBlock(blockHashHex);
      const dir = await blocksDir(seed, true);
      await writeFileBytes(dir, `${hash}.bin`, bytes);
    },
    async deleteSeedStaging(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const root = await stagingRoot(publicKeyHex);
      await root.removeEntry(seed, { recursive: true }).catch(() => undefined);
    },
    async listBlockHashes(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const dir = await blocksDir(seed, false).catch(() => undefined);
      if (!dir) return [];
      const hashes: string[] = [];
      const iterableDir = dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
      for await (const entry of iterableDir.values()) {
        if (entry.kind === "file" && entry.name.endsWith(".bin")) {
          const hash = entry.name.slice(0, -4);
          if (HASH.test(hash)) hashes.push(hash);
        }
      }
      return hashes.sort();
    },
    async hasStaged(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const dir = await seedDir(seed, false).catch(() => undefined);
      if (!dir) return false;
      if (await readOptionalFile(dir, "seed.bin") !== undefined) return true;
      const blocks = await blocksDir(seed, false).catch(() => undefined);
      if (!blocks) return false;
      const iterableBlocks = blocks as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
      for await (const entry of iterableBlocks.values()) {
        if (entry.kind === "file") return true;
      }
      return false;
    },
  };
}

export function createBitfsStagingContent(
  client: SqliteDomainClient,
  publicKeyHex: () => string | undefined,
  fence?: BitfsStagingFence,
  disk?: BitfsDiskStagingWiring,
): BitfsStagingContent {
  const staging = createBitfsOpfsStaging(publicKeyHex);
  const isFenced = async (): Promise<boolean> => {
    if (!fence) return false;
    return (await readBitfsDeletedHistory(client, fence.seed)).has(fence.sessionId);
  };
  const lockKey = fence ? `bitfs-content:${fence.owner}:${fence.seed}` : undefined;
  const withFence = async <T>(run: () => Promise<T>): Promise<T> =>
    lockKey === undefined ? run() : withBitfsContentLock(lockKey, run);
  const recoveryKey = (seedHashHex: string, blockHashHex: string | undefined): string =>
    blockHashHex === undefined ? `${seedHashHex}/seed` : `${seedHashHex}/blocks/${blockHashHex}`;
  const readRecovery = async (seed: string, blockHashHex: string | undefined): Promise<Uint8Array | undefined> => {
    const rows = await client.query(DOMAIN, "bitfs.getRecoveryContent", [fence!.sessionId, recoveryKey(seed, blockHashHex)]);
    const bytes = rows[0]?.bytes;
    return bytes instanceof Uint8Array ? bytes.slice() : undefined;
  };
  const diskEnabled = (): boolean => !fence && disk?.content.beginDiskStaging !== undefined && disk.ownerPublicKeyHex() !== undefined;
  // 本暂存实例的任务级 Seed 位置索引（建图一次，后续查表）。
  const seedIndexCache = createBitfsSeedBlockIndexCache();
  /** 已开磁盘暂存则复用；否则在有购买方身份时开启并迁移既有 OPFS 块。 */
  const ensureDiskStaging = async (seed: string): Promise<string | undefined> =>
    diskEnabled() ? ensureBitfsDiskStaging(disk!, staging, publicKeyHex, seed, seedIndexCache) : undefined;
  const diskBlockIndexes = async (seed: string, blockHashHex: string): Promise<number[]> =>
    seedIndexCache.lookupAll(seed, blockHashHex, () => staging.getSeed(seed));

  return {
    async getSeed(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      return withFence(async () => {
        if (fence && await isFenced()) return readRecovery(seed, undefined);
        return staging.getSeed(seed);
      });
    },
    async getBlock(seedHashHex, blockHashHex) {
      const seed = assertSeed(seedHashHex);
      const hash = assertBlock(blockHashHex);
      return withFence(async () => {
        if (fence && await isFenced()) return readRecovery(seed, hash);
        if (diskEnabled()) {
          const stagingId = await ensureDiskStaging(seed);
          if (stagingId) {
            // 重复 Hash 任一已落盘位置内容相同，按序取首个已登记字节。
            for (const index of await diskBlockIndexes(seed, hash)) {
              const bytes = await disk!.content.getDiskStagedBlock?.(stagingId, index).catch(() => undefined);
              if (bytes) return bytes;
            }
          }
        }
        return staging.getBlock(seed, hash);
      });
    },
    async hasStaged(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      if (await staging.hasStaged(seed)) return true;
      if (diskEnabled()) {
        return (await disk!.content.diskStagingIdForSeed?.(seed).catch(() => undefined)) !== undefined;
      }
      return false;
    },
    async listStagedBlockSizes(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const sizes: Array<{ blockHashHex: string; sizeBytes: number }> = [];
      const seen = new Set<string>();
      if (diskEnabled()) {
        const stagingId = await ensureDiskStaging(seed);
        if (stagingId) {
          for (const block of await disk!.content.listDiskStagedBlocks!(stagingId)) {
            if (seen.has(block.blockHashHex)) continue;
            const bytes = await disk!.content.getDiskStagedBlock?.(stagingId, block.blockIndex).catch(() => undefined);
            if (bytes) { sizes.push({ blockHashHex: block.blockHashHex, sizeBytes: bytes.byteLength }); seen.add(block.blockHashHex); }
          }
        }
      }
      for (const hash of await staging.listBlockHashes(seed)) {
        if (seen.has(hash)) continue;
        const bytes = await staging.getBlock(seed, hash);
        if (bytes) sizes.push({ blockHashHex: hash, sizeBytes: bytes.byteLength });
      }
      return sizes;
    },
    async stage(input) {
      const seed = assertSeed(input.seedHashHex);
      const hash = input.blockHashHex === undefined ? undefined : assertBlock(input.blockHashHex);
      return withFence(async () => {
        if (fence && await isFenced()) {
          const rows = await client.query(DOMAIN, "bitfs.getSession", [fence.sessionId]);
          if (!rows[0]) throw new Error("采购已删除，停止迟到内容写入");
          await client.execute(DOMAIN, "bitfs.upsertRecoveryContent", [fence.sessionId, recoveryKey(seed, hash), input.wire.slice()]);
          return;
        }
        if (hash === undefined) {
          await staging.putSeed(seed, input.wire);
          await ensureDiskStaging(seed);
        } else if (diskEnabled()) {
          const stagingId = await ensureDiskStaging(seed);
          const indexes = stagingId ? await diskBlockIndexes(seed, hash) : [];
          if (stagingId && indexes.length > 0) {
            try {
              // 同 Hash 每个出现位置都必须落盘（重复 Block 文件组装完整性）：
              // 一次批量提交同批合流，不逐位置串行等待。
              if (disk!.content.writeDiskStagedBlocks) {
                // 大量重复位置按 64/批顺序提交（下界另有批次/字节上限兜底）。
                for (let at = 0; at < indexes.length; at += 64) {
                  await disk!.content.writeDiskStagedBlocks(indexes.slice(at, at + 64).map((index) => ({ stagingId, blockIndex: index, blockHashHex: hash, bytes: input.wire })));
                }
              } else {
                for (const index of indexes) {
                  await disk!.content.writeDiskStagedBlock!({ stagingId, blockIndex: index, blockHashHex: hash, bytes: input.wire });
                }
              }
            } catch (cause) {
              // 已验块不得丢失：磁盘写入失败时保留到 OPFS 暂存，待后续迁移重试。
              console.error("BitFS disk staged write failed; block retained in OPFS staging", { seedHashHex: seed, blockHashHex: hash, cause });
              await staging.putBlock(seed, hash, input.wire);
            }
          } else {
            await staging.putBlock(seed, hash, input.wire);
          }
        } else {
          await staging.putBlock(seed, hash, input.wire);
        }
      });
    },
    async deleteStaged(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      if (diskEnabled()) {
        const stagingId = await disk!.content.diskStagingIdForSeed?.(seed).catch(() => undefined);
        if (stagingId) await disk!.content.abortDiskStaging?.(stagingId).catch(() => undefined);
      }
      await staging.deleteSeedStaging(seed);
    },
    async diskStagingId(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      if (!diskEnabled()) return undefined;
      return disk!.content.diskStagingIdForSeed?.(seed).catch(() => undefined);
    },
  };
}

export async function prepareBitfsWindowContent(
  content: BitfsStagingContent,
  commit: Pick<MsFileContent, "commit">,
  input: BitfsWindowContentCommit,
  signal?: AbortSignal,
): Promise<void> {
  const { seedHashHex, fileName, mediaType, sourcePublicKeyHex } = input;
  assertSeed(seedHashHex);
  const seedBytes = await content.getSeed(seedHashHex);
  if (!seedBytes) throw new Error("BitFS 入库缺少已验收 Seed");
  const diskStagingId = await content.diskStagingId?.(seedHashHex).catch(() => undefined);

  await commit.commit({
    seedHashHex, fileName, mediaType, seedBytes, signal, sourcePublicKeyHex,
    ...(input.directorySegments === undefined ? {} : { directorySegments: input.directorySegments }),
    ...(diskStagingId !== undefined
      ? { diskStagingId }
      : {
          async readBlock(_index: number, hash: string, blockSignal: AbortSignal | undefined) {
            void blockSignal;
            const block = await content.getBlock(seedHashHex, hash);
            if (!block) throw new Error(`BitFS 入库缺少已验收 Block：${hash}`);
            return block;
          },
        }),
  });
}

export async function stageBitfsWindowContent(
  content: BitfsStagingContent,
  input: BitfsWindowContentPart,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await content.stage(input);
}

export async function deleteBitfsOpfsBlock(
  publicKeyHex: () => string | undefined,
  seed: string,
  blockHashHex: string,
): Promise<void> {
  const gen = publicKeyHex();
  if (!gen) return;
  const root = await navigator.storage.getDirectory();
  const stagingRoot = await root.getDirectoryHandle(`bitfs-staging-v2-${validateStoragePublicKeyHex(gen)}`).catch(() => undefined);
  const seedDir = stagingRoot ? await stagingRoot.getDirectoryHandle(seed).catch(() => undefined) : undefined;
  const blocksDir = seedDir ? await seedDir.getDirectoryHandle("blocks").catch(() => undefined) : undefined;
  await blocksDir?.removeEntry(`${blockHashHex}.bin`).catch(() => undefined);
}

/**
 * 开启（或复用）某 Seed 的磁盘暂存，并把已有 OPFS 块迁移到位。
 * 严格顺序：写目标磁盘成功（卷层已校验哈希并登记进度）→ 才删除 OPFS 源块；
 * 任一写失败即停止迁移、保留全部未迁移 OPFS 块并返回已有暂存意图待重试，
 * 绝不删除未确认落盘的已购数据。已有意图时仍尝试迁移剩余 OPFS 块
 * （迁移幂等：重复写同一序号为相同字节覆盖）。
 */
export async function ensureBitfsDiskStaging(
  disk: BitfsDiskStagingWiring,
  staging: BitfsOpfsStaging,
  publicKeyHex: () => string | undefined,
  seed: string,
  seedIndexCache?: BitfsSeedBlockIndexCache,
): Promise<string | undefined> {
  if (!disk.content.beginDiskStaging || !disk.content.writeDiskStagedBlock || !disk.ownerPublicKeyHex()) return undefined;
  let stagingId = await disk.content.diskStagingIdForSeed?.(seed).catch(() => undefined);
  if (!stagingId) {
    const owner = disk.ownerPublicKeyHex();
    if (!owner) return undefined;
    const begun = await disk.content.beginDiskStaging({ seedHashHex: seed, sourcePublicKeyHex: owner }).catch(() => undefined);
    if (!begun) return undefined;
    stagingId = begun.stagingId;
  }
  let seedBytes: Uint8Array | undefined;
  let seedLoaded = false;
  const loadSeedBytes = async (): Promise<Uint8Array | undefined> => {
    if (!seedLoaded) {
      seedLoaded = true;
      seedBytes = await staging.getSeed(seed).catch(() => undefined);
    }
    return seedBytes;
  };
  // 分块迁移（每块至多 64 个序号写入）：块内按有限批次一次提交，底层合批
  // 只开一次流；整批成功才删该批 OPFS 源块，失败停迁移并保留未迁源块。
  const writeEntries = async (entries: Array<{ blockIndex: number; blockHashHex: string; bytes: Uint8Array }>): Promise<void> => {
    if (disk.content.writeDiskStagedBlocks) {
      await disk.content.writeDiskStagedBlocks(entries.map((e) => ({ stagingId, ...e })));
      return;
    }
    for (const e of entries) await disk.content.writeDiskStagedBlock!({ stagingId, ...e });
  };
  let chunk: Array<{ blockIndex: number; blockHashHex: string; bytes: Uint8Array }> = [];
  let chunkHashes: string[] = [];
  let chunkBytes = 0;
  const flushChunk = async (): Promise<boolean> => {
    if (!chunk.length) return true;
    try {
      await writeEntries(chunk);
    } catch (cause) {
      console.error("BitFS OPFS migration blocked; OPFS blocks retained", { seedHashHex: seed, blockHashHex: chunkHashes[0], cause });
      return false;
    }
    for (const migrated of chunkHashes) {
      await deleteBitfsOpfsBlock(publicKeyHex, seed, migrated).catch((cause) => {
        console.error("BitFS OPFS migrated block cleanup failed; disk copy confirmed", { seedHashHex: seed, blockHashHex: migrated, cause });
      });
    }
    chunk = [];
    chunkHashes = [];
    chunkBytes = 0;
    return true;
  };
  for (const blockHashHex of await staging.listBlockHashes(seed)) {
    const indexes = seedIndexCache
      ? await seedIndexCache.lookupAll(seed, blockHashHex, loadSeedBytes)
      : bitfsSeedAllBlockIndexes((await loadSeedBytes()) ?? new Uint8Array(), blockHashHex);
    if (!indexes.length) continue;
    const bytes = await staging.getBlock(seed, blockHashHex);
    if (!bytes) continue;
    for (const index of indexes) {
      chunk.push({ blockIndex: index, blockHashHex, bytes });
      chunkBytes += bytes.byteLength;
      // 批次在重复位置遍历中即时切分：至多 64 个位置 / 16 MiB 逻辑量。
      if (chunk.length >= 64 || chunkBytes >= 16 * 1024 * 1024) {
        if (!chunkHashes.includes(blockHashHex)) chunkHashes.push(blockHashHex);
        if (!(await flushChunk())) return stagingId;
      }
    }
    if (!chunkHashes.includes(blockHashHex)) chunkHashes.push(blockHashHex);
  }
  await flushChunk();
  return stagingId;
}
