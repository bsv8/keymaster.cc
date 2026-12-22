// MSFile 多桶服务：授权目录、轮询扫描与位置索引。
//
// 扫描算法（严格按设计）：桶内文件以 (文件名原文, 字节长度, 最后修改毫秒)
// 三项匹配——同路径三项一致直接复用；新路径命中本桶唯一 Seed 时只新增位置
// （复制与移动同处理，绝不凭单次发现猜测移动）；改名/变长/变时/无匹配/多候选
// 时重新生成；跨桶不匹配。整桶新增/移动匹配全部完成后再统一处理消失位置
// （收集候选、分批删除并对无引用 Seed 登记回收），与目录遍历顺序无关；
// 枚举失败的子树保留索引，根目录不可达整桶置 offline 停止售卖。
// 扫描按目录批量取位置比较：未变化文件零逐条数据库往返、零内容读取。
// 生成为两遍流式：第一遍逐块算哈希并写 OPFS 临时 Seed（结束得 Seed Hash 后
// 定名），第二遍按块序号分批建 Block KV，最后单事务发布 Seed + 位置。
// 完整文件只读不写：本服务从不修改用户磁盘（购买落盘在 BitFS 子批）。
// 扫描引起的可用性翻转（新增位置变可用 / 最后位置消失变不可用 / 权限丢失恢复）
// 经 onAvailabilityChange 统一通知售卖与采集链。
import { makeMsFileSearchName, makeMsFileSearchTokens, makeMsFileSizeKey, type SqliteDomainClient, type SqliteRow, type SqliteStep } from "@keymaster/contracts";
import { openMsFileKv, type MsFileBlockKv } from "@keymaster/runtime/storage";
import { IncrementalSha256, sha256 } from "../sha256.js";
import { MsFileOpfsSeedStore } from "./msfileOpfsSeedStore.js";

const BLOCK_SIZE = 256 * 1024;
const KV_BATCH_BLOCKS = 512;
const SCAN_POLL_INTERVAL_MS = 5 * 60_000;
const DOMAIN = "msfile";
const SKIP_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

