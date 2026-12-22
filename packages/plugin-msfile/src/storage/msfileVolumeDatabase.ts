// MSFile 唯一系统仓引擎（SQLite + OPFS Seed + Block KV 版）。
//
// 真值分工：文件元数据/搜索/导入/GC 在共享 SQLite 的 msfile 域；
// Seed 原始字节在 OPFS（按哈希寻址）；块反查在 Block KV；
// 完整文件字节只存在于用户授权磁盘的位置（locations）。
// 提交后内容经位置 + KV 序号 + 磁盘切片读取并校验块哈希。
// 崩溃恢复：OPFS/KV 先行、SQLite 发布单事务；未发布内容不可见，
// 桶内孤儿文件由轮询扫描自然收敛。
import type {
  BsvNetwork,
  MsFileCommitInput,
  MsFileCommitResult,
  MsFileDiskStagingBegin,
  MsFileDiskStagingComplete,
  MsFileFileEntry,
  MsFileImportRegistration,
  MsFileLocationEntry,
  MsFileSearchInput,
  MsFileSearchPage,
  MsFileSeedHashPage,
  MsFileSeedHashPageInput,
  MsFileSeedPage,
  MsFileSeedPageInput,
  MsFileSeedStat,
  MsFileSeedVerifyResult,
  MsFileSeedSummary,
  MsFileSourceOption,
  MsFileSourceType,
  MsFileStagingImport,
  MsFileVolume,
} from "@keymaster/contracts";
import {
  MSFILE_VOLUME_PAGE_LIMIT,
  MSFILE_VOLUME_PAGE_LIMIT_MAX,
  MsFileVolumeError,
  assertCanonicalUint64Decimal,
  assertMsFileDescription,
  assertMsFileFileName,
  isValidMsFileSourcePublicKeyHex,
  makeMsFileSearchName,
  makeMsFileSearchTokens,
  makeMsFileSizeKey,
  normalizeMsFileSearchQuery,
  type SqliteDomainClient,
  type SqliteRow,
  type SqliteStep,
} from "@keymaster/contracts";
import type { MsFileBlockKv } from "@keymaster/runtime/storage";
import { IncrementalSha256, sha256 } from "../sha256.js";
import { MsFileOpfsSeedStore } from "./msfileOpfsSeedStore.js";
import type { MsFileSeedStoreLike } from "./msfileBuckets.js";

const BLOCK_SIZE = 256 * 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const DOMAIN = "msfile";

export interface MsFileVolumeDeps {
  client: SqliteDomainClient | Promise<SqliteDomainClient>;
  kv: () => Promise<MsFileBlockKv>;
  publicKeyHex: () => string | undefined;
  /** 当前权威钱包网络；定价筛选只读该网络的独立定价行，缺失时明确失败不回退全网络。 */
  network?: () => BsvNetwork | undefined;
  pickWritableBucket: () => Promise<{ bucketKey: string; handle: FileSystemDirectoryHandle } | undefined>;
  /** 按尝试顺序的全部可写候选（选桶策略与空间不足回退）；缺省回退单选。 */
  pickWritableBuckets?: (input: { sourcePublicKeyHex?: string; preferAppsDirectory?: boolean }) => Promise<Array<{ bucketKey: string; handle: FileSystemDirectoryHandle }>>;
  /** 实际读块哈希与请求不符时通知（装配层定向重扫该桶该路径并强制重生成）；同步触发即可，不得阻塞读取。 */
  onBlockMismatch?: (bucketKey: string, relativePath: string) => void;
  seedStore?: (publicKeyHex: string) => MsFileSeedStoreLike;
  now?: () => number;
}

type PickedBucket = { bucketKey: string; handle: FileSystemDirectoryHandle };

function isQuotaError(cause: unknown): boolean {
  const name = (cause as { name?: unknown } | null)?.name;
  if (name === "QuotaExceededError") return true;
  return cause instanceof Error && /quota|no space|ENOSPC|storage.*full|磁盘.*满|空间不足/iu.test(cause.message);
}

function isPermissionError(cause: unknown): boolean {
  const name = (cause as { name?: unknown } | null)?.name;
  return name === "NotAllowedError" || name === "SecurityError";
}

interface FileRow {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  sizeKey: string;
  searchName: string;
  blockCount: number;
  seedSizeBytes: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
  updatedAt: string;
}

type MsFileVolumeErrorCode = ConstructorParameters<typeof MsFileVolumeError>[0];

function volumeFail(code: MsFileVolumeErrorCode, message: string): MsFileVolumeError {
  return new MsFileVolumeError(code, message);
}

function mapVolumeError(cause: unknown): MsFileVolumeError {
  if (cause instanceof MsFileVolumeError) return cause;
  const name = cause && typeof cause === "object" ? (cause as { name?: unknown }).name : undefined;
  if (name === "QuotaExceededError") return volumeFail("storage", "本地存储空间不足");
  if (name === "AbortError") return volumeFail("cancelled", "操作已取消");
  const detail = cause instanceof Error ? cause.message : String(cause);
  return volumeFail("storage", `文件仓操作失败：${detail}`);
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

function encodeVolumeCursor(payload: unknown): string {
  const utf8 = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of utf8) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeVolumeCursor<T>(cursor: string): T {
  try {
    const standard = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
    const binary = atob(padded);
    const utf8 = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(utf8)) as T;
  } catch {
    throw volumeFail("storage", "分页游标无效");
  }
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return MSFILE_VOLUME_PAGE_LIMIT;
  return Math.min(MSFILE_VOLUME_PAGE_LIMIT_MAX, Math.max(1, Math.floor(limit)));
}

function assertHashHex(value: string, label: string): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) throw volumeFail("invalid-hash", `${label}必须是 64 位小写十六进制`);
  return value;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw volumeFail("cancelled", "操作已取消");
}

function assertSourceType(value: unknown): MsFileSourceType {
  if (value !== "import" && value !== "purchase") throw volumeFail("invalid-source", "来源类型不合法");
  return value;
}

function assertSourcePublicKeyHex(value: unknown): string {
  if (!isValidMsFileSourcePublicKeyHex(value)) throw volumeFail("invalid-source", "来源公钥不合法");
  return value;
}

function normalizeCreatedAt(value: unknown): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time)) throw volumeFail("invalid-import", "存入时间不合法");
  return new Date(time).toISOString();
}

function seedBlockHashesFromBytes(seedBytes: Uint8Array): string[] {
  const hashes: string[] = [];
  for (let offset = 0; offset + 32 <= seedBytes.byteLength; offset += 32) {
    hashes.push(bytesToHex(seedBytes.subarray(offset, offset + 32)));
  }
  return hashes;
}