export interface MsFileSeedStoreLike {
  exists(seedHashHex: string): Promise<boolean>;
  writeSeed(seedHashHex: string, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  writeSeedTemp(chunks: AsyncIterable<Uint8Array>): Promise<string>;
  finalizeTempSeed(token: string, seedHashHex: string): Promise<void>;
  abortTempSeed(token: string): Promise<void>;
  readBlockHashes(seedHashHex: string, startIndex: number, count: number): Promise<Uint8Array[]>;
  readSeedBytes(seedHashHex: string): Promise<Uint8Array>;
  seedSize(seedHashHex: string): Promise<number>;
  deleteSeed(seedHashHex: string): Promise<void>;
  writeStagingBlock(importId: string, blockHashHex: string, bytes: Uint8Array): Promise<void>;
  readStagingBlock(importId: string, blockHashHex: string): Promise<Uint8Array | undefined>;
  stagingBlockExists(importId: string, blockHashHex: string): Promise<boolean>;
  deleteStagingImport(importId: string): Promise<void>;
}

import type { MsFileBucketInfo, MsFileBucketScanResult } from "../msfile/public/msfileBucketService.js";
export type { MsFileBucketInfo, MsFileBucketScanResult } from "../msfile/public/msfileBucketService.js";

export interface MsFileAvailabilityChange {
  addedSeedHashes: string[];
  /** 扫描确认外部改名（同 Seed 新位置名与文件行名不一致）后已更新名称索引。 */
  updatedSeedHashes: string[];
  unreferencedSeedHashes: string[];
}

export interface MsFileBucketsDeps {
  client: SqliteDomainClient;
  kv: MsFileBlockKv | (() => Promise<MsFileBlockKv>);
  publicKeyHex: () => string | undefined;
  ownerPublicKeyHex: () => string | undefined;
  now?: () => number;
  seedStore?: (publicKeyHex: string) => MsFileSeedStoreLike;
  /** 扫描/移除桶引起的可用性翻转通知（提交后发出，失败只记日志）。 */
  onAvailabilityChange?: (change: MsFileAvailabilityChange) => void | Promise<void>;
  /** 整轮扫描（或移除桶登记回收）完成后回调：装配层据此有界消费 GC 任务。 */
  onScanComplete?: (bucketKey: string) => void | Promise<void>;
  /** 轮询周期入口（无论有无到期桶均触发）：装配层在此有界消费 GC 任务。 */
  onPollingCycle?: () => void | Promise<void>;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** 目录路径到位置行范围：根目录 [\"\", null)，子目录 [\"sub/\", \"sub0\")。 */
function dirRange(prefix: string): [string, string | null] {
  if (!prefix) return ["", null];
  return [`${prefix}/`, `${prefix}0`];
}

type PermissionCapableHandle = FileSystemHandle & {
  queryPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
  requestPermission?(descriptor?: { mode?: "read" | "readwrite" }): Promise<PermissionState>;
};

/** 实时查询句柄权限（只查不申请）；无权限 API 的句柄（如 OPFS 的部分实现）视为 granted。 */
async function queryPermissionState(
  handle: FileSystemHandle,
  mode: "read" | "readwrite",
): Promise<PermissionState | undefined> {
  const capable = handle as PermissionCapableHandle;
  if (typeof capable.queryPermission !== "function") return undefined;
  try {
    return await capable.queryPermission({ mode });
  } catch {
    return "denied";
  }
}

/**
 * 确保句柄权限：先查询，prompt 且允许申请时才请求（请求须在窗口用户手势中；
 * Worker 只查询不申请，见 listWritableBuckets）。无权限 API 视为 granted。
 */
async function ensurePermission(
  handle: FileSystemHandle,
  mode: "read" | "readwrite",
  allowPrompt: boolean,
): Promise<boolean> {
  const capable = handle as PermissionCapableHandle;
  if (typeof capable.queryPermission !== "function") return true;
  let state = await queryPermissionState(handle, mode);
  if (state === "granted") return true;
  if (state === "prompt" && allowPrompt && typeof capable.requestPermission === "function") {
    state = await capable.requestPermission({ mode }).catch(() => "denied" as PermissionState);
  }
  return state === "granted";
}

async function ensureReadPermission(handle: FileSystemHandle, allowPrompt: boolean): Promise<boolean> {
  return ensurePermission(handle, "read", allowPrompt);
}

async function ensureWritePermission(handle: FileSystemHandle, allowPrompt: boolean): Promise<boolean> {
  return ensurePermission(handle, "readwrite", allowPrompt);
}

interface ScannedFile {
  handle: FileSystemFileHandle;
  relativePath: string;
  fileName: string;
  file: File;
}

export function createMsFileBuckets(deps: MsFileBucketsDeps) {
  const now = deps.now ?? Date.now;
  let kvCache: Promise<MsFileBlockKv> | undefined;
  const kv = (): Promise<MsFileBlockKv> => {
    kvCache ??= typeof deps.kv === "function"
      ? Promise.resolve().then(() => (deps.kv as () => Promise<MsFileBlockKv>)())
      : Promise.resolve(deps.kv as MsFileBlockKv);
    return kvCache;
  };
  const seedStoreFor = (publicKeyHex: string): MsFileSeedStoreLike =>
    deps.seedStore ? deps.seedStore(publicKeyHex) : new MsFileOpfsSeedStore(publicKeyHex);

  function requirePublicKeyHex(): string {
    const publicKeyHex = deps.publicKeyHex()?.trim();
    if (!publicKeyHex) throw new Error("当前钱包身份不可用，无法操作文件桶");
    return publicKeyHex;
  }

  function requireOwner(): string {
    const owner = deps.ownerPublicKeyHex()?.trim().toLowerCase();
    if (!owner) throw new Error("当前钱包身份不可用，无法扫描文件桶");
    return owner;
  }

  /** 各桶独立的下一次轮询时刻（扫描结束 +5 分钟）；手动扫描同样刷新。 */
  const nextDueByBucket = new Map<string, number>();

  async function emitAvailability(addedSeedHashes: string[], unreferencedSeedHashes: string[], updatedSeedHashes: readonly string[] = []): Promise<void> {
    if (!addedSeedHashes.length && !unreferencedSeedHashes.length && !updatedSeedHashes.length) return;
    try {
      await deps.onAvailabilityChange?.({ addedSeedHashes, updatedSeedHashes: [...updatedSeedHashes], unreferencedSeedHashes });
    } catch (cause) {
      console.error("MSFile bucket availability notification failed", cause);
    }
  }

  async function countAvailableMany(seedBytesList: readonly Uint8Array[]): Promise<number[]> {
    const counts: number[] = [];
    for (let at = 0; at < seedBytesList.length; at += 512) {
      const chunk = seedBytesList.slice(at, at + 512);
      const results = await deps.client.transact(DOMAIN, chunk.map((seedBytes) => ({
        statementId: "msfile.countAvailableLocationsBySeed",
        params: [seedBytes],
      })));
      for (const result of results) counts.push(Number(result.rows[0]?.n ?? 0));
    }
    return counts;
  }

  async function countPlainMany(statementId: string, seedBytesList: readonly Uint8Array[]): Promise<number[]> {
    const counts: number[] = [];
    for (let at = 0; at < seedBytesList.length; at += 512) {
      const chunk = seedBytesList.slice(at, at + 512);
      const results = await deps.client.transact(DOMAIN, chunk.map((seedBytes) => ({ statementId, params: [seedBytes] })));
      for (const result of results) counts.push(Number(result.rows[0]?.n ?? 0));
    }
    return counts;
  }

  async function emitFlips(beforeCounts: ReadonlyMap<string, number>, updatedSeeds: ReadonlySet<string> = new Set()): Promise<void> {
    if (!beforeCounts.size && !updatedSeeds.size) return;
    const hexes = [...beforeCounts.keys()];
    const afterCounts = await countAvailableMany(hexes.map((hex) => hexToBytes(hex)));
    const added: string[] = [];
    const unreferenced: string[] = [];
    const afterByHex = new Map<string, number>();
    hexes.forEach((hex, index) => {
      const before = beforeCounts.get(hex)!;
      const after = afterCounts[index] ?? 0;
      afterByHex.set(hex, after);
      if (before === 0 && after > 0) added.push(hex);
      else if (before > 0 && after === 0) unreferenced.push(hex);
    });
    const updated = [...updatedSeeds].filter((hex) => (beforeCounts.get(hex) ?? 0) > 0 && (afterByHex.get(hex) ?? 0) > 0);
    await emitAvailability(added, unreferenced, updated);
  }

  /** 桶进入不可用状态（permission-lost/offline）并通知可用性收口；仅 online→不可用需通知。 */
  async function markBucketUnavailable(bucketKey: string, statusBefore: string, status: "permission-lost" | "offline"): Promise<void> {
    await deps.client.execute(DOMAIN, "msfile.updateBucketStatus", [status, bucketKey]);
    if (statusBefore !== "online") return;
    const seedRows = await deps.client.query(DOMAIN, "msfile.listSeedHashesByBucket", [bucketKey]);
    const seedBytesList = seedRows.map((row) => row.seed_hash as Uint8Array);
    if (!seedBytesList.length) return;
    const counts = await countAvailableMany(seedBytesList);
    const lost = seedRows.filter((_, index) => (counts[index] ?? 0) === 0).map((row) => bytesToHex(row.seed_hash as Uint8Array));
    await emitAvailability([], lost);
  }

  /**
   * 无引用 Seed 统一回收登记：全部物理位置消失后同事务删文件行与搜索
   * 令牌并登记 GC 任务（独立价保留在 BitFS 域）。扫描消失、原地替换失去
   * 最后位置、移除桶共用本逻辑，禁止只删位置留下孤儿文件行。
   */
  async function gcUnreferencedSeeds(seedBytesList: readonly Uint8Array[]): Promise<void> {
    if (!seedBytesList.length) return;
    const plainCounts = await countPlainMany("msfile.countLocationsBySeed", seedBytesList);
    const iso = new Date(now()).toISOString();
    for (let at = 0; at < seedBytesList.length; at += 512) {
      const steps: SqliteStep[] = [];
      for (let index = at; index < Math.min(at + 512, seedBytesList.length); index += 1) {
        if ((plainCounts[index] ?? 0) > 0) continue;
        const seedBytes = seedBytesList[index]!;
        steps.push(
          { statementId: "msfile.deleteFileRow", params: [seedBytes] },
          { statementId: "msfile.deleteSearchTokensBySeed", params: [seedBytes] },
          { statementId: "msfile.insertGcTask", params: [seedBytes, iso] },
        );
      }
      if (steps.length) await deps.client.transact(DOMAIN, steps);
    }
  }

  async function listBucketRows() {
    const rows = await deps.client.query(DOMAIN, "msfile.listBuckets");
    return rows.map((row) => ({
      bucketKey: String(row.bucket_key),
      name: String(row.name),
      status: String(row.status),
      lastScanAt: row.last_scan_at === null || row.last_scan_at === undefined ? null : Number(row.last_scan_at),
    }));
  }

  /** 原句柄的实时读写权限查询（只查不申请、不弹框）；句柄缺失或无权限 API 时字段缺省。 */
  async function livePermissions(bucketKey: string): Promise<{ readPermission?: PermissionState; writePermission?: PermissionState }> {
    const handle = await (await kv()).getBucketHandle(bucketKey).catch(() => undefined);
    if (!handle) return {};
    const readPermission = await queryPermissionState(handle, "read");
    const writePermission = await queryPermissionState(handle, "readwrite");
    return {
      ...(readPermission !== undefined ? { readPermission } : {}),
      ...(writePermission !== undefined ? { writePermission } : {}),
    };
  }

  async function bucketInfo(bucketKey: string): Promise<MsFileBucketInfo | undefined> {
    const rows = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
    if (!rows[0]) return undefined;
    const counts = await deps.client.query(DOMAIN, "msfile.countLocationsByBucket", [bucketKey]);
    return {
      bucketKey: String(rows[0].bucket_key),
      name: String(rows[0].name),
      status: String(rows[0].status),
      ...(await livePermissions(bucketKey)),
      lastScanAt: rows[0].last_scan_at === null || rows[0].last_scan_at === undefined ? null : Number(rows[0].last_scan_at),
      fileCount: Number(counts[0]?.n ?? 0),
    };
  }

  async function listBuckets(): Promise<MsFileBucketInfo[]> {
    const buckets = await listBucketRows();
    if (buckets.length === 0) return [];
    const counts = await deps.client.transact(DOMAIN, buckets.map((b) => ({
      statementId: "msfile.countLocationsByBucket",
      params: [b.bucketKey],
    })));
    return await Promise.all(buckets.map(async (bucket, index) => ({
      ...bucket,
      ...(await livePermissions(bucket.bucketKey)),
      fileCount: Number(counts[index]?.rows[0]?.n ?? 0),
    })));
  }

  async function isSameOrAncestor(candidate: FileSystemHandle, target: FileSystemHandle): Promise<boolean> {
    const resolvable = candidate as FileSystemHandle & { resolve?: (other: FileSystemHandle) => Promise<string[] | null> };
    if (typeof resolvable.resolve !== "function") return false;
    try {
      const path = await resolvable.resolve(target);
      return Array.isArray(path);
    } catch {
      return false;
    }
  }

  async function authorize(handle: FileSystemDirectoryHandle, name?: string): Promise<MsFileBucketInfo> {
    requirePublicKeyHex();
    requireOwner();
    // 新增目录即登记为可写目录：直接确认读写权限（选择器以 readwrite 申请），未授予不登记。
    if (!await ensureWritePermission(handle, true)) throw new Error("未获得目录读写权限");
    const kvStore = await kv();
    for (const existing of await listBucketRows()) {
      const other = await kvStore.getBucketHandle(existing.bucketKey);
      if (!other) continue;
      if (await isSameOrAncestor(other, handle) || await isSameOrAncestor(handle, other)) {
        throw new Error("该目录与已有文件桶重复或嵌套，无法再次授权");
      }
    }
    const bucketKey = crypto.randomUUID();
    await kvStore.putBucketHandle(bucketKey, handle);
    const displayName = name?.trim() || handle.name || "bucket";
    try {
      await deps.client.execute(DOMAIN, "msfile.insertBucket", [bucketKey, displayName, "online"]);
    } catch (error) {
      await kvStore.deleteBucketHandle(bucketKey).catch(() => undefined);
      throw error;
    }
    await scanBucket(bucketKey, { manual: true });
    const info = await bucketInfo(bucketKey);
    if (!info) throw new Error("文件桶登记失败");
    return info;
  }

  async function removeBucket(bucketKey: string): Promise<void> {
    nextDueByBucket.delete(bucketKey);
    const kvStore = await kv();
    const seedRows = await deps.client.query(DOMAIN, "msfile.listSeedHashesByBucket", [bucketKey]);
    const seedBytesList = seedRows.map((row) => row.seed_hash as Uint8Array);
    await kvStore.deleteBucketHandle(bucketKey).catch(() => undefined);
    // 移除桶从不删除桶内用户磁盘文件，只删句柄、位置与桶行（#9：可用性随之收口）。
    await deps.client.transact(DOMAIN, [
      { statementId: "msfile.deleteLocationsByBucket", params: [bucketKey] },
      { statementId: "msfile.deleteBucket", params: [bucketKey] },
    ]);
    if (seedBytesList.length) {
      const availableCounts = await countAvailableMany(seedBytesList);
      // 无任何物理位置的 Seed：统一回收登记（删文件行/令牌+GC 任务）。
      await gcUnreferencedSeeds(seedBytesList);
      const lost = seedRows.filter((_, index) => (availableCounts[index] ?? 0) === 0).map((row) => bytesToHex(row.seed_hash as Uint8Array));
      await emitAvailability([], lost);
    }
    // 无桶可扫时同样消费 GC：移除桶登记回收后立即触发有界消费钩子。
    await notifyScanComplete(bucketKey);
  }

  async function notifyScanComplete(bucketKey: string): Promise<void> {
    try {
      await deps.onScanComplete?.(bucketKey);
    } catch (cause) {
      console.error("MSFile scan-complete hook failed", cause);
    }
  }

  /** 两句柄是否同一目录条目：优先 isSameEntry，回退双向 resolve 均为空路径。 */
  async function isSameDirectoryEntry(a: FileSystemHandle, b: FileSystemHandle): Promise<boolean> {
    const ah = a as FileSystemHandle & { isSameEntry?: (other: FileSystemHandle) => Promise<boolean> };
    const bh = b as FileSystemHandle & { isSameEntry?: (other: FileSystemHandle) => Promise<boolean> };
    if (typeof ah.isSameEntry === "function") {
      try { return await ah.isSameEntry(b); } catch { return false; }
    }
    if (typeof bh.isSameEntry === "function") {
      try { return await bh.isSameEntry(a); } catch { return false; }
    }
    const resolveOf = async (from: FileSystemHandle, to: FileSystemHandle): Promise<string[] | null> => {
      const resolvable = from as FileSystemHandle & { resolve?: (other: FileSystemHandle) => Promise<string[] | null> };
      if (typeof resolvable.resolve !== "function") return null;
      try { return await resolvable.resolve(to); } catch { return null; }
    };
    const ab = await resolveOf(a, b);
    if (Array.isArray(ab) && ab.length === 0) return true;
    const ba = await resolveOf(b, a);
    return Array.isArray(ba) && ba.length === 0;
  }

  /**
   * 针对已有桶重新授权：必须先核对所选目录与原桶句柄为同一目录条目
   * （isSameEntry/resolve），原句柄缺失或不一致一律拒绝继承原桶索引，
   * 引导移除旧桶后重新授权；验证通过才以同一 bucketKey 替换句柄补扫，
   * 原物理位置、Seed 关联与来源记录全部保留。
   */
  async function reauthorize(bucketKey: string, handle: FileSystemDirectoryHandle): Promise<MsFileBucketInfo> {
    requirePublicKeyHex();
    requireOwner();
    const existing = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
    if (!existing[0]) throw new Error("文件桶不存在");
    const kvStore = await kv();
    const previous = await kvStore.getBucketHandle(bucketKey).catch(() => undefined);
    if (!previous) {
      throw new Error("无法确认原目录身份（原目录句柄不可用），不能沿用原桶索引；请移除该桶后重新授权目录");
    }
    if (!(await isSameDirectoryEntry(previous, handle))) {
      throw new Error("所选目录与原桶目录不是同一目录，无法重新授权；如需改用新目录，请先移除旧桶再重新授权");
    }
    if (!await ensureWritePermission(handle, true)) throw new Error("未获得目录读写权限");
    for (const other of await listBucketRows()) {
      if (other.bucketKey === bucketKey) continue;
      const otherHandle = await kvStore.getBucketHandle(other.bucketKey);
      if (!otherHandle) continue;
      if (await isSameOrAncestor(otherHandle, handle) || await isSameOrAncestor(handle, otherHandle)) {
        throw new Error("该目录与已有文件桶重复或嵌套，无法再次授权");
      }
    }
    await kvStore.putBucketHandle(bucketKey, handle);
    await scanBucket(bucketKey, { manual: true });
    const info = await bucketInfo(bucketKey);
    if (!info) throw new Error("文件桶登记失败");
    return info;
  }

  /**
   * 用已保存的原始句柄恢复读写权限：浏览器在「此前授予过、本次经用户手势请求」时会提供
   * 长期授权选项（每次访问都允许）。成功后补扫恢复原桶（位置/索引/价格关联全部保留）；
   * 浏览器未授予时明确拒绝并由页面回退重新选择目录（走 reauthorize 身份校验）；原句柄缺失则以 bucket-handle-missing 拒绝（无法验证身份，页面只能引导移除后重新登记）。
   * 本函数必须在窗口用户手势中调用（Worker 无手势，不能申请）。
   */
  async function restoreBucketPermission(bucketKey: string): Promise<MsFileBucketInfo> {
    requirePublicKeyHex();
    requireOwner();
    const existing = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
    if (!existing[0]) throw new Error("文件桶不存在");
    const handle = await (await kv()).getBucketHandle(bucketKey);
    if (!handle) {
      // 身份校验所需原句柄已丢失：重新选择同一目录也必然无法通过校验，界面不得提供该路径，
      // 只引导移除该桶后按新目录重新登记（带 code 供页面区分失败类型）。
      throw Object.assign(
        new Error("原始目录句柄不可用，无法验证该目录身份；请移除该桶后重新授权目录"),
        { code: "bucket-handle-missing" },
      );
    }
    if (!await ensureWritePermission(handle, true)) {
      throw new Error("浏览器未授予该目录的读写权限；请在浏览器授权窗口中允许访问，或重新选择目录");
    }
    await scanBucket(bucketKey, { manual: true });
    const info = await bucketInfo(bucketKey);
    if (!info) throw new Error("文件桶登记失败");
    return info;
  }

  async function generateSeed(
    publicKeyHex: string,
    file: File,
  ): Promise<{ seedHashHex: string; seedHashBytes: Uint8Array; blockCount: number }> {
    const store = seedStoreFor(publicKeyHex);
    const blockCount = file.size === 0 ? 0 : Math.ceil(file.size / BLOCK_SIZE);
    const hasher = new IncrementalSha256();
    let token: string | undefined;
    async function* hashChunks(): AsyncIterable<Uint8Array> {
      let buffered: Uint8Array[] = [];
      let bufferedBytes = 0;
      for (let index = 0; index < blockCount; index += 1) {
        const start = index * BLOCK_SIZE;
        const end = Math.min(start + BLOCK_SIZE, file.size);
        const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
        const blockHash = await sha256(bytes);
        hasher.update(blockHash);
        buffered.push(blockHash);
        bufferedBytes += blockHash.byteLength;
        if (buffered.length >= KV_BATCH_BLOCKS) {
          const chunk = new Uint8Array(bufferedBytes);
          let offset = 0;
          for (const part of buffered) { chunk.set(part, offset); offset += part.byteLength; }
          buffered = [];
          bufferedBytes = 0;
          yield chunk;
        }
      }
      if (buffered.length) {
        const chunk = new Uint8Array(bufferedBytes);
        let offset = 0;
        for (const part of buffered) { chunk.set(part, offset); offset += part.byteLength; }
        yield chunk;
      }
    }
    try {
      token = await store.writeSeedTemp(hashChunks());
      const seedHashBytes = hasher.digest();
      const seedHashHex = bytesToHex(seedHashBytes);
      await store.finalizeTempSeed(token, seedHashHex);
      token = undefined;
      const kvStore = await kv();
      for (let start = 0; start < blockCount; start += KV_BATCH_BLOCKS) {
        const hashes = await store.readBlockHashes(seedHashHex, start, Math.min(KV_BATCH_BLOCKS, blockCount - start));
        if (hashes.length) {
          await kvStore.putBlockIndexes(seedHashBytes, hashes.map((blockHash, i) => ({ blockHash, blockIndex: start + i })));
        }
      }
      return { seedHashHex, seedHashBytes, blockCount };
    } catch (error) {
      if (token) await store.abortTempSeed(token).catch(() => undefined);
      throw error;
    }
  }

  interface ScanOutcome { scannedFiles: number; reused: number; generated: number; removed: number; errors: number }

  interface MetadataAdoption { description: string; sourceType: string; sourcePublicKeyHex: string }

  /** 读取保留的业务元数据（描述/来源）；无记录返回 undefined（按扫描导入归属）。 */
  async function loadMetadataAdoption(seedBytes: Uint8Array): Promise<MetadataAdoption | undefined> {
    const rows = await deps.client.query(DOMAIN, "msfile.getFileMetadata", [seedBytes]);
    if (!rows[0]) return undefined;
    return {
      description: String(rows[0].description ?? ""),
      sourceType: String(rows[0].source_type),
      sourcePublicKeyHex: String(rows[0].source_public_key_hex),
    };
  }

  function fileRowSteps(seedHashBytes: Uint8Array, scanned: ScannedFile, createdAtMs: number, adoption?: MetadataAdoption): SqliteStep[] {
    const searchName = makeMsFileSearchName(scanned.fileName);
    const iso = new Date(createdAtMs).toISOString();
    return [
      {
        statementId: "msfile.insertFileRowOrIgnore",
        params: [
          seedHashBytes, scanned.fileName, adoption?.description ?? "", scanned.file.type || "application/octet-stream",
          String(scanned.file.size), makeMsFileSizeKey(String(scanned.file.size)), searchName,
          Math.ceil(scanned.file.size / BLOCK_SIZE), String(Math.ceil(scanned.file.size / BLOCK_SIZE) * 32),
          adoption?.sourceType ?? "import", adoption?.sourcePublicKeyHex ?? requireOwner(), iso, iso,
        ],
      },
      ...makeMsFileSearchTokens(searchName).map((token) => ({
        statementId: "msfile.insertSearchToken",
        params: [token, seedHashBytes],
      })),
    ];
  }

  async function scanBucketInternal(bucketKey: string, options: { signal?: AbortSignal; mismatchPaths?: ReadonlySet<string> }): Promise<MsFileBucketScanResult> {
    const publicKeyHex = requirePublicKeyHex();
    const owner = requireOwner();
    const bucketRows = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
    if (!bucketRows[0]) throw new Error("文件桶不存在");
    const statusBefore = String(bucketRows[0].status);
    const kvStore = await kv();
    const handle = await kvStore.getBucketHandle(bucketKey);
    if (!handle) {
      await markBucketUnavailable(bucketKey, statusBefore, "permission-lost");
      return { bucketKey, status: "permission-lost", scannedFiles: 0, reused: 0, generated: 0, removed: 0, errors: 1 };
    }
    // 启动/轮询/手动扫描只查不申请：读权限是扫描与售卖的门禁；写权限为 prompt/denied 时
    // 仍可扫描读取（暂停写入由 listWritableBuckets 的实时查询收口，界面据 bucketInfo 展示）。
    if (!await ensureReadPermission(handle, false)) {
      await markBucketUnavailable(bucketKey, statusBefore, "permission-lost");
      return { bucketKey, status: "permission-lost", scannedFiles: 0, reused: 0, generated: 0, removed: 0, errors: 1 };
    }

    const outcome: ScanOutcome = { scannedFiles: 0, reused: 0, generated: 0, removed: 0, errors: 0 };
    // 可用性翻转检测：首次触碰某 Seed 前记录其可用位置数，扫描尾比对。
    const beforeCounts = new Map<string, number>();
    const rememberSeed = async (seedBytes: Uint8Array): Promise<void> => {
      const hex = bytesToHex(seedBytes);
      if (beforeCounts.has(hex)) return;
      const rows = await deps.client.query(DOMAIN, "msfile.countAvailableLocationsBySeed", [seedBytes]);
      beforeCounts.set(hex, Number(rows[0]?.n ?? 0));
    };
    if (statusBefore === "permission-lost" || statusBefore === "offline") {
      // 本桶恢复在线后，其 Seed 可能从不可用变可用：在状态翻转前预记基线。
      const seedRows = await deps.client.query(DOMAIN, "msfile.listSeedHashesByBucket", [bucketKey]);
      for (const row of seedRows) await rememberSeed(row.seed_hash as Uint8Array);
    }

    const visitedDirs = new Set<string>();
    const failedPrefixes: string[] = [];
    // 消失位置候选整桶统一处理：全程只增/只改不删，遍历结束后分批删除
    // 并回收无引用 Seed（跨目录移动的匹配与遍历顺序无关）。
    const pendingDeletions: Array<{ relativePath: string; seedBytes: Uint8Array }> = [];
    const possiblyUnreferenced = new Set<string>();
    // 本轮新增位置的 Seed→扫描文件名（外部改名识别与名称索引更新用）。
    const newLocationNames = new Map<string, string>();
    const renamedSeeds = new Set<string>();
    let sawUnavailable = false;
    const failedFilePaths: Array<{ relativePath: string; seedBytes?: Uint8Array }> = [];
    const underFailedPrefix = (dirPrefix: string): boolean =>
      failedPrefixes.some((failed) => failed === "" || dirPrefix === failed || dirPrefix.startsWith(`${failed}/`));

    const processFile = async (scanned: ScannedFile, existingRow: SqliteRow | undefined): Promise<void> => {
      outcome.scannedFiles += 1;
      const { file } = scanned;
      // 已被实际读校验确认错误的位置：跳过原位置与同桶三项匹配，强制重生成。
      const forceRegenerate = options.mismatchPaths?.has(scanned.relativePath) ?? false;
      const existingTripleMatches = !forceRegenerate && existingRow
        && String(existingRow.file_name) === scanned.fileName
        && Number(existingRow.size_bytes) === file.size
        && Number(existingRow.last_modified_ms) === file.lastModified;
      if (existingTripleMatches) {
        outcome.reused += 1;
        return;
      }
      const matches = await deps.client.query(DOMAIN, "msfile.findLocationMatches", [
        bucketKey, scanned.fileName, file.size, file.lastModified,
      ]);
      const distinctSeeds = new Map<string, Uint8Array>();
      for (const row of matches) {
        const seedBytes = row.seed_hash as Uint8Array;
        distinctSeeds.set(bytesToHex(seedBytes), seedBytes);
      }
      if (distinctSeeds.size === 1 && !forceRegenerate) {
        const seedBytes = [...distinctSeeds.values()][0]!;
        await rememberSeed(seedBytes);
        newLocationNames.set(bytesToHex(seedBytes), scanned.fileName);
        const adoption = await loadMetadataAdoption(seedBytes);
        const publishSteps = fileRowSteps(seedBytes, scanned, now(), adoption);
        if (existingRow && bytesToHex(existingRow.seed_hash as Uint8Array) !== bytesToHex(seedBytes)) {
          // 原地内容三项变化且命中其它位置的 Seed：替换本位置归属。
          await rememberSeed(existingRow.seed_hash as Uint8Array);
          possiblyUnreferenced.add(bytesToHex(existingRow.seed_hash as Uint8Array));
          await deps.client.transact(DOMAIN, [
            { statementId: "msfile.deleteLocation", params: [bucketKey, scanned.relativePath] },
            { statementId: "msfile.insertLocation", params: [bucketKey, scanned.relativePath, scanned.fileName, file.size, file.lastModified, seedBytes] },
            ...publishSteps,
          ]);
        } else if (existingRow) {
          // 同路径同 Seed、三项变化：只更新三项，不动归属。
          await deps.client.transact(DOMAIN, [
            { statementId: "msfile.updateLocationTriples", params: [scanned.fileName, file.size, file.lastModified, bucketKey, scanned.relativePath] },
            ...publishSteps,
          ]);
        } else {
          // 新路径命中唯一 Seed：只新增位置。复制与移动同处理——原位置若仍在
          // 会在清理阶段保留，移动的旧位置随后按「目录内未见」删除，不在此猜测。
          await deps.client.transact(DOMAIN, [
            { statementId: "msfile.insertLocation", params: [bucketKey, scanned.relativePath, scanned.fileName, file.size, file.lastModified, seedBytes] },
            ...publishSteps,
          ]);
        }
        outcome.reused += 1;
        return;
      }
      const generated = await generateSeed(publicKeyHex, file);
      await rememberSeed(generated.seedHashBytes);
      newLocationNames.set(generated.seedHashHex, scanned.fileName);
      if (existingRow) {
        await rememberSeed(existingRow.seed_hash as Uint8Array);
        // 原位置归属被替换：旧 Seed 可能失去最后位置，整桶收尾统一回收。
        possiblyUnreferenced.add(bytesToHex(existingRow.seed_hash as Uint8Array));
      }
      const adoption = await loadMetadataAdoption(generated.seedHashBytes);
      const steps: SqliteStep[] = [];
      if (existingRow) steps.push({ statementId: "msfile.deleteLocation", params: [bucketKey, scanned.relativePath] });
      steps.push({
        statementId: "msfile.insertSeedOrIgnore",
        params: [
          generated.seedHashBytes, file.size, generated.blockCount,
          file.type || "application/octet-stream", scanned.fileName,
          adoption?.description ?? "", adoption?.sourceType ?? "import", adoption?.sourcePublicKeyHex ?? owner, now(),
        ],
      });
      steps.push({
        statementId: "msfile.insertLocation",
        params: [bucketKey, scanned.relativePath, scanned.fileName, file.size, file.lastModified, generated.seedHashBytes],
      });
      steps.push(...fileRowSteps(generated.seedHashBytes, scanned, now(), adoption));
      steps.push({ statementId: "msfile.insertFileMetadataIgnore", params: [
        generated.seedHashBytes, adoption?.description ?? "", adoption?.sourceType ?? "import", adoption?.sourcePublicKeyHex ?? owner,
      ] });
      steps.push({ statementId: "msfile.upsertBlockIndexState", params: [generated.seedHashBytes] });
      await deps.client.transact(DOMAIN, steps);
      outcome.generated += 1;
    };

    const walkDir = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
      const entries: FileSystemHandle[] = [];
      try {
        const iterableDir = dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
        for await (const entry of iterableDir.values()) {
          if (options.signal?.aborted) throw new Error("扫描已取消");
          entries.push(entry);
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        outcome.errors += 1;
        failedPrefixes.push(prefix);
        console.error("MSFile bucket scan directory failed; its locations are retained", { bucketKey, prefix, error });
        return;
      }
      visitedDirs.add(prefix);
      const [rangeStart, rangeEnd] = dirRange(prefix);
      const dirRows = await deps.client.query(DOMAIN, "msfile.listLocationsByDir", [bucketKey, rangeStart, rangeEnd, rangeEnd]);
      const directByName = new Map<string, SqliteRow>();
      for (const row of dirRows) {
        if (Number(row.available ?? 1) === 0) {
          // 本轮将恢复可用：先记翻转基线（收尾统一置 available=1）。
          sawUnavailable = true;
          await rememberSeed(row.seed_hash as Uint8Array);
        }
        const relative = String(row.relative_path).slice(rangeStart.length);
        if (relative.includes("/")) continue;
        directByName.set(relative, row);
      }
      const seenInDir = new Set<string>();
      const subdirs: Array<{ handle: FileSystemDirectoryHandle; name: string }> = [];
      for (const entry of entries) {
        if (options.signal?.aborted) throw new Error("扫描已取消");
        const name = entry.name;
        if (entry.kind === "directory") {
          subdirs.push({ handle: entry as FileSystemDirectoryHandle, name });
          continue;
        }
        if (entry.kind !== "file") continue;
        if (SKIP_NAMES.has(name) || name.startsWith("keymaster-inflight-")) continue;
        const relativePath = prefix ? `${prefix}/${name}` : name;
        seenInDir.add(name);
        try {
          const fileHandle = entry as FileSystemFileHandle;
          const file = await fileHandle.getFile();
          await processFile(
            { handle: fileHandle, relativePath, fileName: name, file },
            directByName.get(name),
          );
        } catch (error) {
          if (options.signal?.aborted) throw error;
          outcome.errors += 1;
          // 单文件读取/处理失败：记录待停用位置（收尾标记阶段统一置不可用）。
          const failedRow = directByName.get(name);
          failedFilePaths.push({ relativePath, seedBytes: failedRow?.seed_hash as Uint8Array | undefined });
          console.error("MSFile bucket scan file failed", { bucketKey, name, error });
        }
      }
      for (const subdir of subdirs) {
        await walkDir(subdir.handle, prefix ? `${prefix}/${subdir.name}` : subdir.name);
      }
      // 本目录消失候选只收集不删：整桶新增/移动匹配完成（全部目录走完）
      // 后才统一删除，避免旧目录先行清理导致移动文件失去匹配而重哈希。
      const stale = [...directByName.entries()].filter(([name]) => !seenInDir.has(name));
      for (const [, row] of stale) {
        const seedBytes = row.seed_hash as Uint8Array;
        await rememberSeed(seedBytes);
        pendingDeletions.push({ relativePath: String(row.relative_path), seedBytes });
      }
    };

    try {
      await walkDir(handle, "");
    } catch (error) {
      if (options.signal?.aborted) throw error;
      outcome.errors += 1;
      console.error("MSFile bucket scan failed", { bucketKey, error });
    }

    const rootFailed = failedPrefixes.includes("");
    if (!options.signal?.aborted && !rootFailed) {
      // 收尾收集：已删除目录的残留位置（父目录本轮未访问且不在失败子树内），
      // 与各目录消失候选合并，整桶匹配完成后统一删除+回收。
      let afterPath = "";
      for (;;) {
        const rows = await deps.client.query(DOMAIN, "msfile.listLocationPathsAfter", [bucketKey, afterPath, 512]);
        if (!rows.length) break;
        for (const row of rows) {
          const relativePath = String(row.relative_path);
          afterPath = relativePath;
          const slash = relativePath.lastIndexOf("/");
          const parentDir = slash >= 0 ? relativePath.slice(0, slash) : "";
          if (visitedDirs.has(parentDir) || underFailedPrefix(parentDir)) continue;
          const seedBytes = row.seed_hash as Uint8Array;
          await rememberSeed(seedBytes);
          pendingDeletions.push({ relativePath, seedBytes });
        }
        if (rows.length < 512) break;
      }
      // 子目录可用性标记（顺序不可颠倒）：先恢复本轮成功访问范围，
      // 最后统一停用失败子树与失败单文件——根目录范围覆盖全桶，
      // 若先停用后恢复，持续失败的子树会被根范围误置可用并反复翻转。
      if (sawUnavailable) {
        for (const prefix of visitedDirs) {
          const [start, end] = dirRange(prefix);
          await deps.client.execute(DOMAIN, "msfile.markLocationsAvailableByRange", [bucketKey, start, end, end]);
        }
      }
      for (const prefix of failedPrefixes) {
        if (prefix === "") continue;
        const [start, end] = dirRange(prefix);
        const seedRows = await deps.client.query(DOMAIN, "msfile.listSeedHashesByDirRange", [bucketKey, start, end, end]);
        for (const row of seedRows) await rememberSeed(row.seed_hash as Uint8Array);
        await deps.client.execute(DOMAIN, "msfile.markLocationsUnavailableByRange", [bucketKey, start, end, end]);
      }
      for (const failed of failedFilePaths) {
        if (failed.seedBytes) await rememberSeed(failed.seedBytes);
        await deps.client.execute(DOMAIN, "msfile.markLocationUnavailable", [bucketKey, failed.relativePath]);
      }
      for (let at = 0; at < pendingDeletions.length; at += 512) {
        const chunk = pendingDeletions.slice(at, at + 512);
        for (const item of chunk) possiblyUnreferenced.add(bytesToHex(item.seedBytes));
        await deps.client.transact(DOMAIN, chunk.map((item) => ({
          statementId: "msfile.deleteLocation",
          params: [bucketKey, item.relativePath],
        })));
        outcome.removed += chunk.length;
      }
      // 外部改名对账：本轮旧位置消失且同 Seed 已登记新位置名、与文件行名
      // 不一致时，更新文件行名称与搜索令牌（复制保留原名，不在此列）。
      if (possiblyUnreferenced.size && newLocationNames.size) {
        const candidates = [...possiblyUnreferenced].filter((hex) => newLocationNames.has(hex));
        if (candidates.length) {
          const plainCounts = await countPlainMany("msfile.countLocationsBySeed", candidates.map((hex) => hexToBytes(hex)));
          for (let index = 0; index < candidates.length; index += 1) {
            if ((plainCounts[index] ?? 0) === 0) continue;
            const seedHex = candidates[index]!;
            const seedBytes = hexToBytes(seedHex);
            const newName = newLocationNames.get(seedHex)!;
            const rows = await deps.client.query(DOMAIN, "msfile.getFileRow", [seedBytes]);
            if (!rows[0] || String(rows[0].file_name) === newName) continue;
            const searchName = makeMsFileSearchName(newName);
            await deps.client.transact(DOMAIN, [
              { statementId: "msfile.updateFileName", params: [newName, searchName, new Date(now()).toISOString(), seedBytes] },
              { statementId: "msfile.deleteSearchTokensBySeed", params: [seedBytes] },
              ...makeMsFileSearchTokens(searchName).map((token) => ({
                statementId: "msfile.insertSearchToken",
                params: [token, seedBytes],
              })),
            ]);
            renamedSeeds.add(seedHex);
          }
        }
      }
      // 位置消失（含替换失去最后位置）统一回收：删文件行/令牌并登记 GC。
      await gcUnreferencedSeeds([...possiblyUnreferenced].map((hex) => hexToBytes(hex)));
    }

    if (!options.signal?.aborted) {
      if (rootFailed) {
        // 根不可达（磁盘离线）：保留全部索引，整桶退出可用/售卖集合；
        // 恢复扫描根可达后重新置 online 并经可用性翻转重新发布。
        await markBucketUnavailable(bucketKey, statusBefore, "offline");
      } else if (outcome.errors === 0) {
        await deps.client.execute(DOMAIN, "msfile.updateBucketScan", ["online", now(), bucketKey]);
      } else if (statusBefore === "offline" || statusBefore === "permission-lost") {
        // 根可达且读权限已恢复（扫描能走到此处即已通过门禁）：局部文件/子树失败由位置级可用性收口，
        // 不得把整个桶继续留在不可写状态，否则反复重新授权也无法写。
        await deps.client.execute(DOMAIN, "msfile.updateBucketStatus", ["online", bucketKey]);
      }
    }
    await emitFlips(beforeCounts, renamedSeeds).catch((cause) => console.error("MSFile bucket availability flips failed", cause));
    if (!options.signal?.aborted) await notifyScanComplete(bucketKey);
    const bucketRowsAfter = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
    return {
      bucketKey,
      status: String(bucketRowsAfter[0]?.status ?? "online"),
      ...outcome,
    };
  }

  async function scanBucket(bucketKey: string, options: { signal?: AbortSignal; manual?: boolean; mismatchPaths?: ReadonlySet<string> } = {}): Promise<MsFileBucketScanResult> {
    try {
      const locks = (globalThis as { navigator?: Navigator }).navigator?.locks;
      if (!locks) {
        const result = await scanBucketInternal(bucketKey, options);
        if (!result.skipped) nextDueByBucket.set(bucketKey, now() + SCAN_POLL_INTERVAL_MS);
        return result;
      }
      const lockName = `keymaster.msfile.scan.${bucketKey}`;
      if (options.manual) {
        const result = await locks.request(lockName, { mode: "exclusive" }, async () => scanBucketInternal(bucketKey, options));
        nextDueByBucket.set(bucketKey, now() + SCAN_POLL_INTERVAL_MS);
        return result;
      }
      let result: MsFileBucketScanResult | undefined;
      await locks.request(lockName, { mode: "exclusive", ifAvailable: true }, async (lock) => {
        if (!lock) {
          const rows = await deps.client.query(DOMAIN, "msfile.getBucket", [bucketKey]);
          result = {
            bucketKey,
            status: String(rows[0]?.status ?? "online"),
            scannedFiles: 0, reused: 0, generated: 0, removed: 0, errors: 0, skipped: true,
          };
          return;
        }
        result = await scanBucketInternal(bucketKey, options);
      });
      if (result && !result.skipped) nextDueByBucket.set(bucketKey, now() + SCAN_POLL_INTERVAL_MS);
      return result!;
    } catch (error) {
      nextDueByBucket.set(bucketKey, now() + SCAN_POLL_INTERVAL_MS);
      throw error;
    }
  }

  async function scanAllBuckets(options: { signal?: AbortSignal; manual?: boolean } = {}): Promise<MsFileBucketScanResult[]> {
    const results: MsFileBucketScanResult[] = [];
    for (const bucket of await listBucketRows()) {
      if (options.signal?.aborted) break;
      try {
        results.push(await scanBucket(bucket.bucketKey, options));
      } catch (error) {
        console.error("MSFile bucket scan failed", { bucketKey: bucket.bucketKey, error });
        results.push({ bucketKey: bucket.bucketKey, status: bucket.status, scannedFiles: 0, reused: 0, generated: 0, removed: 0, errors: 1 });
      }
    }
    return results;
  }

  /** 每桶独立轮询（#20）：各自到点各自扫，有界并发 2 控制磁盘压力，大桶不拖小桶。 */
  function startPolling(signal: AbortSignal): void {
    void (async () => {
      while (!signal.aborted) {
        let waitMs = 30_000;
        try {
          const rows = await listBucketRows();
          const dueAt = now();
          const due = rows
            .filter((bucket) => (nextDueByBucket.get(bucket.bucketKey) ?? 0) <= dueAt)
            .map((bucket) => bucket.bucketKey);
          let cursor = 0;
          const workers = Array.from({ length: Math.min(2, due.length) }, async () => {
            while (cursor < due.length) {
              const bucketKey = due[cursor++]!;
              if (signal.aborted) return;
              try {
                await scanBucket(bucketKey, { signal });
              } catch (error) {
                console.error("MSFile bucket scan failed", { bucketKey, error });
                nextDueByBucket.set(bucketKey, now() + SCAN_POLL_INTERVAL_MS);
              }
            }
          });
          await Promise.all(workers);
          // 轮询周期入口：无论有无到期桶（含零桶），每周期允许消费一批 GC 任务。
          if (!signal.aborted) {
            try { await deps.onPollingCycle?.(); } catch (cause) { console.error("MSFile polling cycle hook failed", cause); }
          }
          if (!signal.aborted && rows.length) {
            const settledAt = now();
            const earliest = Math.min(...rows.map((bucket) => nextDueByBucket.get(bucket.bucketKey) ?? settledAt));
            waitMs = Math.max(1_000, Math.min(earliest - settledAt, 60_000));
          }
        } catch (error) {
          console.error("MSFile bucket polling failed", error);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    })();
  }

  let pickCounter = 0;

  /**
   * 可写桶候选（#13）：优先已有 apps/<公钥>/ 目录的桶，其余轮询；
   * 返回按尝试顺序排列的全部候选，供空间不足时逐桶回退。
   */
  async function listWritableBuckets(options: { sourcePublicKeyHex?: string; preferAppsDirectory?: boolean } = {}): Promise<Array<{ bucketKey: string; handle: FileSystemDirectoryHandle }>> {
    const kvStore = await kv();
    const diagnostics: Array<Record<string, unknown>> = [];
    const writable: Array<{ bucketKey: string; handle: FileSystemDirectoryHandle }> = [];
    for (const bucket of await listBucketRows()) {
      if (bucket.status !== "online") { diagnostics.push({ bucketKey: bucket.bucketKey, status: bucket.status }); continue; }
      const handle = await kvStore.getBucketHandle(bucket.bucketKey);
      if (!handle) { diagnostics.push({ bucketKey: bucket.bucketKey, status: bucket.status, hasHandle: false }); continue; }
      // Worker 只查询不申请：申请读写权限须在窗口用户手势中（authorize/restoreBucketPermission）；
      // 无手势的 requestPermission 在 Worker 中不会授予，只会把 prompt 误判为拒绝。
      const writeState = await queryPermissionState(handle, "readwrite");
      const isWritable = writeState === undefined || writeState === "granted";
      diagnostics.push({ bucketKey: bucket.bucketKey, status: bucket.status, hasHandle: true, writable: isWritable });
      if (isWritable) writable.push({ bucketKey: bucket.bucketKey, handle });
    }
    if (!writable.length) {
      console.error("MSFile listWritableBuckets: no writable bucket", { publicKeyHex: deps.publicKeyHex(), diagnostics });
      return [];
    }
    let preferred: typeof writable = [];
    const pubkey = options.sourcePublicKeyHex?.trim().toLowerCase();
    if (options.preferAppsDirectory && pubkey && /^[0-9a-f]{66}$/u.test(pubkey)) {
      for (const candidate of writable) {
        try {
          const appsDir = await candidate.handle.getDirectoryHandle("apps", { create: false });
          await appsDir.getDirectoryHandle(pubkey, { create: false });
          preferred.push(candidate);
        } catch { /* 无该公钥目录：非优先候选 */ }
      }
    }
    const pool = preferred.length ? preferred : writable;
    const start = pool.length ? pickCounter++ % pool.length : 0;
    const rotated = [...pool.slice(start), ...pool.slice(0, start)];
    const rest = writable.filter((c) => !rotated.includes(c));
    return [...rotated, ...rest];
  }

  async function pickWritableBucket(): Promise<{ bucketKey: string; handle: FileSystemDirectoryHandle } | undefined> {
    const [first] = await listWritableBuckets();
    return first;
  }

  return { authorize, reauthorize, restoreBucketPermission, listBuckets, removeBucket, scanBucket, scanAllBuckets, startPolling, pickWritableBucket, listWritableBuckets };
}

export type MsFileBuckets = ReturnType<typeof createMsFileBuckets>;

/** 便捷构造：按当前存储公钥打开 KV 并创建桶服务（窗口装配用）。 */
export function createMsFileBucketsForPublicKey(deps: Omit<MsFileBucketsDeps, "kv" | "seedStore"> & { kv?: MsFileBlockKv }): MsFileBuckets {
  return createMsFileBuckets({
    ...deps,
    kv: deps.kv ?? (async () => {
      const publicKeyHex = deps.publicKeyHex();
      if (!publicKeyHex) throw new Error("当前钱包身份不可用，无法打开文件桶存储");
      return openMsFileKv(publicKeyHex);
    }),
  });
}