function fileRowFromSql(row: SqliteRow): FileRow {
  return {
    seedHashHex: bytesToHex(row.seed_hash as Uint8Array),
    fileName: String(row.file_name),
    description: String(row.description),
    mediaType: String(row.media_type),
    fileSizeBytes: String(row.file_size_bytes),
    sizeKey: String(row.size_key),
    searchName: String(row.search_name),
    blockCount: Number(row.block_count),
    seedSizeBytes: String(row.seed_size_bytes),
    sourceType: String(row.source_type) as MsFileSourceType,
    sourcePublicKeyHex: String(row.source_public_key_hex),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function fileRowParams(row: FileRow): unknown[] {
  return [
    hexToBytes(row.seedHashHex), row.fileName, row.description, row.mediaType,
    row.fileSizeBytes, row.sizeKey, row.searchName, row.blockCount, row.seedSizeBytes,
    row.sourceType, row.sourcePublicKeyHex, row.createdAt, row.updatedAt,
  ];
}

export function createMsFileVolumeDatabase(deps: MsFileVolumeDeps): MsFileVolume {
  let clientCache: SqliteDomainClient | undefined;
  let clientPromise: Promise<SqliteDomainClient> | undefined;
  const db = async (): Promise<SqliteDomainClient> =>
    clientCache ??= await (clientPromise ??= Promise.resolve(deps.client));
  const now = deps.now ?? Date.now;
  const isoNow = () => new Date(now()).toISOString();
  let closed = false;
  const importLockHolds = new Map<string, () => void>();
  // 磁盘暂存单写者队列（按 stagingId）：网络并发入队、同一文件串行批量写入，
  // 一批只开一次写入流（close 后以单事务登记进度）；读/中止/完成经控制
  // 任务同队列串行，避免并发 createWritable 快照覆盖与切桶竞态。
  interface StagingWriteRequest {
    blockIndex: number;
    blockHashHex: string;
    bytes: Uint8Array;
    resolve: () => void;
    reject: (cause: unknown) => void;
  }
  type StagingTask =
    | { kind: "write"; request: StagingWriteRequest }
    | { kind: "control"; run: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (cause: unknown) => void };
  const stagingTasks = new Map<string, StagingTask[]>();
  const stagingRunning = new Set<string>();
  const STAGING_BATCH_MAX = 64;
  const STAGING_BATCH_MAX_BYTES = 16 * 1024 * 1024;
  function pushStagingTask(stagingId: string, task: StagingTask): void {
    const queue = stagingTasks.get(stagingId) ?? [];
    queue.push(task);
    stagingTasks.set(stagingId, queue);
    void pumpStagingTasks(stagingId);
  }
  function enqueueStagingControl<T>(stagingId: string, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      pushStagingTask(stagingId, { kind: "control", run, resolve: (value) => resolve(value as T), reject });
    });
  }
  async function drainStagingQueue(stagingId: string): Promise<void> {
    await enqueueStagingControl(stagingId, async () => undefined);
  }
  async function pumpStagingTasks(stagingId: string): Promise<void> {
    if (stagingRunning.has(stagingId)) return;
    stagingRunning.add(stagingId);
    try {
      for (;;) {
        const queue = stagingTasks.get(stagingId);
        if (!queue?.length) break;
        const head = queue[0]!;
        if (head.kind === "control") {
          queue.shift();
          try { head.resolve(await head.run()); } catch (cause) { head.reject(cause); }
          continue;
        }
        // 宏任务让步汇集同批并发写入（哈希校验完成即入队），队列稳定即开批。
        for (let round = 0; round < 3; round += 1) {
          const before = queue.length;
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (queue.length === before) break;
        }
        const batch: StagingWriteRequest[] = [];
        let batchBytes = 0;
        while (queue[0]?.kind === "write") {
          const request = queue[0].request;
          if (batch.length >= STAGING_BATCH_MAX || (batchBytes > 0 && batchBytes + request.bytes.byteLength > STAGING_BATCH_MAX_BYTES)) break;
          batch.push(request);
          batchBytes += request.bytes.byteLength;
          queue.shift();
        }
        if (!batch.length) continue;
        await processStagingWriteBatch(stagingId, batch);
      }
    } finally {
      stagingRunning.delete(stagingId);
      if (stagingTasks.get(stagingId)?.length) void pumpStagingTasks(stagingId);
    }
  }
  const hasImportLocks = typeof navigator !== "undefined" && !!navigator.locks;
  const importLockName = (importId: string) => `msfile-import-${importId}`;

  function seedStore(): MsFileSeedStoreLike {
    const publicKeyHex = deps.publicKeyHex();
    if (!publicKeyHex) throw volumeFail("storage", "当前钱包身份不可用，无法访问文件仓");
    return deps.seedStore ? deps.seedStore(publicKeyHex) : new MsFileOpfsSeedStore(publicKeyHex);
  }

  function releaseImportLock(importId: string): void {
    const release = importLockHolds.get(importId);
    if (release) {
      importLockHolds.delete(importId);
      release();
    }
  }

  async function acquireImportLock(importId: string): Promise<void> {
    if (!hasImportLocks) throw volumeFail("storage", "当前浏览器不支持导入所有权锁，导入已终止");
    let grant!: () => void;
    let failGrant!: (cause: unknown) => void;
    const granted = new Promise<void>((resolve, reject) => { grant = resolve; failGrant = reject; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    importLockHolds.set(importId, releaseGate);
    void navigator.locks.request(importLockName(importId), { mode: "exclusive" }, async () => {
      grant();
      await gate;
    }).catch((cause) => { failGrant(cause); });
    try {
      await granted;
    } catch (cause) {
      importLockHolds.delete(importId);
      throw volumeFail("storage", `导入所有权锁获取失败：${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  function newImportId(): string {
    const cryptoObj = globalThis.crypto as Crypto | undefined;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  function assertOpen(): void {
    if (closed) throw volumeFail("storage", "文件仓句柄已关闭");
  }

  async function guard<T>(operation: () => Promise<T>): Promise<T> {
    assertOpen();
    try {
      return await operation();
    } catch (cause) {
      throw mapVolumeError(cause);
    }
  }

  function fileEntry(row: FileRow): MsFileFileEntry {
    return {
      seedHashHex: row.seedHashHex,
      fileName: row.fileName,
      description: row.description,
      mediaType: row.mediaType,
      fileSizeBytes: row.fileSizeBytes,
      blockCount: row.blockCount,
      seedSizeBytes: row.seedSizeBytes,
      sourceType: row.sourceType,
      sourcePublicKeyHex: row.sourcePublicKeyHex,
      createdAt: row.createdAt,
      storedAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  interface FileMetadata {
    description: string;
    sourceType: MsFileSourceType;
    sourcePublicKeyHex: string;
  }

  /** 业务元数据（备注/原始来源唯一真值，不随位置消失或 GC 删除）。 */
  async function loadFileMetadata(seedBytes: Uint8Array): Promise<FileMetadata | undefined> {
    const rows = await (await db()).query(DOMAIN, "msfile.getFileMetadata", [seedBytes]);
    if (!rows[0]) return undefined;
    return {
      description: String(rows[0].description ?? ""),
      sourceType: String(rows[0].source_type) as MsFileSourceType,
      sourcePublicKeyHex: String(rows[0].source_public_key_hex),
    };
  }

  async function loadFileRow(seedHashHex: string): Promise<FileRow | undefined> {
    const rows = await (await db()).query(DOMAIN, "msfile.getFileRow", [hexToBytes(seedHashHex)]);
    return rows[0] ? fileRowFromSql(rows[0]) : undefined;
  }

  /** 可用物理位置数：存在位置行且所属桶状态为 online。无可用位置即不可读、不可售、不可采集。 */
  async function availableLocationCount(seedBytes: Uint8Array): Promise<number> {
    const rows = await (await db()).query(DOMAIN, "msfile.countAvailableLocationsBySeed", [seedBytes]);
    return Number(rows[0]?.n ?? 0);
  }

  async function loadAvailableFileRow(seedHashHex: string): Promise<FileRow | undefined> {
    const row = await loadFileRow(seedHashHex);
    if (!row) return undefined;
    return (await availableLocationCount(hexToBytes(seedHashHex))) > 0 ? row : undefined;
  }

  async function requireCommittedFile(seedHashHex: string): Promise<FileRow> {
    const row = await loadAvailableFileRow(seedHashHex);
    if (!row) throw volumeFail("not-found", "已提交文件不存在或无可用物理位置");
    return row;
  }

  // ---------- GC（按 Seed 回收 OPFS + KV，不遍历无关块） ----------

  async function runGcTask(seedHashHex: string): Promise<void> {
    const seedBytes = hexToBytes(seedHashHex);
    for (;;) {
      const tasks = await (await db()).query(DOMAIN, "msfile.getGcTask", [seedBytes]);
      if (!tasks[0]) return;
      const staging = await (await db()).query(DOMAIN, "msfile.hasStagingCandidate", [seedBytes]);
      if (staging[0]) return;
      const fileRow = await loadFileRow(seedHashHex);
      const locCounts = await (await db()).query(DOMAIN, "msfile.countLocationsBySeed", [seedBytes]);
      const published = Boolean(fileRow) || Number(locCounts[0]?.n ?? 0) > 0;
      const pending = await (await db()).query(DOMAIN, "msfile.listGcBlocksPage", [seedBytes, 512]);
      const steps: SqliteStep[] = pending.map((row) => ({
        statementId: "msfile.deleteGcBlock",
        params: [seedBytes, row.block_hash as Uint8Array],
      }));
      const exhausted = pending.length < 512;
      if (published) {
        if (exhausted) steps.push({ statementId: "msfile.deleteGcTask", params: [seedBytes] });
        if (steps.length) await (await db()).transact(DOMAIN, steps);
        if (exhausted) return;
        continue;
      }
      if (!exhausted) {
        await (await db()).transact(DOMAIN, steps);
        continue;
      }
      // 未发布且候选引用耗尽：回收 OPFS Seed 与 Block KV 后删元数据。
      // 任一步实际删除失败都必须保留 GC 任务与明细行，待下一轮续做；
      // 任务删除是最后一步，放在全部清理成功之后（#16）。
      const store = seedStore();
      try {
        await store.deleteSeed(seedHashHex);
        await deps.kv().then((kv) => kv.deleteBlocksBySeed(seedBytes));
      } catch (cause) {
        console.error("MSFile gc cleanup step failed; task retained for retry", { seedHashHex, cause });
        throw cause;
      }
      steps.push(
        { statementId: "msfile.deleteSeedRow", params: [seedBytes] },
        { statementId: "msfile.deleteBlockIndexState", params: [seedBytes] },
        { statementId: "msfile.deleteGcTask", params: [seedBytes] },
      );
      await (await db()).transact(DOMAIN, steps);
      return;
    }
  }

  async function processGcTasks(limit = Number.POSITIVE_INFINITY): Promise<void> {
    const tasks = await (await db()).query(DOMAIN, "msfile.listGcTasksPage", [limit === Number.POSITIVE_INFINITY ? -1 : Math.max(0, Math.floor(limit))]);
    for (const row of tasks) {
      try {
        await runGcTask(bytesToHex(row.seed_hash as Uint8Array));
      } catch (cause) {
        console.error("MSFile gc task failed", cause);
      }
    }
  }

  // ---------- 导入登记与提交 ----------

  async function beginImport(): Promise<MsFileImportRegistration> {
    return guard(async () => {
      const importId = newImportId();
      await acquireImportLock(importId);
      try {
        const stamp = isoNow();
        await (await db()).execute(DOMAIN, "msfile.insertImport", [importId, stamp, stamp]);
        return { importId };
      } catch (cause) {
        releaseImportLock(importId);
        throw cause;
      }
    });
  }

  async function loadImport(importId: string): Promise<{ importId: string; candidateSeedHashHex?: string; createdAt: string; updatedAt: string }> {
    const rows = await (await db()).query(DOMAIN, "msfile.getImport", [importId]);
    if (!rows[0]) throw volumeFail("import-not-found", "导入登记不存在");
    const row = rows[0];
    return {
      importId: String(row.import_id),
      ...(row.candidate_seed_hash === null || row.candidate_seed_hash === undefined
        ? {}
        : { candidateSeedHashHex: bytesToHex(row.candidate_seed_hash as Uint8Array) }),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  async function declareImportCandidate(importId: string, seedHashHex: string): Promise<void> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const row = await loadImport(importId);
      if (row.candidateSeedHashHex !== hash) {
        await (await db()).execute(DOMAIN, "msfile.updateImportCandidate", [hexToBytes(hash), isoNow(), importId]);
      }
    });
  }

  async function recoverStaleImports(): Promise<void> {
    assertOpen();
    await processGcTasks();
    await processCommitIntents().catch((cause) => console.error("MSFile commit intent recovery failed", cause));
    if (!hasImportLocks) {
      console.error("MSFile import recovery skipped: Web Locks unavailable");
      return;
    }
    const rows = await (await db()).query(DOMAIN, "msfile.listImports");
    for (const row of rows) {
      const importId = String(row.import_id);
      const candidate = row.candidate_seed_hash === null || row.candidate_seed_hash === undefined
        ? undefined
        : bytesToHex(row.candidate_seed_hash as Uint8Array);
      try {
        await navigator.locks.request(importLockName(importId), { mode: "exclusive", ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await abortImport(importId, candidate);
        });
      } catch (cause) {
        console.error("MSFile stale import recovery failed", cause);
      }
    }
  }

  async function putImportBlocks(
    importId: string,
    seedHashHex: string,
    blocks: readonly { blockHashHex: string; bytes?: Uint8Array }[],
    signal?: AbortSignal,
  ): Promise<void> {
    return guard(async () => {
      assertNotAborted(signal);
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      if (blocks.length > 64) throw volumeFail("invalid-import", "单批块数超出上限");
      const store = seedStore();
      for (const block of blocks) {
        assertNotAborted(signal);
        const blockHash = assertHashHex(block.blockHashHex, "Block Hash");
        if (block.bytes !== undefined) {
          if (!(block.bytes instanceof Uint8Array) || block.bytes.byteLength > BLOCK_SIZE) {
            throw volumeFail("invalid-import", "候选块字节无效");
          }
          await store.writeStagingBlock(importId, blockHash, block.bytes);
        }
      }
      const row = await loadImport(importId);
      const steps: SqliteStep[] = [];
      if (row.candidateSeedHashHex !== hash) {
        steps.push({ statementId: "msfile.updateImportCandidate", params: [hexToBytes(hash), isoNow(), importId] });
      }
      for (const block of blocks) {
        steps.push({ statementId: "msfile.insertImportBlock", params: [importId, hexToBytes(assertHashHex(block.blockHashHex, "Block Hash"))] });
      }
      if (steps.length) await (await db()).transact(DOMAIN, steps);
    });
  }

  async function hasBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Set<string>> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const kv = await deps.kv();
      const present = new Set<string>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        if (await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHash)) !== undefined) present.add(blockHash);
      }
      if (!present.size) return present;
      // KV 索引残留不等于字节可读：可用物理位置必须在册（删除后 GC 延后期间索引仍在）。
      const locCounts = await (await db()).query(DOMAIN, "msfile.countAvailableLocationsBySeed", [hexToBytes(hash)]);
      if (!Number(locCounts[0]?.n ?? 0)) return new Set<string>();
      return present;
    });
  }

  /**
   * 物理落盘名：记录层 fileName 按原文保存（含斜杠等路径字符），但桶内文件
   * 名禁止路径分隔符与控制字符（浏览器句柄拒绝此类名称），故仅净化物理名：
   * 分隔符/非法字符→下划线、首部点号→下划线、临时前缀冲突→加下划线。
   */
  function physicalFileName(fileName: string): string {
    let name = fileName.replace(/[/\\:*?"<>|\u0000-\u001f]/gu, "_");
    name = name.replace(/^\.+/u, (dots) => "_".repeat(dots.length));
    name = name.replace(/[. ]+$/u, (tail) => "_".repeat(tail.length));
    if (name === "") name = "file";
    if (name.startsWith("keymaster-inflight-")) name = `_${name}`;
    return name;
  }

  function suffixedFileName(fileName: string, n: number): string {
    const dot = fileName.lastIndexOf(".");
    const base = dot > 0 ? fileName.slice(0, dot) : fileName;
    const ext = dot > 0 ? fileName.slice(dot) : "";
    return `${base} (${n})${ext}`;
  }

  async function directoryEntryExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    try {
      await dir.getFileHandle(name);
      return true;
    } catch {
      return false;
    }
  }

  interface CommitIntent {
    stagingId: string;
    kind: string;
    seedHashHex?: string;
    bucketKey: string;
    segments: string[];
    sourceType: string;
    sourcePublicKeyHex: string;
    fileName?: string;
    stage: string;
    finalName?: string;
    createdAt: string;
  }

  function intentFromRow(row: SqliteRow): CommitIntent {
    const segmentsRaw = String(row.segments_json ?? "[]");
    let segments: string[] = [];
    try { segments = JSON.parse(segmentsRaw) as string[]; } catch { segments = []; }
    return {
      stagingId: String(row.staging_id),
      kind: String(row.kind),
      ...(row.seed_hash === null || row.seed_hash === undefined ? {} : { seedHashHex: bytesToHex(row.seed_hash as Uint8Array) }),
      bucketKey: String(row.bucket_key),
      segments,
      sourceType: String(row.source_type),
      sourcePublicKeyHex: String(row.source_public_key_hex),
      ...(row.file_name === null || row.file_name === undefined ? {} : { fileName: String(row.file_name) }),
      stage: String(row.stage),
      ...(row.final_name === null || row.final_name === undefined ? {} : { finalName: String(row.final_name) }),
      createdAt: String(row.created_at),
    };
  }

  async function loadIntent(stagingId: string): Promise<CommitIntent | undefined> {
    const rows = await (await db()).query(DOMAIN, "msfile.getCommitIntent", [stagingId]);
    return rows[0] ? intentFromRow(rows[0]) : undefined;
  }

  async function insertIntent(intent: CommitIntent): Promise<void> {
    await (await db()).execute(DOMAIN, "msfile.insertCommitIntent", [
      intent.stagingId, intent.kind,
      intent.seedHashHex === undefined ? null : hexToBytes(intent.seedHashHex),
      intent.bucketKey, JSON.stringify(intent.segments), intent.sourceType, intent.sourcePublicKeyHex,
      intent.fileName ?? null, intent.stage, intent.finalName ?? null, intent.createdAt,
    ]);
  }

  async function updateIntent(stagingId: string, bucketKey: string, stage: string, finalName: string): Promise<void> {
    await (await db()).execute(DOMAIN, "msfile.updateCommitIntent", [bucketKey, stage, finalName, stagingId]);
  }

  async function deleteIntent(stagingId: string): Promise<void> {
    await (await db()).execute(DOMAIN, "msfile.deleteCommitIntent", [stagingId]);
  }

  function intentTempName(stagingId: string): string {
    return `keymaster-inflight-${stagingId}`;
  }

  async function orderedCandidates(sourcePublicKeyHex: string, preferAppsDirectory: boolean): Promise<PickedBucket[]> {
    if (deps.pickWritableBuckets) {
      return await deps.pickWritableBuckets({ sourcePublicKeyHex, preferAppsDirectory });
    }
    const picked = await deps.pickWritableBucket();
    return picked ? [picked] : [];
  }

  async function bucketHandle(bucketKey: string): Promise<FileSystemDirectoryHandle> {
    const handle = await (await deps.kv()).getBucketHandle(bucketKey);
    if (!handle) throw volumeFail("storage", "该桶的目录句柄不可用，请先重新授权该桶");
    return handle;
  }

  async function deleteIntentDiskFiles(intent: CommitIntent): Promise<void> {
    const handle = await (await deps.kv()).getBucketHandle(intent.bucketKey).catch(() => undefined);
    if (!handle) return;
    const resolved = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle }, intent.segments, false).catch(() => undefined);
    if (!resolved) return;
    const dir = resolved.dir;
    // 只删任务临时文件：其名含随机 stagingId，只有钱包会生成，归属可证。
    // finalName 只是改名前记录的候选普通文件名（用户同样使用），不能证明
    // 当前文件属钱包任务，恢复/中止时永不凭意图删除最终名文件——钱包已
    // 生成的最终文件留待扫描按 Seed 登记，用户文件绝不误删。
    await dir.removeEntry(intentTempName(intent.stagingId)).catch(() => undefined);
  }

  async function resolveSegmentDir(
    picked: PickedBucket,
    directorySegments: readonly string[] | undefined,
    create: boolean,
  ): Promise<{ dir: FileSystemDirectoryHandle; pathSegments: string[] }> {
    let dir: FileSystemDirectoryHandle = picked.handle;
    const pathSegments: string[] = [];
    for (const segment of directorySegments ?? []) {
      const safe = physicalFileName(segment);
      dir = await dir.getDirectoryHandle(safe, { create });
      pathSegments.push(safe);
    }
    return { dir, pathSegments };
  }

  async function finalizeTempInDir(args: {
    bucketKey: string;
    dir: FileSystemDirectoryHandle;
    pathSegments: readonly string[];
    tempHandle: FileSystemFileHandle;
    tempName: string;
    baseName: string;
    expectedSizeBytes: bigint;
    onFinalNameChosen?: (candidate: string) => Promise<void>;
  }): Promise<{ relativePath: string; fileName: string; size: number; lastModifiedMs: number }> {
    const movable = args.tempHandle as FileSystemFileHandle & { move?: (name: string) => Promise<void> };
    const finalizeInDirectory = async () => {
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 10_000) throw volumeFail("storage", "目标目录中可用文件名耗尽，提交已终止");
        const candidate = attempt === 0 ? args.baseName : suffixedFileName(args.baseName, attempt);
        if (await directoryEntryExists(args.dir, candidate)) continue;
        await args.onFinalNameChosen?.(candidate);
        let moved = false;
        if (typeof movable.move === "function") {
          try {
            await movable.move(candidate);
            moved = true;
          } catch {
            moved = false;
          }
        }
        if (!moved) {
          if (await directoryEntryExists(args.dir, candidate)) continue;
          // 无 move 能力时先写任务临时副本再发布：副本属本任务可清理，
          // 正式名文件永不按名删除；直写最终名仅作最后手段且失败保留残件待扫描处理。
          const copyTempName = `${args.tempName}-copy`;
          try {
            await copyHandleToName(args.dir, args.tempHandle, copyTempName, false);
            const copyHandle = await args.dir.getFileHandle(copyTempName);
            let published = false;
            const copyMovable = copyHandle as FileSystemFileHandle & { move?: (name: string) => Promise<void> };
            if (typeof copyMovable.move === "function") {
              try {
                await copyMovable.move(candidate);
                published = true;
              } catch { /* 改名失败走直写 */ }
            }
            if (!published) {
              if (await directoryEntryExists(args.dir, candidate)) {
                await args.dir.removeEntry(copyTempName).catch(() => undefined);
                continue;
              }
              await copyHandleToName(args.dir, copyHandle, candidate, true);
            }
            await args.dir.removeEntry(copyTempName).catch(() => undefined);
          } catch (cause) {
            await args.dir.removeEntry(copyTempName).catch(() => undefined);
            throw cause;
          }
          await args.dir.removeEntry(args.tempName).catch(() => undefined);
        }
        const finalHandle = await args.dir.getFileHandle(candidate);
        const finalFile = await finalHandle.getFile();
        if (BigInt(finalFile.size) !== args.expectedSizeBytes) {
          throw volumeFail("storage", "落盘文件大小与预期不一致，提交已终止");
        }
        return { relativePath: [...args.pathSegments, candidate].join("/"), fileName: candidate, size: finalFile.size, lastModifiedMs: finalFile.lastModified };
      }
    };
    const locks = (globalThis as { navigator?: Navigator }).navigator?.locks;
    if (locks) {
      const assembleLockName = `keymaster.msfile.assemble.${args.bucketKey}.${args.pathSegments.join("/")}`;
      return await locks.request(assembleLockName, { mode: "exclusive" }, finalizeInDirectory);
    }
    return await finalizeInDirectory();
  }

  async function assembleBucketFile(
    picked: PickedBucket,
    importId: string,
    positionHashes: readonly string[],
    fileName: string,
    fileSizeBytes: string,
    directorySegments?: readonly string[],
    options?: {
      readBlockBytes?: (blockHashHex: string) => Promise<Uint8Array | undefined>;
      onFinalNameChosen?: (candidate: string) => Promise<void>;
    },
  ): Promise<{ relativePath: string; fileName: string; size: number; lastModifiedMs: number; bucketKey: string }> {
    const store = seedStore();
    const { dir, pathSegments } = await resolveSegmentDir(picked, directorySegments, true);
    const tempName = `keymaster-inflight-${importId}`;
    let tempHandle: FileSystemFileHandle | undefined;
    try {
      tempHandle = await dir.getFileHandle(tempName, { create: true });
      const writable = await tempHandle.createWritable();
      let written = 0;
      try {
        for (const hashHex of positionHashes) {
          const bytes = options?.readBlockBytes
            ? await options.readBlockBytes(hashHex)
            : await store.readStagingBlock(importId, hashHex);
          if (!bytes) throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
          await writable.write(bytes.slice() as Uint8Array<ArrayBuffer>);
          written += bytes.byteLength;
        }
        await writable.close();
      } catch (error) {
        try { await writable.abort(); } catch { /* 已中止 */ }
        throw error;
      }
      if (BigInt(written) !== BigInt(fileSizeBytes)) {
        throw volumeFail("invalid-import", "文件大小与块内容不一致");
      }
      const finalized = await finalizeTempInDir({
        bucketKey: picked.bucketKey, dir, pathSegments,
        tempHandle, tempName,
        baseName: physicalFileName(fileName), expectedSizeBytes: BigInt(fileSizeBytes),
        ...(options?.onFinalNameChosen ? { onFinalNameChosen: options.onFinalNameChosen } : {}),
      });
      return { ...finalized, bucketKey: picked.bucketKey };
    } catch (error) {
      await dir.removeEntry(tempName).catch(() => undefined);
      throw error;
    }
  }

  /**
   * 流式复制到目标名（1MiB 分块）。mustNotExist 时先复查目标不存在，
   * 拒绝走 createWritable 截断既有正式文件。失败只中止写入流并抛错，
   * 永不按目标名删除文件：任务临时副本由调用方清理，正式名残件保留待扫描。
   */
  async function copyHandleToName(dir: FileSystemDirectoryHandle, sourceHandle: FileSystemFileHandle, destName: string, mustNotExist: boolean): Promise<void> {
    if (mustNotExist && await directoryEntryExists(dir, destName)) {
      throw volumeFail("storage", "目标文件已存在，拒绝覆盖，提交已终止");
    }
    const file = await sourceHandle.getFile();
    const destHandle = await dir.getFileHandle(destName, { create: true });
    const writable = await destHandle.createWritable();
    try {
      for (let offset = 0; offset < file.size; offset += 1024 * 1024) {
        const chunk = new Uint8Array(await file.slice(offset, Math.min(offset + 1024 * 1024, file.size)).arrayBuffer());
        await writable.write(chunk.slice() as Uint8Array<ArrayBuffer>);
      }
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 已中止 */ }
      throw error;
    }
  }

  async function commitImport(input: MsFileCommitInput): Promise<MsFileCommitResult> {
    const seedHashHex = assertHashHex(input.seedHashHex, "Seed Hash");
    const fileSizeBytes = assertCanonicalUint64Decimal(input.fileSizeBytes, "文件大小");
    if (!Number.isSafeInteger(input.blockCount) || input.blockCount < 0) throw volumeFail("invalid-import", "块数无效");
    if (!(input.seedBytes instanceof Uint8Array)) throw volumeFail("invalid-import", "Seed 字节无效");
    if (input.seedBytes.byteLength !== input.blockCount * 32) throw volumeFail("invalid-import", "Seed 字节与块数不一致");
    if ((input.blockCount === 0) !== (fileSizeBytes === "0")) throw volumeFail("invalid-import", "文件大小与块数不一致");
    const description = assertMsFileDescription(input.description ?? "");
    const mediaType = input.mediaType && input.mediaType.length > 0 ? input.mediaType : "application/octet-stream";
    const fileName = assertMsFileFileName(input.fileName);
    const sourceType = assertSourceType(input.sourceType);
    const sourcePublicKeyHex = assertSourcePublicKeyHex(input.sourcePublicKeyHex);
    const createdAt = normalizeCreatedAt(input.createdAt);
    try {
      return await guard(async () => {
        const registration = await loadImport(input.importId);
        if (registration.candidateSeedHashHex !== undefined && registration.candidateSeedHashHex !== seedHashHex) {
          throw volumeFail("invalid-import", "候选哈希与导入登记不一致");
        }
        const positionHashes = seedBlockHashesFromBytes(input.seedBytes);
        const uniqueHashes = [...new Set(positionHashes)];
        const store = seedStore();
        const kv = await deps.kv();
        const seedHashBytes = hexToBytes(seedHashHex);
        const existing = await loadFileRow(seedHashHex);
        // 孤儿文件行（位置已全部消失但回收未执行）不算“已存在”：须继续组装
        // 发布新位置，发布事务内先清孤儿行。仍有物理位置才复用原记录。
        let existingIsOrphan = false;
        if (existing) {
          const seedRows = await (await db()).query(DOMAIN, "msfile.getSeed", [seedHashBytes]);
          const seedRow = seedRows[0];
          if (seedRow && (String(seedRow.file_size_bytes) !== fileSizeBytes || Number(seedRow.block_count) !== input.blockCount)) {
            throw volumeFail("invalid-import", "相同 Seed Hash 的内容固有属性不一致");
          }
          const plainCounts = await (await db()).query(DOMAIN, "msfile.countLocationsBySeed", [seedHashBytes]);
          if (Number(plainCounts[0]?.n ?? 0) > 0) {
            await (await db()).transact(DOMAIN, [
              { statementId: "msfile.deleteImport", params: [input.importId] },
              { statementId: "msfile.deleteImportBlocks", params: [input.importId] },
            ]);
            await store.deleteStagingImport(input.importId).catch(() => undefined);
            return { status: "existing" as const, file: fileEntry(existing) };
          }
          existingIsOrphan = true;
        }
        // 业务元数据登记延后到正式落盘成功后（未交付任务不得占用来源）；
        // 此处仅读取既有保留值决定本次发布生效的描述/来源。
        const retainedMetadata = await loadFileMetadata(seedHashBytes);
        const effDescription = retainedMetadata?.description ?? description;
        const effSourceType = retainedMetadata?.sourceType ?? sourceType;
        const effSourcePublicKeyHex = retainedMetadata?.sourcePublicKeyHex ?? sourcePublicKeyHex;
        // 新内容提交：每个唯一块必须已有字节来源（导入暂存区或采购来源读取器；
        // KV 索引残留（如删除后 GC 延后）不能替代字节来源）。
        if (!input.readBlockBytes) {
          for (const blockHash of uniqueHashes) {
            if (await store.stagingBlockExists(input.importId, blockHash)) continue;
            throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
          }
        }
        const candidates = await orderedCandidates(sourcePublicKeyHex, input.directorySegments?.[0] === "apps");
        if (!candidates.length) {
          throw volumeFail("storage", "没有可用的授权目录（文件桶），无法导入文件");
        }
        // 提交意图先行落盘（#15）：落盘/改名任一时刻退出，恢复时按意图回滚或确认。
        let assembled: Awaited<ReturnType<typeof assembleBucketFile>> | undefined;
        let lastQuotaError: unknown;
        for (const picked of candidates) {
          await insertIntent({
            stagingId: input.importId, kind: "import", seedHashHex,
            bucketKey: picked.bucketKey, segments: [...(input.directorySegments ?? [])],
            sourceType, sourcePublicKeyHex, fileName, stage: "assembling", createdAt,
          });
          try {
            assembled = await assembleBucketFile(picked, input.importId, positionHashes, fileName, fileSizeBytes, input.directorySegments, {
              ...(input.readBlockBytes ? { readBlockBytes: input.readBlockBytes } : {}),
              onFinalNameChosen: async (candidate) => {
                await updateIntent(input.importId, picked.bucketKey, "renaming", candidate);
              },
            });
            break;
          } catch (error) {
            await deleteIntent(input.importId).catch(() => undefined);
            if (isPermissionError(error)) {
              throw volumeFail("storage", "授权目录写入权限不足，请重新授权该桶后重试");
            }
            if (!isQuotaError(error)) throw error;
            lastQuotaError = error;
          }
        }
        if (!assembled) {
          void lastQuotaError;
          throw volumeFail("storage", "所有可写授权目录空间不足，无法导入文件");
        }
        const picked = { bucketKey: assembled.bucketKey };
        // 正式文件已落盘：登记业务元数据（失败仅记日志，来源仍随发布行落盘；
        // 元数据表缺失时后续扫描按文件行来源在更新描述/发布时补登）。
        await (await db()).execute(DOMAIN, "msfile.insertFileMetadataIgnore", [
          seedHashBytes, effDescription, effSourceType, effSourcePublicKeyHex,
        ]).catch((cause) => console.error("MSFile file metadata registration failed", cause));
        // OPFS Seed 与 Block KV 先行落盘（失败不发布，孤儿由轮询/GC 收敛）。
        await store.writeSeed(seedHashHex, (async function* () {
          for (let offset = 0; offset < input.seedBytes.byteLength; offset += 1024 * 1024) {
            yield input.seedBytes.subarray(offset, Math.min(offset + 1024 * 1024, input.seedBytes.byteLength));
          }
        })());
        // 顺序遍历位置一次建首现序号表，整体 O(n)（不得对每个唯一块回扫全数组）。
        const firstIndexByHash = new Map<string, number>();
        positionHashes.forEach((blockHashHex, index) => {
          if (!firstIndexByHash.has(blockHashHex)) firstIndexByHash.set(blockHashHex, index);
        });
        for (let start = 0; start < uniqueHashes.length; start += 512) {
          const chunk = uniqueHashes.slice(start, start + 512);
          const entries = chunk.map((blockHashHex) => ({
            blockHash: hexToBytes(blockHashHex),
            blockIndex: firstIndexByHash.get(blockHashHex)!,
          }));
          await kv.putBlockIndexes(seedHashBytes, entries);
        }
        const searchName = makeMsFileSearchName(fileName);
        const createdMs = Date.parse(createdAt);
        const steps: SqliteStep[] = [
          ...(existingIsOrphan ? [
            { statementId: "msfile.deleteFileRow", params: [seedHashBytes] },
            { statementId: "msfile.deleteSearchTokensBySeed", params: [seedHashBytes] },
          ] : []),
          {
            statementId: "msfile.insertSeedOrIgnore",
            params: [seedHashBytes, Number(fileSizeBytes), input.blockCount, mediaType, fileName, effDescription, effSourceType, effSourcePublicKeyHex, createdMs],
          },
          {
            statementId: "msfile.insertLocation",
            params: [picked.bucketKey, assembled.relativePath, assembled.fileName, assembled.size, assembled.lastModifiedMs, seedHashBytes],
          },
          {
            statementId: "msfile.insertFileRow",
            params: [
              seedHashBytes, fileName, effDescription, mediaType, fileSizeBytes,
              makeMsFileSizeKey(fileSizeBytes), searchName, input.blockCount,
              String(input.seedBytes.byteLength), effSourceType, effSourcePublicKeyHex, createdAt, createdAt,
            ],
          },
          ...makeMsFileSearchTokens(searchName).map((token) => ({
            statementId: "msfile.insertSearchToken",
            params: [token, seedHashBytes],
          })),
          { statementId: "msfile.upsertBlockIndexState", params: [seedHashBytes] },
          { statementId: "msfile.deleteImport", params: [input.importId] },
          { statementId: "msfile.deleteImportBlocks", params: [input.importId] },
          { statementId: "msfile.deleteCommitIntent", params: [input.importId] },
        ];
        await (await db()).transact(DOMAIN, steps);
        await store.deleteStagingImport(input.importId).catch(() => undefined);
        const fileRow: FileRow = {
          seedHashHex, fileName, description: effDescription, mediaType, fileSizeBytes,
          sizeKey: makeMsFileSizeKey(fileSizeBytes), searchName, blockCount: input.blockCount,
          seedSizeBytes: String(input.seedBytes.byteLength), sourceType: effSourceType, sourcePublicKeyHex: effSourcePublicKeyHex,
          createdAt, updatedAt: createdAt,
        };
        const gcRows = await (await db()).query(DOMAIN, "msfile.getGcTask", [seedHashBytes]);
        if (gcRows[0]) {
          await runGcTask(seedHashHex).catch((cause) => console.error("MSFile gc task deferred", cause));
        }
        return { status: "added" as const, file: fileEntry(fileRow) };
      });
    } finally {
      releaseImportLock(input.importId);
    }
  }

  async function abortImport(importId: string, candidateSeedHashHex?: string): Promise<void> {
    assertOpen();
    const candidate = candidateSeedHashHex === undefined ? undefined : assertHashHex(candidateSeedHashHex, "Seed Hash");
    let hash: string | undefined;
    try {
      const rows = await (await db()).query(DOMAIN, "msfile.getImport", [importId]);
      if (rows[0]) {
        const row = rows[0];
        hash = row.candidate_seed_hash === null || row.candidate_seed_hash === undefined
          ? candidate
          : bytesToHex(row.candidate_seed_hash as Uint8Array);
        const steps: SqliteStep[] = [];
        if (hash) {
          const blockRows = await (await db()).query(DOMAIN, "msfile.listImportBlocks", [importId]);
          for (const blockRow of blockRows) {
            steps.push({ statementId: "msfile.insertGcBlock", params: [hexToBytes(hash), blockRow.block_hash as Uint8Array] });
          }
          steps.push({ statementId: "msfile.insertGcTask", params: [hexToBytes(hash), isoNow()] });
        }
        steps.push(
          { statementId: "msfile.deleteImportBlocks", params: [importId] },
          { statementId: "msfile.deleteImport", params: [importId] },
        );
        await (await db()).transact(DOMAIN, steps);
      }
    } finally {
      releaseImportLock(importId);
      await seedStore().deleteStagingImport(importId).catch(() => undefined);
      const intent = await loadIntent(importId).catch(() => undefined);
      if (intent?.kind === "import") {
        await deleteIntentDiskFiles(intent).catch(() => undefined);
        await deleteIntent(importId).catch(() => undefined);
      }
    }
    if (hash) await runGcTask(hash).catch((cause) => console.error("MSFile gc task deferred", cause));
  }

  async function runGcTasks(limit?: number): Promise<void> {
    return guard(async () => {
      await processGcTasks(limit);
    });
  }

  async function cleanupCandidate(seedHashHex: string): Promise<void> {
    return guard(async () => {
      await runGcTask(assertHashHex(seedHashHex, "Seed Hash"));
    });
  }

  async function listStagingImports(): Promise<MsFileStagingImport[]> {
    return guard(async () => {
      const rows = await (await db()).query(DOMAIN, "msfile.listImports");
      return rows.map((row) => ({
        importId: String(row.import_id),
        ...(row.candidate_seed_hash === null || row.candidate_seed_hash === undefined
          ? {}
          : { candidateSeedHashHex: bytesToHex(row.candidate_seed_hash as Uint8Array) }),
        createdAt: String(row.created_at),
      }));
    });
  }

  // ---------- 搜索 ----------

  interface SearchCursorPayload {
    v: 2;
    mode: "token" | "media" | "source" | "sourceKey" | "size" | "name" | "hash";
    token?: string;
    mediaType?: string;
    sourceType?: MsFileSourceType;
    sourcePublicKeyHex?: string;
    minKey?: string;
    maxKey?: string;
    pricing?: "priced" | "uniform";
    q: string;
    last: string;
    lastKey?: string;
    lastSourcePublicKeyHex?: string;
  }

  async function search(input: MsFileSearchInput): Promise<MsFileSearchPage> {
    return guard(async () => {
      assertNotAborted(input.signal);
      const limit = clampLimit(input.limit);
      const q = normalizeMsFileSearchQuery(input.query ?? "");
      const minKey = input.minSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.minSizeBytes, "下界"));
      const maxKey = input.maxSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.maxSizeBytes, "上界"));
      const sourceType = input.sourceType === undefined ? undefined : assertSourceType(input.sourceType);
      const sourcePublicKeyHex = input.sourcePublicKeyHex === undefined ? undefined : assertSourcePublicKeyHex(input.sourcePublicKeyHex);
      const priced = input.pricing === undefined ? undefined : input.pricing === "priced";
      const pricedSeedHashes = input.pricedSeedHashes;
      const hashQuery = HASH_PATTERN.test(q) ? q : undefined;

      // 定价集合经 BitFS 价格视图（public_bitfs_file_prices_v1）按当前网络读取一次；
      // 调用方已传入集合时直接使用。价格真值与解释权归 BitFS 域，另一网络定价不计入。
      let pricedHashSet = pricedSeedHashes;
      if (priced !== undefined && pricedHashSet === undefined) {
        const network = deps.network?.();
        if (network !== "main" && network !== "test") throw volumeFail("storage", "当前网络不可用，无法按定价筛选文件");
        const rows = await (await db()).query(DOMAIN, "msfile.listPricedSeedHashes", [network]);
        pricedHashSet = new Set(rows.map((row) => bytesToHex(row.seed_hash as Uint8Array)));
      }
      const priceKnown = (seedHashHex: string): boolean => pricedHashSet?.has(seedHashHex) ?? false;
      const matches = async (row: FileRow): Promise<boolean> => {
        if (input.mediaType !== undefined && row.mediaType !== input.mediaType) return false;
        if (sourceType !== undefined && row.sourceType !== sourceType) return false;
        if (sourcePublicKeyHex !== undefined && row.sourcePublicKeyHex !== sourcePublicKeyHex) return false;
        if (priced !== undefined && priceKnown(row.seedHashHex) !== priced) return false;
        if (input.minSizeBytes !== undefined && BigInt(row.fileSizeBytes) < BigInt(input.minSizeBytes)) return false;
        if (input.maxSizeBytes !== undefined && BigInt(row.fileSizeBytes) >= BigInt(input.maxSizeBytes)) return false;
        if (hashQuery !== undefined) return row.seedHashHex === hashQuery;
        if (q !== "" && !row.searchName.includes(q)) return false;
        return true;
      };

      let payload: SearchCursorPayload | undefined;
      if (input.cursor !== undefined) {
        payload = decodeVolumeCursor<SearchCursorPayload>(input.cursor);
        if (payload.v !== 2 || payload.q !== q || payload.mediaType !== (input.mediaType ?? undefined)
          || payload.minKey !== minKey || payload.maxKey !== maxKey
          || payload.pricing !== input.pricing
          || payload.sourceType !== sourceType || payload.sourcePublicKeyHex !== sourcePublicKeyHex) {
          throw volumeFail("storage", "搜索游标与本次查询不一致");
        }
      }

      type Driver = { mode: SearchCursorPayload["mode"]; count: number; token?: string };
      let driver: Driver;
      const countOf = async (statementId: string, params?: import("@keymaster/contracts").SqliteParams): Promise<number> => {
        const rows = await (await db()).query(DOMAIN, statementId, params);
        return Number(rows[0]?.n ?? 0);
      };
      if (payload) {
        driver = { mode: payload.mode, count: 0, token: payload.token };
      } else if (hashQuery !== undefined) {
        driver = { mode: "hash", count: 1 };
      } else {
        const options: Driver[] = [];
        const points = Array.from(q);
        if (points.length >= 2) {
          const bigrams = new Set<string>();
          for (let index = 0; index + 1 < points.length; index += 1) bigrams.add(points[index]! + points[index + 1]!);
          let best: Driver | undefined;
          for (const token of bigrams) {
            const count = await countOf("msfile.countByToken", [token]);
            if (!best || count < best.count) best = { mode: "token", count, token };
          }
          if (best) options.push(best);
        } else if (points.length === 1) {
          options.push({ mode: "token", count: await countOf("msfile.countByToken", [points[0]!]), token: points[0] });
        }
        if (sourceType !== undefined && sourcePublicKeyHex !== undefined) {
          options.push({ mode: "source", count: await countOf("msfile.countBySource", [sourceType, sourcePublicKeyHex]) });
        } else if (sourcePublicKeyHex !== undefined) {
          options.push({ mode: "sourceKey", count: await countOf("msfile.countBySourceKey", [sourcePublicKeyHex]) });
        } else if (sourceType !== undefined) {
          options.push({ mode: "source", count: await countOf("msfile.countBySourceType", [sourceType]) });
        }
        if (input.mediaType !== undefined) {
          options.push({ mode: "media", count: await countOf("msfile.countByMedia", [input.mediaType]) });
        }
        if (minKey !== undefined || maxKey !== undefined) {
          options.push({ mode: "size", count: await countOf("msfile.countBySize", [minKey ?? "", maxKey ?? null, maxKey ?? null]) });
        }
        options.push({ mode: "name", count: await countOf("msfile.countAvailableFiles") });
        const priority: Record<Driver["mode"], number> = { token: 0, source: 1, sourceKey: 1, media: 2, size: 3, name: 4, hash: 0 };
        options.sort((a, b) => a.count - b.count || priority[a.mode] - priority[b.mode]);
        driver = options[0]!;
      }

      const collected: FileRow[] = [];
      let hasMore = false;
      let lastScanned = payload?.last ?? "";
      let lastScannedKey = payload?.lastKey ?? "";

      const consider = async (row: FileRow): Promise<boolean> => {
        lastScanned = row.seedHashHex;
        if (await matches(row)) {
          collected.push(row);
          if (collected.length > limit) {
            hasMore = true;
            return false;
          }
        }
        return true;
      };

      const emptyBytes = new Uint8Array(0);
      if (driver.mode === "hash") {
        if (payload === undefined && hashQuery !== undefined) {
          const row = await loadAvailableFileRow(hashQuery);
          if (row) await consider(row);
        }
      } else {
        let last = payload?.last ?? "";
        let lastKey = payload?.lastKey ?? "";
        let lastSourceKey = payload?.lastSourcePublicKeyHex ?? "";
        for (;;) {
          assertNotAborted(input.signal);
          const lastBytes = last ? hexToBytes(last) : emptyBytes;
          let rows: SqliteRow[];
          switch (driver.mode) {
            case "token":
              rows = await (await db()).query(DOMAIN, "msfile.scanByToken", [driver.token!, lastBytes, 256]);
              break;
            case "media":
              rows = await (await db()).query(DOMAIN, "msfile.scanByMedia", [input.mediaType!, lastBytes, 256]);
              break;
            case "source":
              rows = sourcePublicKeyHex !== undefined
                ? await (await db()).query(DOMAIN, "msfile.scanBySource", [sourceType!, sourcePublicKeyHex, lastBytes, 256])
                : await (await db()).query(DOMAIN, "msfile.scanBySourceType", [sourceType!, lastSourceKey, lastBytes, 256]);
              break;
            case "sourceKey":
              rows = await (await db()).query(DOMAIN, "msfile.scanBySourceKey", [sourcePublicKeyHex!, lastBytes, 256]);
              break;
            case "size":
              rows = await (await db()).query(DOMAIN, "msfile.scanBySize", [minKey ?? "", maxKey ?? null, maxKey ?? null, lastKey, lastBytes, 256]);
              break;
            default:
              rows = await (await db()).query(DOMAIN, "msfile.scanByName", [lastKey, lastBytes, 256]);
              break;
          }
          if (!rows.length) break;
          let stop = false;
          for (const sqlRow of rows) {
            const row = fileRowFromSql(sqlRow);
            if (driver.mode === "size") lastScannedKey = row.sizeKey;
            if (driver.mode === "name") lastScannedKey = row.searchName;
            lastScanned = row.seedHashHex;
            if (!(await consider(row))) { stop = true; break; }
          }
          if (stop) break;
          const tail = fileRowFromSql(rows[rows.length - 1]!);
          last = tail.seedHashHex;
          lastKey = driver.mode === "size" ? tail.sizeKey : driver.mode === "name" ? tail.searchName : lastKey;
          lastSourceKey = driver.mode === "source" ? tail.sourcePublicKeyHex : lastSourceKey;
          if (rows.length < 256) break;
        }
      }

      const pageRows = collected.slice(0, limit);
      // 行售价不在卷内点读：页面经定价服务取集合后按 Hash 对齐展示。
      const entries: MsFileFileEntry[] = pageRows.map((row) => fileEntry(row));
      const resumeAfter = pageRows[pageRows.length - 1];
      const next: SearchCursorPayload | undefined = hasMore ? {
        v: 2,
        mode: driver.mode,
        token: driver.token,
        mediaType: input.mediaType,
        sourceType,
        sourcePublicKeyHex,
        pricing: input.pricing,
        minKey,
        maxKey,
        q,
        last: resumeAfter ? resumeAfter.seedHashHex : lastScanned,
        lastKey: driver.mode === "size" ? (resumeAfter?.sizeKey ?? lastScannedKey)
          : driver.mode === "name" ? (resumeAfter?.searchName ?? lastScannedKey)
          : undefined,
        lastSourcePublicKeyHex: driver.mode === "source" || driver.mode === "sourceKey"
          ? resumeAfter?.sourcePublicKeyHex
          : undefined,
      } : undefined;
      return { files: entries, ...(next ? { nextCursor: encodeVolumeCursor(next) } : {}) };
    });
  }

  async function listMediaTypes(signal?: AbortSignal): Promise<string[]> {
    return guard(async () => {
      assertNotAborted(signal);
      const rows = await (await db()).query(DOMAIN, "msfile.listMediaTypeKeys");
      return rows.map((row) => String(row.media_type));
    });
  }

  async function listSources(signal?: AbortSignal): Promise<MsFileSourceOption[]> {
    return guard(async () => {
      assertNotAborted(signal);
      const rows = await (await db()).query(DOMAIN, "msfile.listSourceKeys");
      return rows.map((row) => ({
        sourceType: String(row.source_type) as MsFileSourceType,
        sourcePublicKeyHex: String(row.source_public_key_hex),
      }));
    });
  }

  async function getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const row = await loadAvailableFileRow(hash);
      return row ? fileEntry(row) : undefined;
    });
  }

  async function listLocations(seedHashHex: string): Promise<MsFileLocationEntry[]> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const seedBytes = hexToBytes(hash);
      const row = await loadFileRow(hash);
      if (!row) throw volumeFail("not-found", "文件不存在");
      const locations = await (await db()).query(DOMAIN, "msfile.listLocationsBySeed", [seedBytes]);
      const bucketNames = new Map<string, string>();
      for (const location of locations) {
        const bucketKey = String(location.bucket_key);
        if (!bucketNames.has(bucketKey)) {
          const bucketRows = await (await db()).query(DOMAIN, "msfile.getBucket", [bucketKey]);
          bucketNames.set(bucketKey, bucketRows[0] ? String(bucketRows[0].name) : bucketKey);
        }
      }
      return locations.map((location) => ({
        bucketKey: String(location.bucket_key),
        bucketName: bucketNames.get(String(location.bucket_key)) ?? String(location.bucket_key),
        relativePath: String(location.relative_path),
        fileName: String(location.file_name),
        sizeBytes: String(location.size_bytes),
        lastModifiedMs: Number(location.last_modified_ms),
      }));
    });
  }

  async function updateFileDescription(seedHashHex: string, description: string): Promise<MsFileFileEntry> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const text = assertMsFileDescription(description);
      const row = await loadAvailableFileRow(hash);
      if (!row) throw volumeFail("not-found", "文件不存在");
      const updatedAt = isoNow();
      const seedBytes = hexToBytes(hash);
      // 备注写文件行与业务元数据同事务（元数据为备注/来源唯一真值）。
      await (await db()).transact(DOMAIN, [
        { statementId: "msfile.insertFileMetadataIgnore", params: [seedBytes, text, row.sourceType, row.sourcePublicKeyHex] },
        { statementId: "msfile.updateFileMetadataDescription", params: [text, seedBytes] },
        { statementId: "msfile.updateFileDescription", params: [text, updatedAt, seedBytes] },
      ]);
      return fileEntry({ ...row, description: text, updatedAt });
    });
  }

  // ---------- 按哈希读 ----------

  async function statSeed(seedHashHex: string): Promise<MsFileSeedStat | null> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const row = await loadAvailableFileRow(hash);
      if (!row) return null;
      return {
        seedHashHex: hash,
        fileName: row.fileName,
        description: row.description,
        mediaType: row.mediaType,
        fileSizeBytes: row.fileSizeBytes,
        blockCount: row.blockCount,
        seedSizeBytes: row.seedSizeBytes,
        sourceType: row.sourceType,
        sourcePublicKeyHex: row.sourcePublicKeyHex,
        createdAt: row.createdAt,
        storedAt: row.createdAt,
      };
    });
  }

  async function listSeeds(input: MsFileSeedPageInput = {}): Promise<MsFileSeedPage> {
    return guard(async () => {
      assertNotAborted(input.signal);
      const limit = clampLimit(input.limit);
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const rows = await (await db()).query(DOMAIN, "msfile.listFilesAfterHash", [
        after === undefined ? new Uint8Array(0) : hexToBytes(after),
        limit + 1,
      ]);
      const pageRows = rows.slice(0, limit).map(fileRowFromSql);
      const seeds: MsFileSeedSummary[] = pageRows.map((row) => ({
        seedHashHex: row.seedHashHex,
        fileName: row.fileName,
        mediaType: row.mediaType,
        fileSizeBytes: row.fileSizeBytes,
        blockCount: row.blockCount,
        seedSizeBytes: row.seedSizeBytes,
      }));
      const last = pageRows[pageRows.length - 1];
      return {
        seeds,
        ...(rows.length > limit && last ? { nextCursor: encodeVolumeCursor({ lastHash: last.seedHashHex }) } : {}),
      };
    });
  }

  async function listCommittedSeedHashes(input: MsFileSeedHashPageInput = {}): Promise<MsFileSeedHashPage> {
    return guard(async () => {
      assertNotAborted(input.signal);
      const limit = clampLimit(input.limit);
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const rows = await (await db()).query(DOMAIN, "msfile.listFileHashesAfter", [
        after === undefined ? new Uint8Array(0) : hexToBytes(after),
        limit + 1,
      ]);
      const hashes = rows.slice(0, limit).map((row) => bytesToHex(row.seed_hash as Uint8Array));
      const last = hashes[hashes.length - 1];
      return {
        seedHashHexes: hashes,
        ...(rows.length > limit && last ? { nextCursor: encodeVolumeCursor({ lastHash: last }) } : {}),
      };
    });
  }

  async function getSeedBytes(seedHashHex: string): Promise<Uint8Array> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      await requireCommittedFile(hash);
      const store = seedStore();
      if (!await store.exists(hash)) throw volumeFail("storage", "local Seed 不存在");
      return store.readSeedBytes(hash);
    });
  }

  async function readBlockBytes(
    seedHashHex: string,
    blockIndex: number,
    blockHashHex: string,
    expectedSize: number,
  ): Promise<Uint8Array> {
    const seedBytes = hexToBytes(seedHashHex);
    const locations = await (await db()).query(DOMAIN, "msfile.listLocationsBySeed", [seedBytes]);
    const kv = await deps.kv();
    for (const location of locations) {
      try {
        const handle = await kv.getBucketHandle(String(location.bucket_key));
        if (!handle) continue;
        const segments = String(location.relative_path).split("/");
        let dir: FileSystemDirectoryHandle = handle;
        for (const segment of segments.slice(0, -1)) {
          dir = await dir.getDirectoryHandle(segment);
        }
        const fileHandle = await dir.getFileHandle(segments[segments.length - 1]!);
        const file = await fileHandle.getFile();
        const start = blockIndex * BLOCK_SIZE;
        if (start >= file.size && expectedSize > 0) continue;
        const bytes = new Uint8Array(await file.slice(start, start + expectedSize).arrayBuffer());
        if (bytes.byteLength !== expectedSize) continue;
        const digest = await sha256(bytes);
        if (bytesToHex(digest) !== blockHashHex) {
          // 三项相同但内容已换：停用本位置交付并触发定向重扫（不信任旧三项结论）。
          try { deps.onBlockMismatch?.(String(location.bucket_key), String(location.relative_path)); } catch { /* 通知失败不影响继续尝试其他位置 */ }
          continue;
        }
        return bytes;
      } catch {
        continue;
      }
    }
    throw volumeFail("storage", "local Block 不存在");
  }

  async function expectedBlockSize(fileSizeBytes: string, blockIndex: number): Promise<number> {
    const size = BigInt(fileSizeBytes);
    const start = BigInt(blockIndex) * BigInt(BLOCK_SIZE);
    const remaining = size - start;
    return remaining > BigInt(BLOCK_SIZE) ? BLOCK_SIZE : Number(remaining);
  }

  /**
   * 按 OPFS Seed 顺序分批重建反向索引（#17）：逐批读 Seed 内块哈希，
   * 每唯一块只记首现序号，不读取或重哈希任何磁盘文件。
   * Seed 不存在时静默跳过（无可重建来源）；重复块后续序号不覆盖首现序号。
   */
  /**
   * OPFS Seed 缺失时从可读原文件恢复：逐块哈希生成 Seed 并核对总哈希
   * 等于目标 Seed Hash 后才写入；任一位置完整匹配即成功。
   */
  async function restoreSeedFromDisk(hash: string): Promise<boolean> {
    const store = seedStore();
    const seedBytesKey = hexToBytes(hash);
    const locations = await (await db()).query(DOMAIN, "msfile.listLocationsBySeed", [seedBytesKey]);
    const kv = await deps.kv();
    for (const location of locations) {
      try {
        const handle = await kv.getBucketHandle(String(location.bucket_key));
        if (!handle) continue;
        const segments = String(location.relative_path).split("/");
        let dir: FileSystemDirectoryHandle = handle;
        for (const segment of segments.slice(0, -1)) dir = await dir.getDirectoryHandle(segment);
        const file = await (await dir.getFileHandle(segments[segments.length - 1]!)).getFile();
        const blockCount = file.size === 0 ? 0 : Math.ceil(file.size / BLOCK_SIZE);
        const seedChunks: Uint8Array[] = [];
        const seedHasher = new IncrementalSha256();
        let pending: Uint8Array[] = [];
        let pendingBytes = 0;
        for (let index = 0; index < blockCount; index += 1) {
          const start = index * BLOCK_SIZE;
          const bytes = new Uint8Array(await file.slice(start, Math.min(start + BLOCK_SIZE, file.size)).arrayBuffer());
          const blockHash = await sha256(bytes);
          seedHasher.update(blockHash);
          pending.push(blockHash);
          pendingBytes += blockHash.byteLength;
          if (pending.length >= 512) {
            const chunk = new Uint8Array(pendingBytes);
            let at = 0;
            for (const part of pending) { chunk.set(part, at); at += part.byteLength; }
            seedChunks.push(chunk);
            pending = [];
            pendingBytes = 0;
          }
        }
        if (pending.length) {
          const chunk = new Uint8Array(pendingBytes);
          let at = 0;
          for (const part of pending) { chunk.set(part, at); at += part.byteLength; }
          seedChunks.push(chunk);
        }
        if (bytesToHex(seedHasher.digest()) !== hash) continue;
        await store.writeSeed(hash, (async function* () {
          for (const chunk of seedChunks) yield chunk;
        })());
        return true;
      } catch (cause) {
        console.error("MSFile seed restore from location failed; trying next location", { seedHashHex: hash, cause });
      }
    }
    return false;
  }

  const blockIndexRebuilds = new Map<string, Promise<void>>();
  /** 同 Seed 并发修复合并为一次重建。 */
  function rebuildBlockIndexesCoalesced(hash: string): Promise<void> {
    const existing = blockIndexRebuilds.get(hash);
    if (existing) return existing;
    const run = rebuildBlockIndexesInternal(hash).finally(() => {
      if (blockIndexRebuilds.get(hash) === run) blockIndexRebuilds.delete(hash);
    });
    blockIndexRebuilds.set(hash, run);
    return run;
  }

  async function rebuildBlockIndexesInternal(seedHashHex: string): Promise<void> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const store = seedStore();
    if (!await store.exists(hash)) {
      // Seed 也不存在：从可读原文件按内容身份恢复（恢复前不承诺可售）。
      if (!await restoreSeedFromDisk(hash)) return;
    }
    const seedRow = (await (await db()).query(DOMAIN, "msfile.getSeed", [hexToBytes(hash)]))[0];
    const blockCount = seedRow ? Number(seedRow.block_count) : Math.floor((await store.seedSize(hash)) / 32);
    if (!Number.isSafeInteger(blockCount) || blockCount <= 0) return;
    const kv = await deps.kv();
    const seedBytes = hexToBytes(hash);
    const seen = new Set<string>();
    for (let start = 0; start < blockCount; start += 512) {
      const hashes = await store.readBlockHashes(hash, start, Math.min(512, blockCount - start));
      const entries: Array<{ blockHash: Uint8Array; blockIndex: number }> = [];
      hashes.forEach((blockHash, offset) => {
        const hex = bytesToHex(blockHash);
        if (seen.has(hex)) return;
        seen.add(hex);
        entries.push({ blockHash, blockIndex: start + offset });
      });
      if (entries.length) await kv.putBlockIndexes(seedBytes, entries);
    }
    await (await db()).execute(DOMAIN, "msfile.upsertBlockIndexState", [seedBytes]);
  }

  /**
   * KV 未命中分流：索引已标记完成且 Seed 中确无此块 → 直接未找到（不触发
   * 整份重建）；未建完或已确认在 Seed 中但 KV 缺失（损坏）→ 合并重建。
   */
  async function ensureBlockIndex(hash: string, blockHashHex: string): Promise<void> {
    const kv = await deps.kv();
    if (await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHashHex)) !== undefined) return;
    const stateRows = await (await db()).query(DOMAIN, "msfile.getBlockIndexState", [hexToBytes(hash)]);
    const complete = Number(stateRows[0]?.complete ?? 0) === 1;
    if (complete) {
      // 索引已完整：未命中即不存在，普通查询不读 Seed、不重建
      // （单条损坏由 verifySeed 检出、rebuildBlockIndexes 显式修复）。
      throw volumeFail("storage", "local Block 不存在");
    }
    await rebuildBlockIndexesCoalesced(hash);
  }

  async function rebuildBlockIndexes(seedHashHex: string): Promise<void> {
    return guard(async () => {
      await rebuildBlockIndexesCoalesced(assertHashHex(seedHashHex, "Seed Hash"));
    });
  }

  async function getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const blockHash = assertHashHex(blockHashHex, "Block Hash");
      const file = await requireCommittedFile(hash);
      const kv = await deps.kv();
      let index = await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHash));
      if (index === undefined) {
        await ensureBlockIndex(hash, blockHash);
        index = await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHash));
      }
      if (index === undefined) throw volumeFail("storage", "local Block 不存在");
      return readBlockBytes(hash, index, blockHash, await expectedBlockSize(file.fileSizeBytes, index));
    });
  }

  async function getBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Map<string, Uint8Array>> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const file = await requireCommittedFile(hash);
      const kv = await deps.kv();
      const blocks = new Map<string, Uint8Array>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        if (blocks.has(blockHash)) continue;
        let index = await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHash));
        if (index === undefined) {
          await ensureBlockIndex(hash, blockHash);
          index = await kv.getBlockIndex(hexToBytes(hash), hexToBytes(blockHash));
        }
        if (index === undefined) throw volumeFail("storage", "local Block 不存在");
        blocks.set(blockHash, await readBlockBytes(hash, index, blockHash, await expectedBlockSize(file.fileSizeBytes, index)));
      }
      return blocks;
    });
  }

  async function readRange(
    seedHashHex: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<{ fileSizeBytes: number; mediaType: string; bytes?: Uint8Array } | undefined> {
    return guard(async () => {
      assertNotAborted(signal);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
        throw volumeFail("storage", "读取范围无效");
      }
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const file = await loadAvailableFileRow(hash);
      if (!file) return undefined;
      const store = seedStore();
      if (!await store.exists(hash)) throw volumeFail("storage", "local Seed 不存在");
      const fileSizeBytes = Number(file.fileSizeBytes);
      if (!Number.isSafeInteger(fileSizeBytes)) throw volumeFail("storage", "文件大小超出范围");
      const end = Math.min(offset + length, fileSizeBytes);
      if (offset >= end) return { fileSizeBytes, mediaType: file.mediaType };
      const first = Math.floor(offset / BLOCK_SIZE);
      const last = Math.floor((end - 1) / BLOCK_SIZE);
      const hashes = await store.readBlockHashes(hash, first, last - first + 1);
      if (hashes.length !== last - first + 1) throw volumeFail("storage", "local Block 不存在");
      const bytes = new Uint8Array(end - offset);
      let written = 0;
      for (let index = first; index <= last; index += 1) {
        const blockHash = bytesToHex(hashes[index - first]!);
        const blockBytes = await readBlockBytes(hash, index, blockHash, await expectedBlockSize(file.fileSizeBytes, index));
        const base = index * BLOCK_SIZE;
        const part = blockBytes.subarray(Math.max(0, offset - base), Math.min(blockBytes.byteLength, end - base));
        bytes.set(part, written);
        written += part.length;
      }
      assertNotAborted(signal);
      return { fileSizeBytes, mediaType: file.mediaType, bytes: bytes.subarray(0, written) };
    });
  }

  async function verifySeed(seedHashHex: string): Promise<MsFileSeedVerifyResult> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const seedBytesHash = hexToBytes(hash);
      const file = await loadFileRow(hash);
      const seedRows = await (await db()).query(DOMAIN, "msfile.getSeed", [seedBytesHash]);
      const seedRow = seedRows[0];
      if (!seedRow) {
        return { metaAvailable: false, seedPresent: false, seedValid: false, metaConsistent: false, blockCount: "0", missingBlocks: 0, complete: false };
      }
      const store = seedStore();
      const seedPresent = await store.exists(hash);
      const seedSize = seedPresent ? await store.seedSize(hash) : 0;
      const blockCount = Number(seedRow.block_count);
      const seedValid = seedPresent && seedSize % 32 === 0 && seedSize / 32 === blockCount;
      const metaConsistent = Boolean(file)
        && file!.blockCount === blockCount
        && file!.fileSizeBytes === String(seedRow.file_size_bytes);
      let missingBlocks = 0;
      if (seedValid) {
        const kv = await deps.kv();
        const distinct = new Set<string>();
        for (let start = 0; start < blockCount; start += 512) {
          const hashes = await store.readBlockHashes(hash, start, Math.min(512, blockCount - start));
          for (const bash of hashes) distinct.add(bytesToHex(bash));
        }
        for (const blockHash of distinct) {
          if (await kv.getBlockIndex(seedBytesHash, hexToBytes(blockHash)) === undefined) missingBlocks += 1;
        }
      }
      return {
        metaAvailable: Boolean(file),
        seedPresent,
        seedValid,
        metaConsistent,
        blockCount: String(blockCount),
        missingBlocks,
        complete: seedValid && metaConsistent && missingBlocks === 0,
      };
    });
  }

  // ---------- 磁盘暂存（采购已验块直落授权磁盘，#14/#15） ----------

  async function beginDiskStaging(input: MsFileDiskStagingBegin): Promise<{ stagingId: string }> {
    return guard(async () => {
      const seedHashHex = assertHashHex(input.seedHashHex, "Seed Hash");
      const sourceType = assertSourceType(input.sourceType);
      const sourcePublicKeyHex = assertSourcePublicKeyHex(input.sourcePublicKeyHex);
      const existingRows = await (await db()).query(DOMAIN, "msfile.getCommitIntentBySeed", [hexToBytes(seedHashHex)]);
      if (existingRows[0]) return { stagingId: String(existingRows[0].staging_id) };
      const segments = [...(input.directorySegments ?? (sourceType === "purchase" ? ["apps", sourcePublicKeyHex] : []))];
      const candidates = await orderedCandidates(sourcePublicKeyHex, segments[0] === "apps");
      const picked = candidates[0];
      if (!picked) throw volumeFail("storage", "没有可用的授权目录（文件桶），无法暂存购买内容");
      const stagingId = newImportId();
      const { dir } = await resolveSegmentDir(picked, segments, true);
      const tempHandle = await dir.getFileHandle(intentTempName(stagingId), { create: true });
      const writable = await tempHandle.createWritable();
      await writable.close();
      await insertIntent({
        stagingId, kind: "disk", seedHashHex, bucketKey: picked.bucketKey, segments,
        sourceType, sourcePublicKeyHex, stage: "staging", createdAt: isoNow(),
      });
      return { stagingId };
    });
  }

  /** 把已登记块在给定临时文件中的实际字节逐块哈希核对（长度对不证明内容对）。 */
  async function verifyStagedFileBlocks(tempFile: File, received: ReadonlyMap<number, string>): Promise<void> {
    for (const [index, blockHashHex] of received) {
      const start = index * BLOCK_SIZE;
      const slice = tempFile.slice(start, Math.min(start + BLOCK_SIZE, tempFile.size));
      const digest = bytesToHex(await sha256(new Uint8Array(await slice.arrayBuffer())));
      if (digest !== blockHashHex) {
        throw volumeFail("invalid-import", "磁盘暂存文件内容与已验块不一致，提交已终止");
      }
    }
  }

  /** 全量复制暂存临时文件到目标目录同名临时文件（1MiB 分块流式）。 */
  async function copyStagingTempFile(sourceDir: FileSystemDirectoryHandle, tempName: string, destDir: FileSystemDirectoryHandle): Promise<FileSystemFileHandle> {
    const sourceFile = await (await sourceDir.getFileHandle(tempName)).getFile();
    const destHandle = await destDir.getFileHandle(tempName, { create: true });
    const writable = await destHandle.createWritable();
    try {
      for (let offset = 0; offset < sourceFile.size; offset += 1024 * 1024) {
        const chunk = new Uint8Array(await sourceFile.slice(offset, Math.min(offset + 1024 * 1024, sourceFile.size)).arrayBuffer());
        await writable.write(chunk.slice() as Uint8Array<ArrayBuffer>);
      }
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 已中止 */ }
      await destDir.removeEntry(tempName).catch(() => undefined);
      throw error;
    }
    return destHandle;
  }

  /**
   * 下载中途切桶：把已验收块从当前意图桶复制并逐块验哈希到下一可写桶，
   * 验证通过后才更新意图桶并删除源临时文件。配额/权限失败尝试下一候选；
   * 内容不一致立即终止（数据已损坏，不靠换桶解决）；无可用桶抛错保留任务。
   */
  async function relocateDiskStaging(intent: CommitIntent, excludeBucketKeys: ReadonlySet<string>): Promise<CommitIntent> {
    const tempName = intentTempName(intent.stagingId);
    const sourceHandle = await bucketHandle(intent.bucketKey);
    const source = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle: sourceHandle }, intent.segments, false);
    const received = new Map(
      (await (await db()).query(DOMAIN, "msfile.listCommitIntentBlocks", [intent.stagingId]))
        .map((row) => [Number(row.block_index), bytesToHex(row.block_hash as Uint8Array)] as const),
    );
    const candidates = await orderedCandidates(intent.sourcePublicKeyHex, intent.segments[0] === "apps");
    let lastError: unknown;
    for (const picked of candidates) {
      if (picked.bucketKey === intent.bucketKey || excludeBucketKeys.has(picked.bucketKey)) continue;
      const dest = await resolveSegmentDir(picked, intent.segments, true).catch((cause) => {
        lastError = cause;
        return undefined;
      });
      if (!dest) continue;
      try {
        const destHandle = await copyStagingTempFile(source.dir, tempName, dest.dir);
        await verifyStagedFileBlocks(await destHandle.getFile(), received);
      } catch (cause) {
        lastError = cause;
        if (!isQuotaError(cause) && !isPermissionError(cause)) throw cause;
        console.error("MSFile disk staging relocate candidate failed; trying next bucket", { stagingId: intent.stagingId, bucketKey: picked.bucketKey, cause });
        continue;
      }
      await updateIntent(intent.stagingId, picked.bucketKey, "staging", intent.finalName ?? "");
      await source.dir.removeEntry(tempName).catch((cause) => {
        console.error("MSFile disk staging source temp cleanup failed; relocated copy confirmed", { stagingId: intent.stagingId, cause });
      });
      return { ...intent, bucketKey: picked.bucketKey };
    }
    void lastError;
    throw volumeFail("storage", "所有可写授权目录空间不足或不可用，磁盘暂存已保留，请释放空间或授权新目录后重试");
  }

  /**
   * 一批写入一次开流：随机偏移逐块写、close 后单事务登记进度再逐个确认。
   * 同序号重复请求以最后一个为准（字节均已在入队前通过哈希校验）。
   * 配额失败：中止本批未提交流（已登记进度不受影响）→ 切桶复制验哈希 → 整批重试；
   * 权限失败整批拒绝并提示重新授权；无可用桶保留任务与已登记进度。
   */
  async function processStagingWriteBatch(stagingId: string, batch: readonly StagingWriteRequest[]): Promise<void> {
    const failAll = (cause: unknown): void => {
      for (const request of batch) request.reject(cause);
    };
    let intent: CommitIntent | undefined;
    try {
      intent = await loadIntent(stagingId);
    } catch (cause) {
      failAll(cause);
      return;
    }
    if (!intent || intent.kind !== "disk") {
      failAll(volumeFail("invalid-import", "磁盘暂存意图不存在"));
      return;
    }
    const byIndex = new Map<number, StagingWriteRequest>();
    for (const request of batch) byIndex.set(request.blockIndex, request);
    const requests = [...byIndex.values()];
    const tried = new Set<string>();
    for (;;) {
      try {
        const handle = await bucketHandle(intent.bucketKey);
        const { dir } = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle }, intent.segments, true);
        const tempHandle = await dir.getFileHandle(intentTempName(intent.stagingId), { create: true });
        const writable = await tempHandle.createWritable({ keepExistingData: true });
        try {
          for (const request of requests) {
            await writable.seek(request.blockIndex * BLOCK_SIZE);
            await writable.write(request.bytes.slice() as Uint8Array<ArrayBuffer>);
          }
          await writable.close();
        } catch (error) {
          try { await writable.abort(); } catch { /* 已中止 */ }
          throw error;
        }
        break;
      } catch (cause) {
        if (isPermissionError(cause)) {
          failAll(volumeFail("storage", "授权目录写入权限不足，请重新授权该桶后重试"));
          return;
        }
        if (!isQuotaError(cause)) {
          failAll(cause);
          return;
        }
        tried.add(intent.bucketKey);
        try {
          intent = await relocateDiskStaging(intent, tried);
        } catch (relocateCause) {
          failAll(relocateCause);
          return;
        }
      }
    }
    try {
      await (await db()).transact(DOMAIN, requests.map((request) => ({
        statementId: "msfile.insertCommitIntentBlock",
        params: [stagingId, request.blockIndex, hexToBytes(request.blockHashHex)],
      })));
    } catch (cause) {
      failAll(cause);
      return;
    }
    for (const request of batch) request.resolve();
  }

  async function writeDiskStagedBlock(input: { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }): Promise<void> {
    return guard(async () => {
      if (!Number.isSafeInteger(input.blockIndex) || input.blockIndex < 0) throw volumeFail("invalid-import", "块序号无效");
      const blockHashHex = assertHashHex(input.blockHashHex, "Block Hash");
      if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength > BLOCK_SIZE) {
        throw volumeFail("invalid-import", "候选块字节无效");
      }
      const digest = bytesToHex(await sha256(input.bytes));
      if (digest !== blockHashHex) throw volumeFail("invalid-import", "候选块内容与哈希不一致，提交已终止");
      // 入单写者队列：同批并发块合并为一次开流；空间不足在写入阶段切桶续写。
      return await new Promise<void>((resolve, reject) => {
        pushStagingTask(input.stagingId, {
          kind: "write",
          request: { blockIndex: input.blockIndex, blockHashHex, bytes: input.bytes, resolve, reject },
        });
      });
    });
  }

  async function writeDiskStagedBlocks(inputs: readonly { stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }[]): Promise<void> {
    return guard(async () => {
      // 先全量校验（块序/哈希/内容），再一次性入单写者队列合批；
      // 任一块失败整批拒绝，上层保留源数据重试（已落盘进度不撤销）。
      const validated: Array<{ stagingId: string; blockIndex: number; blockHashHex: string; bytes: Uint8Array }> = [];
      // 相同字节对象复用一次哈希校验（大量重复块只验一次，不逐位置重算）。
      const verifiedRefs = new Map<string, Uint8Array>();
      for (const input of inputs) {
        if (!Number.isSafeInteger(input.blockIndex) || input.blockIndex < 0) throw volumeFail("invalid-import", "块序号无效");
        const blockHashHex = assertHashHex(input.blockHashHex, "Block Hash");
        if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength > BLOCK_SIZE) {
          throw volumeFail("invalid-import", "候选块字节无效");
        }
        if (verifiedRefs.get(blockHashHex) !== input.bytes) {
          const digest = bytesToHex(await sha256(input.bytes));
          if (digest !== blockHashHex) throw volumeFail("invalid-import", "候选块内容与哈希不一致，提交已终止");
          verifiedRefs.set(blockHashHex, input.bytes);
        }
        validated.push({ stagingId: input.stagingId, blockIndex: input.blockIndex, blockHashHex, bytes: input.bytes });
      }
      await Promise.all(validated.map((input) => new Promise<void>((resolve, reject) => {
        pushStagingTask(input.stagingId, {
          kind: "write",
          request: { blockIndex: input.blockIndex, blockHashHex: input.blockHashHex, bytes: input.bytes, resolve, reject },
        });
      })));
    });
  }

  async function listDiskStagedBlocks(stagingId: string): Promise<Array<{ blockIndex: number; blockHashHex: string }>> {
    return guard(async () => {
      if (!(await loadIntent(stagingId))) throw volumeFail("invalid-import", "磁盘暂存意图不存在");
      const rows = await (await db()).query(DOMAIN, "msfile.listCommitIntentBlocks", [stagingId]);
      return rows.map((row) => ({ blockIndex: Number(row.block_index), blockHashHex: bytesToHex(row.block_hash as Uint8Array) }));
    });
  }

  async function diskStagingIdForSeed(seedHashHex: string): Promise<string | undefined> {
    return guard(async () => {
      const hash = assertHashHex(seedHashHex, "Seed Hash");
      const rows = await (await db()).query(DOMAIN, "msfile.getCommitIntentBySeed", [hexToBytes(hash)]);
      return rows[0] ? String(rows[0].staging_id) : undefined;
    });
  }

  async function getDiskStagedBlock(stagingId: string, blockIndex: number): Promise<Uint8Array | undefined> {
    return guard(async () => {
      if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) throw volumeFail("invalid-import", "块序号无效");
      // 与写队列串行：避免读到另一写者打开期间的中间快照或切桶中途文件。
      return await enqueueStagingControl(stagingId, async () => {
        const intent = await loadIntent(stagingId);
        if (!intent || intent.kind !== "disk") throw volumeFail("invalid-import", "磁盘暂存意图不存在");
        const handle = await bucketHandle(intent.bucketKey);
        const { dir } = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle }, intent.segments, false);
        const tempHandle = await dir.getFileHandle(intentTempName(stagingId)).catch(() => undefined);
        if (!tempHandle) return undefined;
        const file = await tempHandle.getFile();
        const start = blockIndex * BLOCK_SIZE;
        if (start >= file.size) return undefined;
        return new Uint8Array(await file.slice(start, Math.min(start + BLOCK_SIZE, file.size)).arrayBuffer());
      });
    });
  }

  async function deleteDiskStagedBlock(stagingId: string, blockIndex: number): Promise<void> {
    return guard(async () => {
      await (await db()).execute(DOMAIN, "msfile.deleteCommitIntentBlock", [stagingId, blockIndex]);
    });
  }

  async function abortDiskStaging(stagingId: string): Promise<void> {
    return guard(async () => {
      await enqueueStagingControl(stagingId, async () => {
        const intent = await loadIntent(stagingId);
        if (!intent) return;
        await deleteIntentDiskFiles(intent).catch((cause) => console.error("MSFile disk staging cleanup failed", cause));
        await deleteIntent(stagingId);
      });
    });
  }

  async function completeDiskStaging(input: MsFileDiskStagingComplete): Promise<MsFileCommitResult> {
    return guard(async () => {
      // 先排空在途写入/切桶（意图桶可能已切换），再以最新意图完成提交。
      await drainStagingQueue(input.stagingId);
      const intent = await loadIntent(input.stagingId);
      if (!intent || intent.kind !== "disk") throw volumeFail("invalid-import", "磁盘暂存意图不存在");
      if (!(input.seedBytes instanceof Uint8Array) || input.seedBytes.byteLength % 32 !== 0) {
        throw volumeFail("invalid-import", "Seed 字节无效");
      }
      const blockCount = input.seedBytes.byteLength / 32;
      const seedHashHex = bytesToHex(await sha256(input.seedBytes));
      if (intent.seedHashHex !== undefined && intent.seedHashHex !== seedHashHex) {
        throw volumeFail("invalid-import", "磁盘暂存与 Seed 不一致");
      }
      const fileName = assertMsFileFileName(input.fileName);
      const description = assertMsFileDescription(input.description ?? "");
      const mediaTypeFixed = input.mediaType && input.mediaType.length > 0 ? input.mediaType : "application/octet-stream";
      const createdAt = normalizeCreatedAt(input.createdAt);
      const positionHashes = seedBlockHashesFromBytes(input.seedBytes);
      const store = seedStore();
      const kv = await deps.kv();
      const seedHashBytes = hexToBytes(seedHashHex);
      const existing = await loadFileRow(seedHashHex);
      // 孤儿文件行（无任何物理位置）不算已存在：继续发布新位置而非丢弃
      // 刚刚下载完成的暂存内容。旧位置全部离线/不可用时同样保留本次成品
      // 并登记新位置（复用既有文件行）；仅确有可用位置才复用原记录。
      let existingIsOrphan = false;
      let existingUnavailable = false;
      if (existing) {
        const plainCounts = await (await db()).query(DOMAIN, "msfile.countLocationsBySeed", [seedHashBytes]);
        if (Number(plainCounts[0]?.n ?? 0) > 0) {
          if (await availableLocationCount(seedHashBytes) > 0) {
            await abortDiskStagingInternal(intent);
            return { status: "existing" as const, file: fileEntry(existing) };
          }
          existingUnavailable = true;
        } else {
          existingIsOrphan = true;
        }
      }
      const blockRows = await (await db()).query(DOMAIN, "msfile.listCommitIntentBlocks", [input.stagingId]);
      const received = new Map(blockRows.map((row) => [Number(row.block_index), bytesToHex(row.block_hash as Uint8Array)]));
      for (let index = 0; index < blockCount; index += 1) {
        if (received.get(index) !== positionHashes[index]) {
          throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
        }
      }
      const sourceType = assertSourceType(input.sourceType ?? intent.sourceType);
      const sourcePublicKeyHex = assertSourcePublicKeyHex(input.sourcePublicKeyHex ?? intent.sourcePublicKeyHex);
      // 业务元数据在正式落盘成功后再登记（见索引尝试段）；此处仅读取
      // 既有保留值决定生效描述/来源，已有文件行复用时保留原值不被覆盖。
      const retainedMetadata = await loadFileMetadata(seedHashBytes);
      const effDescription = existingUnavailable && existing ? existing.description : retainedMetadata?.description ?? description;
      const effSourceType = existingUnavailable && existing ? existing.sourceType : retainedMetadata?.sourceType ?? sourceType;
      const effSourcePublicKeyHex = existingUnavailable && existing ? existing.sourcePublicKeyHex : retainedMetadata?.sourcePublicKeyHex ?? sourcePublicKeyHex;
      const effectiveSegments: readonly string[] = input.directorySegments ?? intent.segments;
      const segmentsRelocated = JSON.stringify(effectiveSegments) !== JSON.stringify(intent.segments);
      const ordered = await orderedCandidates(sourcePublicKeyHex, effectiveSegments[0] === "apps");
      const candidates: PickedBucket[] = [];
      const intentHandle = await (await deps.kv()).getBucketHandle(intent.bucketKey).catch(() => undefined);
      if (intentHandle) candidates.push({ bucketKey: intent.bucketKey, handle: intentHandle });
      for (const candidate of ordered) {
        if (!candidates.some((c) => c.bucketKey === candidate.bucketKey)) candidates.push(candidate);
      }
      if (!candidates.length) throw volumeFail("storage", "没有可用的授权目录（文件桶），无法提交购买内容");
      let lastQuotaError: unknown;
      for (const picked of candidates) {
        let copiedTemp = false;
        try {
          const { dir, pathSegments } = await resolveSegmentDir(picked, effectiveSegments, true);
          let tempHandle: FileSystemFileHandle;
          if (picked.bucketKey === intent.bucketKey && !segmentsRelocated) {
            tempHandle = await dir.getFileHandle(intentTempName(input.stagingId));
          } else {
            const sourceHandle = await bucketHandle(intent.bucketKey);
            const source = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle: sourceHandle }, intent.segments, false);
            tempHandle = await copyStagingTempFile(source.dir, intentTempName(input.stagingId), dir);
            copiedTemp = true;
          }
          const tempFile = await tempHandle.getFile();
          let expectedSize = 0n;
          for (let index = 0; index < blockCount; index += 1) {
            const start = index * BLOCK_SIZE;
            const sliceSize = tempFile.slice(start, Math.min(start + BLOCK_SIZE, tempFile.size)).size;
            if (index < blockCount - 1 && sliceSize !== BLOCK_SIZE) {
              throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
            }
            expectedSize += BigInt(sliceSize);
          }
          if (BigInt(tempFile.size) !== expectedSize) {
            throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
          }
          // 最终交付门禁：长度对不证明内容对，逐块核对实际磁盘字节与
          // 已验块哈希（覆盖暂停期间外部篡改与跨桶复制损坏）。
          await verifyStagedFileBlocks(tempFile, received);
          if (copiedTemp) {
            // 复制内容已确认后才把意图桶指向目标桶。
            await updateIntent(input.stagingId, picked.bucketKey, "staging", intent.finalName ?? "");
          }
          const finalized = await finalizeTempInDir({
            bucketKey: picked.bucketKey, dir, pathSegments,
            tempHandle, tempName: intentTempName(input.stagingId),
            baseName: physicalFileName(fileName), expectedSizeBytes: expectedSize,
            onFinalNameChosen: async (candidate) => {
              await updateIntent(input.stagingId, picked.bucketKey, "renaming", candidate);
            },
          });
          if (copiedTemp) {
            const sourceHandle = await (await deps.kv()).getBucketHandle(intent.bucketKey).catch(() => undefined);
            if (sourceHandle) {
              const source = await resolveSegmentDir({ bucketKey: intent.bucketKey, handle: sourceHandle }, intent.segments, false).catch(() => undefined);
              await source?.dir.removeEntry(intentTempName(input.stagingId)).catch(() => undefined);
            }
          }
          // 成品已落盘：索引（Seed/KV/SQLite 发布）失败不撤销成品，
          // 由扫描对账补齐；此处仅记录并清意图后按已交付返回。
          const searchNamePre = makeMsFileSearchName(fileName);
          const fileRowPre: FileRow = existingUnavailable && existing ? existing : {
            seedHashHex, fileName, description: effDescription, mediaType: mediaTypeFixed, fileSizeBytes: String(expectedSize),
            sizeKey: makeMsFileSizeKey(String(expectedSize)), searchName: searchNamePre, blockCount,
            seedSizeBytes: String(input.seedBytes.byteLength), sourceType: effSourceType, sourcePublicKeyHex: effSourcePublicKeyHex,
            createdAt, updatedAt: createdAt,
          };
          let metadataWritten = false;
          try {
            // 成品已落盘：先登记业务元数据（购买来源恢复依据），再写 Seed/KV/发布。
            // 元数据写入失败时保留提交意图（其携带来源供恢复补登），不删唯一依据。
            await (await db()).execute(DOMAIN, "msfile.insertFileMetadataIgnore", [
              seedHashBytes, effDescription, effSourceType, effSourcePublicKeyHex,
            ]);
            metadataWritten = true;
            await store.writeSeed(seedHashHex, (async function* () {
              for (let offset = 0; offset < input.seedBytes.byteLength; offset += 1024 * 1024) {
                yield input.seedBytes.subarray(offset, Math.min(offset + 1024 * 1024, input.seedBytes.byteLength));
              }
            })());
            const firstIndexByHash = new Map<string, number>();
            positionHashes.forEach((blockHashHex, index) => {
              if (!firstIndexByHash.has(blockHashHex)) firstIndexByHash.set(blockHashHex, index);
            });
            const uniqueHashes = [...new Set(positionHashes)];
            for (let start = 0; start < uniqueHashes.length; start += 512) {
              const chunk = uniqueHashes.slice(start, start + 512);
              await kv.putBlockIndexes(seedHashBytes, chunk.map((blockHashHex) => ({
                blockHash: hexToBytes(blockHashHex),
                blockIndex: firstIndexByHash.get(blockHashHex)!,
              })));
            }
            const searchName = makeMsFileSearchName(fileName);
            const createdMs = Date.parse(createdAt);
            const fileSizeBytes = String(expectedSize);
            const steps: SqliteStep[] = [
              ...(existingIsOrphan ? [
                { statementId: "msfile.deleteFileRow", params: [seedHashBytes] },
                { statementId: "msfile.deleteSearchTokensBySeed", params: [seedHashBytes] },
              ] : []),
              {
                statementId: "msfile.insertSeedOrIgnore",
                params: [seedHashBytes, Number(expectedSize), blockCount, mediaTypeFixed, fileName, effDescription, effSourceType, effSourcePublicKeyHex, createdMs],
              },
              {
                statementId: "msfile.insertLocation",
                params: [picked.bucketKey, finalized.relativePath, finalized.fileName, finalized.size, finalized.lastModifiedMs, seedHashBytes],
              },
              ...(existingUnavailable ? [] : [
                {
                  statementId: "msfile.insertFileRow",
                  params: [
                    seedHashBytes, fileName, effDescription, mediaTypeFixed, fileSizeBytes,
                    makeMsFileSizeKey(fileSizeBytes), searchName, blockCount,
                    String(input.seedBytes.byteLength), effSourceType, effSourcePublicKeyHex, createdAt, createdAt,
                  ],
                },
                ...makeMsFileSearchTokens(searchName).map((token) => ({
                  statementId: "msfile.insertSearchToken",
                  params: [token, seedHashBytes],
                })),
              ]),
              { statementId: "msfile.upsertBlockIndexState", params: [seedHashBytes] },
              { statementId: "msfile.deleteCommitIntent", params: [input.stagingId] },
            ];
            await (await db()).transact(DOMAIN, steps);
          } catch (cause) {
            console.error("MSFile disk staging index publish failed; final file retained for scan reconciliation", cause);
            if (metadataWritten) {
              await deleteIntent(input.stagingId).catch(() => undefined);
            } else {
              console.error("MSFile disk staging metadata registration failed; commit intent retained as source recovery basis", { stagingId: input.stagingId });
            }
            return { status: "added" as const, file: fileEntry(fileRowPre) };
          }
          const fileRow: FileRow = fileRowPre;
          const gcRows = await (await db()).query(DOMAIN, "msfile.getGcTask", [seedHashBytes]);
          if (gcRows[0]) {
            await runGcTask(seedHashHex).catch((cause) => console.error("MSFile gc task deferred", cause));
          }
          return { status: "added" as const, file: fileEntry(fileRow) };
        } catch (error) {
          if (copiedTemp) {
            const resolved = await resolveSegmentDir(picked, effectiveSegments, true).catch(() => undefined);
            await resolved?.dir.removeEntry(intentTempName(input.stagingId)).catch(() => undefined);
            // 源临时文件仍在原意图桶：失败时把意图指回源桶，避免下轮按
            // 已删的目标临时文件续传。
            await updateIntent(input.stagingId, intent.bucketKey, "staging", intent.finalName ?? "").catch(() => undefined);
          }
          if (isPermissionError(error)) {
            throw volumeFail("storage", "授权目录写入权限不足，请重新授权该桶后重试");
          }
          if (!isQuotaError(error)) throw error;
          lastQuotaError = error;
        }
      }
      void lastQuotaError;
      throw volumeFail("storage", "所有可写授权目录空间不足，无法提交购买内容");
    });
  }

  async function abortDiskStagingInternal(intent: CommitIntent): Promise<void> {
    await deleteIntentDiskFiles(intent).catch(() => undefined);
    await deleteIntent(intent.stagingId).catch(() => undefined);
  }

  /** 意图恢复：import 意图回滚残留；disk 意图仅在已发布时清理（任务可续传）。 */
  async function processCommitIntents(): Promise<void> {
    const rows = await (await db()).query(DOMAIN, "msfile.listCommitIntents");
    for (const row of rows) {
      const intent = intentFromRow(row);
      try {
        if (intent.kind === "disk") {
          if (intent.finalName && intent.seedHashHex) {
            const segments = intent.segments.map((segment) => physicalFileName(segment));
            const relativePath = [...segments, intent.finalName].join("/");
            const locRows = await (await db()).query(DOMAIN, "msfile.getLocation", [intent.bucketKey, relativePath]);
            if (locRows[0] && bytesToHex(locRows[0].seed_hash as Uint8Array) === intent.seedHashHex) {
              // 已发布文件行在位：若业务元数据缺失（登记曾失败），按意图来源补登后清意图。
              await (await db()).execute(DOMAIN, "msfile.insertFileMetadataIgnore", [
                hexToBytes(intent.seedHashHex), "", intent.sourceType, intent.sourcePublicKeyHex,
              ]).catch((cause) => console.error("MSFile metadata recovery registration failed", cause));
              await deleteIntent(intent.stagingId);
            }
          }
          continue;
        }
        if (intent.kind !== "import") continue;
        if (!hasImportLocks) continue;
        await navigator.locks.request(importLockName(intent.stagingId), { mode: "exclusive", ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await deleteIntentDiskFiles(intent).catch(() => undefined);
          await deleteIntent(intent.stagingId).catch(() => undefined);
        });
      } catch (cause) {
        console.error("MSFile commit intent recovery failed", { stagingId: intent.stagingId, cause });
      }
    }
  }

  function close(): void {
    closed = true;
    for (const importId of [...importLockHolds.keys()]) releaseImportLock(importId);
  }

  const volume: MsFileVolume = {
    beginImport,
    declareImportCandidate,
    recoverStaleImports,
    putImportBlocks,
    hasBlocks,
    commitImport,
    abortImport,
    cleanupCandidate,
    listStagingImports,
    search,
    listMediaTypes,
    listSources,
    getFile,
    listLocations,
    updateFileDescription,
    statSeed,
    listSeeds,
    listCommittedSeedHashes,
    getSeedBytes,
    getBlock,
    getBlocks,
    rebuildBlockIndexes,
    beginDiskStaging,
    writeDiskStagedBlock,
    writeDiskStagedBlocks,
    runGcTasks,
    listDiskStagedBlocks,
    diskStagingIdForSeed,
    completeDiskStaging,
    abortDiskStaging,
    getDiskStagedBlock,
    deleteDiskStagedBlock,
    readRange,
    verifySeed,
    close,
  };
  return volume;
}
