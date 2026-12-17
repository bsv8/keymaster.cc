// MSFile 唯一系统仓引擎：在绑定的 msfile 插件数据库连接上执行短事务。
// 自 Runtime 的 indexedDbWalletStore 原样迁入（搜索游标 v2、驱动选择、
// token 搜索与导入恢复/所有权锁语义不变）；库与表的创建归 database.ts 的定义，
// 本引擎不自行 open 或关闭连接。仓内同时持有 seller_prices：搜索定价筛选
// 在游标扫描内按候选哈希点读该表，返回行附加卖方价字段。
import type {
  MsFileCommitInput,
  MsFileCommitResult,
  MsFileFileEntry,
  MsFileMutationResult,
  MsFileImportRegistration,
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
} from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import {
  MSFILE_BLOCKS_STORE,
  MSFILE_FILES_STORE,
  MSFILE_GC_BLOCKS_STORE,
  MSFILE_GC_TASKS_STORE,
  MSFILE_IMPORT_BLOCKS_STORE,
  MSFILE_IMPORTS_STORE,
  MSFILE_SEED_BLOCKS_STORE,
  MSFILE_SEEDS_STORE,
  MSFILE_SELLER_PRICES_STORE,
} from "../database.js";
import { resolveConnection, type ConnectionProvider } from "./rowStore.js";

// ---------- MSFile 共享系统仓引擎（专用仓，见 contracts MsFileVolume） ----------
//
// 硬切换新库（代次命名空间）：旧系统仓与应用仓不读取、不枚举、
// 不删除。内容表：files（主键 Seed Hash，含唯一来源）、seeds、blocks（按内容
// 哈希全局去重）、seedBlocks（[Seed Hash, 块序号] 顺序关系）、imports。

const BLOCK_SIZE = 256 * 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const DELETE_BLOCK_BATCH = 512;

interface FileRow {
  seedHashHex: string;
  fileName: string;
  description: string;
  mediaType: string;
  fileSizeBytes: string;
  sizeKey: string;
  searchName: string;
  // [词, seedHashHex] 复合词键：multiEntry 索引可按词范围游标续扫。
  searchTokenKeys: Array<[string, string]>;
  blockCount: number;
  seedSizeBytes: string;
  sourceType: MsFileSourceType;
  sourcePublicKeyHex: string;
  createdAt: string;
  updatedAt: string;
}

interface SeedRow {
  seedHashHex: string;
  seedBytes: Uint8Array;
  fileSizeBytes: string;
  blockCount: number;
  seedSizeBytes: string;
  createdAt: string;
  updatedAt: string;
}

interface BlockRow {
  blockHashHex: string;
  bytes: Uint8Array;
}

interface SeedBlockRow {
  seedHashHex: string;
  blockIndex: number;
  blockHashHex: string;
}

interface ImportRow {
  importId: string;
  candidateSeedHashHex?: string;
  createdAt: string;
  updatedAt: string;
}

interface ImportBlockRow {
  importId: string;
  blockHashHex: string;
}

function volumeFail(code: MsFileVolumeErrorCode, message: string): MsFileVolumeError {
  return new MsFileVolumeError(code, message);
}
type MsFileVolumeErrorCode = ConstructorParameters<typeof MsFileVolumeError>[0];

function mapVolumeError(cause: unknown): MsFileVolumeError {
  if (cause instanceof MsFileVolumeError) return cause;
  const name = cause && typeof cause === "object" ? (cause as { name?: unknown }).name : undefined;
  if (name === "QuotaExceededError") return volumeFail("storage", "本地存储空间不足");
  if (name === "AbortError") return volumeFail("cancelled", "操作已取消");
  const detail = cause instanceof Error ? cause.message : String(cause);
  return volumeFail("storage", `文件仓操作失败：${detail}`);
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

function hashBytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** 从 Seed 字节按位置取块哈希（十进制位置 → 十六进制哈希）。 */
function seedBlockHashes(seedBytes: Uint8Array): string[] {
  const hashes: string[] = [];
  for (let offset = 0; offset + 32 <= seedBytes.byteLength; offset += 32) {
    hashes.push(hashBytesToHex(seedBytes.subarray(offset, offset + 32)));
  }
  return hashes;
}

interface SellerPriceRow {
  seedHashHex: string;
  seedPriceSatoshis: string;
  fullBlockPriceSatoshis: string;
  updatedAt: string;
}

interface TxStores {
  files: IDBObjectStore;
  seeds: IDBObjectStore;
  blocks: IDBObjectStore;
  seedBlocks: IDBObjectStore;
  imports: IDBObjectStore;
  importBlocks: IDBObjectStore;
  gcBlocks: IDBObjectStore;
  gcTasks: IDBObjectStore;
  sellerPrices: IDBObjectStore;
}

export function createMsFileVolumeDatabase(
  connectionProvider: ConnectionProvider,
  options: { now?: () => number } = {},
): MsFileVolume {
  const now = options.now ?? Date.now;
  const isoNow = () => new Date(now()).toISOString();
  let closed = false;
  // 导入所有权：每登记一把跨实例 Web Lock（无 locks 能力的环境不做所有权恢复）。
  const importLockHolds = new Map<string, () => void>();
  const hasImportLocks = typeof navigator !== "undefined" && !!navigator.locks;
  const importLockName = (importId: string) => `msfile-import-${importId}`;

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

  function storesOf(transaction: IDBTransaction): TxStores {
    // 只按需访问事务范围内的仓库：范围外的 objectStore() 访问会抛 NotFound。
    return {
      get files() { return transaction.objectStore(MSFILE_FILES_STORE); },
      get seeds() { return transaction.objectStore(MSFILE_SEEDS_STORE); },
      get blocks() { return transaction.objectStore(MSFILE_BLOCKS_STORE); },
      get seedBlocks() { return transaction.objectStore(MSFILE_SEED_BLOCKS_STORE); },
      get imports() { return transaction.objectStore(MSFILE_IMPORTS_STORE); },
      get importBlocks() { return transaction.objectStore(MSFILE_IMPORT_BLOCKS_STORE); },
      get gcBlocks() { return transaction.objectStore(MSFILE_GC_BLOCKS_STORE); },
      get gcTasks() { return transaction.objectStore(MSFILE_GC_TASKS_STORE); },
      get sellerPrices() { return transaction.objectStore(MSFILE_SELLER_PRICES_STORE); },
    };
  }

  async function withTx<T>(stores: string[], mode: IDBTransactionMode, body: (stores: TxStores) => Promise<T>): Promise<T> {
    assertOpen();
    try {
      const connection = await resolveConnection(connectionProvider);
      return await connection.run(stores, mode, (transaction) => body(storesOf(transaction)));
    } catch (cause) {
      throw mapVolumeError(cause);
    }
  }

  const ALL_STORES = [MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE, MSFILE_SEED_BLOCKS_STORE, MSFILE_IMPORTS_STORE, MSFILE_IMPORT_BLOCKS_STORE];

  function importRange(importId: string): IDBKeyRange {
    return IDBKeyRange.bound([importId, ""], [importId, "\uffff"]);
  }

  async function deleteImportBlocks(stores: TxStores, importId: string): Promise<void> {
    await idbRequest(stores.importBlocks.delete(importRange(importId)));
  }

  async function writable<T>(stores: string[], body: (stores: TxStores) => Promise<T>): Promise<T> {
    return withTx(stores, "readwrite", body);
  }

  async function readable<T>(stores: string[], body: (stores: TxStores) => Promise<T>): Promise<T> {
    return withTx(stores, "readonly", body);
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

  /** 游标逐项访问；visit 返回 false 提前停止。 */
  async function eachCursor(
    source: IDBObjectStore | IDBIndex,
    range: IDBKeyRange | null,
    visit: (cursor: IDBCursorWithValue) => Promise<boolean | void>,
  ): Promise<void> {
    const request = source.openCursor(range);
    await new Promise<void>((resolve, reject) => {
      request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve();
          return;
        }
        void visit(cursor).then((cont) => {
          if (cont === false) resolve();
          else cursor.continue();
        }, reject);
      };
    });
  }

  async function hasStagingCandidate(stores: TxStores, seedHashHex: string): Promise<boolean> {
    return (await idbRequest(stores.imports.index("byCandidate").getKey(seedHashHex))) !== undefined;
  }

  async function requireCommittedFile(stores: TxStores, seedHashHex: string): Promise<FileRow> {
    const row = await idbRequest<FileRow | undefined>(stores.files.get(seedHashHex));
    if (!row) throw volumeFail("storage", "已提交文件不存在");
    return row;
  }

  // ---------- 块与 Seed 回收 ----------

  async function blockStillReferenced(stores: TxStores, blockHashHex: string): Promise<boolean> {
    const range = IDBKeyRange.bound([blockHashHex, ""], [blockHashHex, "\uffff"]);
    if (await idbRequest(stores.seedBlocks.index("byBlock").getKey(range)) !== undefined) return true;
    return await idbRequest(stores.importBlocks.index("byBlock").getKey(range)) !== undefined;
  }

  // 每批原子完成引用移除、块回收和进度提交。重启、并发取消或重新入库后
  // 都从尚存的行继续，不依赖上一次调用保存在内存里的集合。
  async function runGcTask(seedHashHex: string): Promise<void> {
    const candidates = IDBKeyRange.bound([seedHashHex, ""], [seedHashHex, "\uffff"]);
    const positions = IDBKeyRange.bound([seedHashHex, 0], [seedHashHex, Number.MAX_SAFE_INTEGER]);
    for (;;) {
      const more = await writable([...ALL_STORES, MSFILE_GC_TASKS_STORE, MSFILE_GC_BLOCKS_STORE], async stores => {
        if (await idbRequest(stores.gcTasks.getKey(seedHashHex)) === undefined) return false;
        if (await hasStagingCandidate(stores, seedHashHex)) return false;
        const published = await idbRequest(stores.files.getKey(seedHashHex)) !== undefined;
        const hashes = new Set<string>();
        const pending = await idbRequest<Array<{ blockHashHex: string }>>(stores.gcBlocks.getAll(candidates, DELETE_BLOCK_BATCH));
        for (const { blockHashHex } of pending) {
          hashes.add(blockHashHex);
          await idbRequest(stores.gcBlocks.delete([seedHashHex, blockHashHex]));
        }
        const available = DELETE_BLOCK_BATCH - pending.length;
        const rows = published || !available ? [] :
          await idbRequest<SeedBlockRow[]>(stores.seedBlocks.getAll(positions, available));
        for (const row of rows) {
          hashes.add(row.blockHashHex);
          await idbRequest(stores.seedBlocks.delete([seedHashHex, row.blockIndex]));
        }
        for (const hash of hashes) {
          if (!(await blockStillReferenced(stores, hash))) await idbRequest(stores.blocks.delete(hash));
        }
        if (pending.length + rows.length === DELETE_BLOCK_BATCH) return true;
        if (!published) await idbRequest(stores.seeds.delete(seedHashHex));
        await idbRequest(stores.gcTasks.delete(seedHashHex));
        return false;
      });
      if (!more) return;
    }
  }

  /** 恢复执行全部未完成回收任务（冷启动/导入前调用）。 */
  async function processGcTasks(): Promise<void> {
    const seeds = await readable([MSFILE_GC_TASKS_STORE], async (stores) =>
      idbRequest(stores.gcTasks.getAllKeys() as IDBRequest<IDBValidKey[]>));
    for (const seed of seeds) {
      try {
        await runGcTask(String(seed));
      } catch (cause) {
        console.error("MSFile gc task failed", cause);
      }
    }
  }

  // ---------- 导入登记与提交 ----------

  async function beginImport(): Promise<MsFileImportRegistration> {
    const importId = newImportId();
    await acquireImportLock(importId);
    try {
      const stamp = isoNow();
      await writable([MSFILE_IMPORTS_STORE], async (stores) => {
        await idbRequest(stores.imports.add({
          importId,
          createdAt: stamp,
          updatedAt: stamp,
        } satisfies ImportRow));
      });
      return { importId };
    } catch (cause) {
      releaseImportLock(importId);
      throw cause;
    }
  }

  /** 登记候选哈希：须在检查/复用已有块之前调用，回收才知在途引用。 */
  async function declareImportCandidate(importId: string, seedHashHex: string): Promise<void> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    await writable([MSFILE_IMPORTS_STORE], async (stores) => {
      const row = await getStagingImport(stores, importId);
      if (row.candidateSeedHashHex !== hash) {
        row.candidateSeedHashHex = hash;
        row.updatedAt = isoNow();
        await idbRequest(stores.imports.put(row));
      }
    });
  }

  /**
   * 中断恢复：只清理所有者锁可获取的登记（所有者已退出）。
   * 锁被其他实例持有表示任务仍在正常执行，跳过不杀。
   */
  async function recoverStaleImports(): Promise<void> {
    assertOpen();
    // 冷启动恢复：先执行未完成的回收任务（删除/中止登记），再清中断导入。
    await processGcTasks();
    if (!hasImportLocks) {
      console.error("MSFile import recovery skipped: Web Locks unavailable");
      return;
    }
    const staging = await listStagingImports();
    for (const item of staging) {
      try {
        await navigator.locks.request(importLockName(item.importId), { mode: "exclusive", ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await abortImport(item.importId, item.candidateSeedHashHex);
        });
      } catch (cause) {
        console.error("MSFile stale import recovery failed", cause);
      }
    }
  }

  async function getStagingImport(stores: TxStores, importId: string): Promise<ImportRow> {
    const row = await idbRequest<ImportRow | undefined>(stores.imports.get(importId));
    if (!row) throw volumeFail("import-not-found", "导入登记不存在");
    return row;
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
      const { result, pending } = await writable([...ALL_STORES, MSFILE_GC_TASKS_STORE], async stores => ({
        result: await commitInTransaction({ stores, seedHashHex, fileSizeBytes, description, mediaType, fileName, sourceType, sourcePublicKeyHex, createdAt, input }),
        pending: await idbRequest(stores.gcTasks.getKey(seedHashHex)) !== undefined,
      }));
      // 同 Seed 的最后一个在途任务也可能以成功提交结束。
      if (pending) await runGcTask(seedHashHex).catch(cause => console.error("MSFile gc task deferred", cause));
      return result;
    } finally {
      releaseImportLock(input.importId);
    }
  }

  async function commitInTransaction(args: {
    stores: TxStores;
    seedHashHex: string;
    fileSizeBytes: string;
    description: string;
    mediaType: string;
    fileName: string;
    sourceType: MsFileSourceType;
    sourcePublicKeyHex: string;
    createdAt: string;
    input: MsFileCommitInput;
  }): Promise<MsFileCommitResult> {
    const { stores, seedHashHex, fileSizeBytes, description, mediaType, fileName, sourceType, sourcePublicKeyHex, createdAt, input } = args;
    const row = await idbRequest<ImportRow | undefined>(stores.imports.get(input.importId));
    if (!row) throw volumeFail("import-not-found", "导入登记不存在");
    if (row.candidateSeedHashHex !== undefined && row.candidateSeedHashHex !== seedHashHex) {
      throw volumeFail("invalid-import", "候选哈希与导入登记不一致");
    }
    // 提交完整性：候选块必须齐备，任何缺块都不得生成已提交文件行。
    for (const blockHash of new Set(seedBlockHashes(input.seedBytes))) {
      const block = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
      if (!block) throw volumeFail("invalid-import", "候选文件块不完整，提交已终止");
    }
    const existing = await idbRequest<FileRow | undefined>(stores.files.get(seedHashHex));
    if (existing) {
      const seedRow = await idbRequest<SeedRow | undefined>(stores.seeds.get(seedHashHex));
      if (seedRow && (seedRow.fileSizeBytes !== fileSizeBytes || seedRow.blockCount !== input.blockCount)) {
        throw volumeFail("invalid-import", "相同 Seed Hash 的内容固有属性不一致");
      }
      // 只结束本任务；原文件、来源与元数据不变，其他在途任务不受影响。
      await idbRequest(stores.imports.delete(input.importId));
      await deleteImportBlocks(stores, input.importId);
      return { status: "existing", file: fileEntry(existing) };
    }
    let seedRow = await idbRequest<SeedRow | undefined>(stores.seeds.get(seedHashHex));
    if (seedRow) {
      if (seedRow.fileSizeBytes !== fileSizeBytes || seedRow.blockCount !== input.blockCount) {
        throw volumeFail("invalid-import", "相同 Seed Hash 的内容固有属性不一致");
      }
    } else {
      seedRow = {
        seedHashHex,
        seedBytes: input.seedBytes.slice(),
        fileSizeBytes,
        blockCount: input.blockCount,
        seedSizeBytes: String(input.seedBytes.byteLength),
        createdAt,
        updatedAt: createdAt,
      };
      await idbRequest(stores.seeds.put(seedRow));
    }
    // 顺序关系与文件行同事务提交：后续读取/回收只经 seedBlocks 定位块。
    const orderedHashes = seedBlockHashes(input.seedBytes);
    for (let blockIndex = 0; blockIndex < orderedHashes.length; blockIndex += 1) {
      await idbRequest(stores.seedBlocks.put({
        seedHashHex,
        blockIndex,
        blockHashHex: orderedHashes[blockIndex]!,
      } satisfies SeedBlockRow));
    }
    const searchName = makeMsFileSearchName(fileName);
    const fileRow: FileRow = {
      seedHashHex,
      fileName,
      description,
      mediaType,
      fileSizeBytes,
      sizeKey: makeMsFileSizeKey(fileSizeBytes),
      searchName,
      searchTokenKeys: makeMsFileSearchTokens(searchName).map((token) => [token, seedHashHex] as [string, string]),
      blockCount: input.blockCount,
      seedSizeBytes: String(input.seedBytes.byteLength),
      sourceType,
      sourcePublicKeyHex,
      createdAt,
      updatedAt: createdAt,
    };
    // 主键即唯一性：add 保证不覆盖；查重与新增在同一事务内完成。
    await idbRequest(stores.files.add(fileRow));
    await idbRequest(stores.imports.delete(input.importId));
    await deleteImportBlocks(stores, input.importId);
    return { status: "added", file: fileEntry(fileRow) };
  }

  async function putImportBlocks(
    importId: string,
    seedHashHex: string,
    blocks: readonly { blockHashHex: string; bytes?: Uint8Array }[],
    signal?: AbortSignal,
  ): Promise<void> {
    assertNotAborted(signal);
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    if (blocks.length > 64) throw volumeFail("invalid-import", "单批块数超出上限");
    await writable([MSFILE_BLOCKS_STORE, MSFILE_IMPORTS_STORE, MSFILE_IMPORT_BLOCKS_STORE], async (stores) => {
      const row = await getStagingImport(stores, importId);
      let changed = row.candidateSeedHashHex !== hash;
      for (const block of blocks) {
        assertNotAborted(signal);
        const blockHash = assertHashHex(block.blockHashHex, "Block Hash");
        if (block.bytes !== undefined) {
          if (!(block.bytes instanceof Uint8Array) || block.bytes.byteLength > BLOCK_SIZE) {
            throw volumeFail("invalid-import", "候选块字节无效");
          }
          const existing = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
          if (!existing) {
            await idbRequest(stores.blocks.put({ blockHashHex: blockHash, bytes: block.bytes.slice() }));
          }
        }
        // 每块登记候选引用（复用块同样登记），保护其不被并发删除回收。
        await idbRequest(stores.importBlocks.put({ importId, blockHashHex: blockHash } satisfies ImportBlockRow) as IDBRequest<IDBValidKey>);
      }
      if (changed) {
        row.candidateSeedHashHex = hash;
        row.updatedAt = isoNow();
        await idbRequest(stores.imports.put(row));
      }
    });
  }

  async function hasBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Set<string>> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_BLOCKS_STORE], async (stores) => {
      const present = new Set<string>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        const row = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
        if (row) present.add(blockHash);
      }
      return present;
    });
  }

  async function abortImport(importId: string, candidateSeedHashHex?: string): Promise<void> {
    const candidate = candidateSeedHashHex === undefined ? undefined : assertHashHex(candidateSeedHashHex, "Seed Hash");
    let hash: string | undefined;
    try {
      hash = await writable(
        [MSFILE_IMPORTS_STORE, MSFILE_IMPORT_BLOCKS_STORE, MSFILE_GC_TASKS_STORE, MSFILE_GC_BLOCKS_STORE],
        async stores => {
          const row = await idbRequest<ImportRow | undefined>(stores.imports.get(importId));
          if (!row) return undefined;
          const seedHashHex = row.candidateSeedHashHex ?? candidate;
          if (seedHashHex) {
            await eachCursor(stores.importBlocks, importRange(importId), async cursor => {
              const { blockHashHex } = cursor.value as ImportBlockRow;
              await idbRequest(stores.gcBlocks.put({ seedHashHex, blockHashHex }));
              return true;
            });
            await idbRequest(stores.gcTasks.put({ seedHashHex, createdAt: isoNow() }));
          }
          await deleteImportBlocks(stores, importId);
          await idbRequest(stores.imports.delete(importId));
          return seedHashHex;
        },
      );
    } finally {
      releaseImportLock(importId);
    }
    if (hash) await cleanupCandidate(hash);
  }

  async function cleanupCandidate(seedHashHex: string): Promise<void> {
    await runGcTask(assertHashHex(seedHashHex, "Seed Hash"));
  }

  async function listStagingImports(): Promise<MsFileStagingImport[]> {
    return readable([MSFILE_IMPORTS_STORE], async (stores) => {
      const rows = await idbRequest<ImportRow[]>(stores.imports.getAll());
      return rows.map((row) => ({
        importId: row.importId,
        ...(row.candidateSeedHashHex === undefined ? {} : { candidateSeedHashHex: row.candidateSeedHashHex }),
        createdAt: row.createdAt,
      }));
    });
  }

  // ---------- 平铺列表与搜索 ----------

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
    /** 来源模式下最后返回行的完整排序键分量（仅按类型筛选时公钥不固定，必须携带）。 */
    lastSourcePublicKeyHex?: string;
  }

  async function search(input: MsFileSearchInput): Promise<MsFileSearchPage> {
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    const q = normalizeMsFileSearchQuery(input.query ?? "");
    const minKey = input.minSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.minSizeBytes, "下界"));
    const maxKey = input.maxSizeBytes === undefined ? undefined : makeMsFileSizeKey(assertCanonicalUint64Decimal(input.maxSizeBytes, "上界"));
    const sourceType = input.sourceType === undefined ? undefined : assertSourceType(input.sourceType);
    const sourcePublicKeyHex = input.sourcePublicKeyHex === undefined ? undefined : assertSourcePublicKeyHex(input.sourcePublicKeyHex);
    const priced = input.pricing === undefined ? undefined : input.pricing === "priced";
    // 旧调用可传入哈希集合（过渡期）；缺省时在游标扫描内按候选点读 seller_prices。
    const pricedSeedHashes = input.pricedSeedHashes;
    // 完整 Seed Hash 直接按键定位（不建全文索引、不走询价）；其余文本走文件名搜索。
    const hashQuery = HASH_PATTERN.test(q) ? q : undefined;
    return readable([MSFILE_FILES_STORE, MSFILE_SELLER_PRICES_STORE], async (stores) => {
      const filesIndex = (name: string) => stores.files.index(name);
      const sellerPriceOf = async (seedHashHex: string): Promise<SellerPriceRow | undefined> =>
        pricedSeedHashes !== undefined
          ? (pricedSeedHashes.has(seedHashHex) ? { seedHashHex, seedPriceSatoshis: "", fullBlockPriceSatoshis: "", updatedAt: "" } : undefined)
          : idbRequest<SellerPriceRow | undefined>(stores.sellerPrices.get(seedHashHex));
      const matches = async (row: FileRow): Promise<boolean> => {
        if (input.mediaType !== undefined && row.mediaType !== input.mediaType) return false;
        if (sourceType !== undefined && row.sourceType !== sourceType) return false;
        if (sourcePublicKeyHex !== undefined && row.sourcePublicKeyHex !== sourcePublicKeyHex) return false;
        if (priced !== undefined && ((await sellerPriceOf(row.seedHashHex)) !== undefined) !== priced) return false;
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

      // 选择驱动：按候选池大小取最小者（count 只数索引项，不加载记录）。
      type Driver = { mode: SearchCursorPayload["mode"]; count: number; token?: string };
      let driver: Driver;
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
            const count = await idbRequest<number>(filesIndex("bySearchTokens").count(IDBKeyRange.bound([token, ""], [token, "\uffff\uffff"])));
            if (!best || count < best.count) best = { mode: "token", count, token };
          }
          if (best) options.push(best);
        } else if (points.length === 1) {
          const count = await idbRequest<number>(filesIndex("bySearchTokens").count(IDBKeyRange.bound([points[0]!, ""], [points[0]!, "\uffff\uffff"])));
          options.push({ mode: "token", count, token: points[0] });
        }
        if (sourceType !== undefined && sourcePublicKeyHex !== undefined) {
          const range = IDBKeyRange.bound([sourceType, sourcePublicKeyHex, ""], [sourceType, sourcePublicKeyHex, "\uffff\uffff"]);
          options.push({ mode: "source", count: await idbRequest<number>(filesIndex("bySource").count(range)) });
        } else if (sourcePublicKeyHex !== undefined) {
          const range = IDBKeyRange.bound([sourcePublicKeyHex, ""], [sourcePublicKeyHex, "\uffff\uffff"]);
          options.push({ mode: "sourceKey", count: await idbRequest<number>(filesIndex("bySourcePublicKey").count(range)) });
        } else if (sourceType !== undefined) {
          const range = IDBKeyRange.bound([sourceType, "", ""], [sourceType, "\uffff\uffff", "\uffff\uffff"]);
          options.push({ mode: "source", count: await idbRequest<number>(filesIndex("bySource").count(range)) });
        }
        if (input.mediaType !== undefined) {
          const range = IDBKeyRange.bound([input.mediaType, ""], [input.mediaType, "\uffff\uffff"]);
          options.push({ mode: "media", count: await idbRequest<number>(filesIndex("byMediaType").count(range)) });
        }
        if (minKey !== undefined || maxKey !== undefined) {
          const range = IDBKeyRange.bound(
            [minKey ?? "", ""],
            [maxKey ?? "\uffff\uffff", "\uffff\uffff"],
            false,
            maxKey === undefined,
          );
          options.push({ mode: "size", count: await idbRequest<number>(filesIndex("bySizeKey").count(range)) });
        }
        options.push({ mode: "name", count: await idbRequest<number>(stores.files.count()) });
        const priority: Record<Driver["mode"], number> = { token: 0, source: 1, sourceKey: 1, media: 2, size: 3, name: 4, hash: 0 };
        options.sort((a, b) => a.count - b.count || priority[a.mode] - priority[b.mode]);
        driver = options[0]!;
      }

      const collected: FileRow[] = [];
      let lastScanned = payload?.last ?? "";
      let lastScannedKey = payload?.lastKey ?? "";
      let hasMore = false;
      let scanned = 0;

      const consider = async (hash: string): Promise<boolean> => {
        lastScanned = hash;
        const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
        if (!row) return true;
        if (await matches(row)) {
          collected.push(row);
          if (collected.length > limit) {
            hasMore = true;
            return false;
          }
        }
        scanned += 1;
        if (scanned % 256 === 0) assertNotAborted(input.signal);
        return true;
      };

      if (driver.mode === "hash") {
        // Hash 定位只访问主键单行；续页游标从不以此模式签发（单行即结果集）。
        if (payload === undefined && hashQuery !== undefined) await consider(hashQuery);
      } else if (driver.mode === "token") {
        const token = driver.token!;
        const range = payload === undefined
          ? IDBKeyRange.bound([token, ""], [token, "\uffff\uffff"])
          : IDBKeyRange.bound([token, payload.last], [token, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySearchTokens"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "media") {
        const mediaType = input.mediaType!;
        const range = payload === undefined
          ? IDBKeyRange.bound([mediaType, ""], [mediaType, "\uffff\uffff"])
          : IDBKeyRange.bound([mediaType, payload.last], [mediaType, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("byMediaType"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "source" && sourceType !== undefined && sourcePublicKeyHex !== undefined) {
        const range = payload === undefined
          ? IDBKeyRange.bound([sourceType, sourcePublicKeyHex, ""], [sourceType, sourcePublicKeyHex, "\uffff\uffff"])
          : IDBKeyRange.bound([sourceType, sourcePublicKeyHex, payload.last], [sourceType, sourcePublicKeyHex, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySource"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "source" && sourceType !== undefined) {
        // 仅类型筛选时公钥不固定：续页下界必须用最后返回行的完整键 [类型, 公钥, Hash]。
        const range = payload === undefined
          ? IDBKeyRange.bound([sourceType, "", ""], [sourceType, "\uffff\uffff", "\uffff\uffff"])
          : IDBKeyRange.bound([sourceType, payload.lastSourcePublicKeyHex ?? "", payload.last], [sourceType, "\uffff\uffff", "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySource"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "sourceKey" && sourcePublicKeyHex !== undefined) {
        const range = payload === undefined
          ? IDBKeyRange.bound([sourcePublicKeyHex, ""], [sourcePublicKeyHex, "\uffff\uffff"])
          : IDBKeyRange.bound([sourcePublicKeyHex, payload.last], [sourcePublicKeyHex, "\uffff\uffff"], true, true);
        await eachCursor(filesIndex("bySourcePublicKey"), range, async (cursor) => consider(cursor.primaryKey as string));
      } else if (driver.mode === "size") {
        const lower: IDBValidKey[] = payload === undefined
          ? [minKey ?? "", ""]
          : [payload.lastKey ?? "", payload.last];
        const range = IDBKeyRange.bound(
          lower,
          [maxKey ?? "\uffff\uffff", "\uffff\uffff"],
          payload !== undefined,
          maxKey === undefined,
        );
        await eachCursor(filesIndex("bySizeKey"), range, async (cursor) => {
          const key = cursor.key as [string, string];
          lastScannedKey = key[0];
          return consider(cursor.primaryKey as string);
        });
      } else {
        const range = payload === undefined
          ? null
          : IDBKeyRange.lowerBound([payload.lastKey ?? "", payload.last], true);
        await eachCursor(filesIndex("bySearchName"), range, async (cursor) => {
          const key = cursor.key as [string, string];
          lastScannedKey = key[0];
          return consider(cursor.primaryKey as string);
        });
      }

      const pageRows = collected.slice(0, limit);
      // 返回行按哈希点读卖方价并附加到摘要（协调器将把这两个可选字段加入契约）；
      // 显式零价也是已定价。未定价行不带字段，页面据此回落统一价/全局价。
      const entries: MsFileFileEntry[] = [];
      for (const row of pageRows) {
        const entry = fileEntry(row) as MsFileFileEntry & { sellerSeedPriceSatoshis?: string; sellerFullBlockPriceSatoshis?: string };
        const price = pricedSeedHashes !== undefined
          ? undefined
          : await idbRequest<SellerPriceRow | undefined>(stores.sellerPrices.get(row.seedHashHex));
        if (price) {
          entry.sellerSeedPriceSatoshis = price.seedPriceSatoshis;
          entry.sellerFullBlockPriceSatoshis = price.fullBlockPriceSatoshis;
        }
        entries.push(entry);
      }
      // nextCursor 指向已扫描到的最后一项（含被 lookahead 命中但未返回的那项之前）。
      // lookahead 命中后立即停止，该行未计入本页；以其 hash 为游标上界会跳过它，
      // 故游标回退到本页最后一行（无行时回退到上次游标位置）。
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
    assertNotAborted(signal);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      // 复合索引 [mediaType, seedHash] 的 nextunique 按全键去重无效；只读索引键去重收集，
      // 不加载文件行数据（cursor.value 不访问）。
      const seen = new Set<string>();
      const types: string[] = [];
      await eachCursor(stores.files.index("byMediaType"), null, async (cursor) => {
        const mediaType = (cursor.key as [string, string])[0];
        if (!seen.has(mediaType)) {
          seen.add(mediaType);
          types.push(mediaType);
        }
      });
      return types;
    });
  }

  async function listSources(signal?: AbortSignal): Promise<MsFileSourceOption[]> {
    assertNotAborted(signal);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const sources: MsFileSourceOption[] = [];
      let lastType = "";
      let lastKey = "";
      const request = stores.files.index("bySource").openKeyCursor();
      await new Promise<void>((resolve, reject) => {
        request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          const [sourceType, sourcePublicKeyHex] = cursor.key as [string, string, string];
          if (sourceType !== lastType || sourcePublicKeyHex !== lastKey) {
            lastType = sourceType;
            lastKey = sourcePublicKeyHex;
            sources.push({ sourceType: sourceType as MsFileSourceType, sourcePublicKeyHex });
          }
          cursor.continue();
        };
      });
      return sources;
    });
  }

  async function getFile(seedHashHex: string): Promise<MsFileFileEntry | undefined> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      return row ? fileEntry(row) : undefined;
    });
  }

  async function renameFile(seedHashHex: string, fileName: string): Promise<MsFileFileEntry> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const name = assertMsFileFileName(fileName);
    return writable([MSFILE_FILES_STORE], async (stores) => {
      const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      const searchName = makeMsFileSearchName(name);
      row.fileName = name;
      row.searchName = searchName;
      row.searchTokenKeys = makeMsFileSearchTokens(searchName).map((token) => [token, hash] as [string, string]);
      row.updatedAt = isoNow();
      await idbRequest(stores.files.put(row));
      return fileEntry(row);
    });
  }

  async function removeFile(seedHashHex: string): Promise<MsFileMutationResult> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    // 删除文件行与登记回收任务同事务：中途中断后任务仍在，启动时恢复清理。
    await writable([MSFILE_FILES_STORE, MSFILE_GC_TASKS_STORE], async (stores) => {
      const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      await idbRequest(stores.files.delete(hash));
      await idbRequest(stores.gcTasks.put({ seedHashHex: hash, createdAt: isoNow() }));
    });
    try {
      await runGcTask(hash);
    } catch (cause) {
      // 回收失败不回滚已提交的删除；任务行保留，等待下次恢复执行。
      console.error("MSFile gc task deferred", cause);
    }
    return { unreferencedSeedHashes: [hash] };
  }

  async function updateFileDescription(seedHashHex: string, description: string): Promise<MsFileFileEntry> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const text = assertMsFileDescription(description);
    return writable([MSFILE_FILES_STORE], async (stores) => {
      const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      if (!row) throw volumeFail("not-found", "文件不存在");
      row.description = text;
      row.updatedAt = isoNow();
      await idbRequest(stores.files.put(row));
      return fileEntry(row);
    });
  }

  // ---------- 按哈希读 ----------

  async function statSeed(seedHashHex: string): Promise<MsFileSeedStat | null> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const row = await idbRequest<FileRow | undefined>(stores.files.get(hash));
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
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const range = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
      const rows = await idbRequest<FileRow[]>(stores.files.getAll(range, limit + 1));
      const pageRows = rows.slice(0, limit);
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

  // 只读取主键即可枚举已提交 Hash：不打开文件行、不触碰 Seed/Block 字节。
  async function listCommittedSeedHashes(input: MsFileSeedHashPageInput = {}): Promise<MsFileSeedHashPage> {
    assertNotAborted(input.signal);
    const limit = clampLimit(input.limit);
    return readable([MSFILE_FILES_STORE], async (stores) => {
      const after = input.cursor === undefined ? undefined : decodeVolumeCursor<{ lastHash: string }>(input.cursor).lastHash;
      const range = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
      const hashes: string[] = [];
      let hasMore = false;
      const request = stores.files.openKeyCursor(range);
      await new Promise<void>((resolve, reject) => {
        request.onerror = () => reject(request.error ?? new Error("IndexedDB cursor failed"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          if (hashes.length >= limit) { hasMore = true; resolve(); return; }
          hashes.push(cursor.key as string);
          cursor.continue();
        };
      });
      const last = hashes[hashes.length - 1];
      return {
        seedHashHexes: hashes,
        ...(hasMore && last ? { nextCursor: encodeVolumeCursor({ lastHash: last }) } : {}),
      };
    });
  }

  async function getSeedRowOrThrow(stores: TxStores, seedHashHex: string): Promise<SeedRow> {
    await requireCommittedFile(stores, seedHashHex);
    const seed = await idbRequest<SeedRow | undefined>(stores.seeds.get(seedHashHex));
    if (!seed) throw volumeFail("storage", "local Seed 不存在");
    return seed;
  }

  async function getSeedBytes(seedHashHex: string): Promise<Uint8Array> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const seed = await readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE], async (stores) => getSeedRowOrThrow(stores, hash));
    return seed.seedBytes.slice();
  }

  async function getBlock(seedHashHex: string, blockHashHex: string): Promise<Uint8Array> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    const blockHash = assertHashHex(blockHashHex, "Block Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE, MSFILE_SEED_BLOCKS_STORE], async (stores) => {
      // 未提交（无正式文件行）的候选块不可对外读取；且块必须经 seedBlocks
      // 归属该 Seed，存在性本身不证明归属。
      await getSeedRowOrThrow(stores, hash);
      const relation = await idbRequest(
        stores.seedBlocks.index("byBlock").getKey([blockHash, hash]) as IDBRequest<IDBValidKey | undefined>);
      if (relation === undefined) throw volumeFail("storage", "local Block 不存在");
      const row = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
      if (!row) throw volumeFail("storage", "local Block 不存在");
      return row.bytes.slice();
    });
  }

  async function getBlocks(seedHashHex: string, blockHashHexes: readonly string[]): Promise<Map<string, Uint8Array>> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE, MSFILE_SEED_BLOCKS_STORE], async (stores) => {
      await getSeedRowOrThrow(stores, hash);
      const blocks = new Map<string, Uint8Array>();
      for (const blockHashHex of blockHashHexes) {
        const blockHash = assertHashHex(blockHashHex, "Block Hash");
        if (blocks.has(blockHash)) continue;
        // 未经 seedBlocks 归属该 Seed 的块不可读（候选块同样不可见）；
        // 按请求哈希逐个查 byBlock 索引，不装载整文件关系。
        const relation = await idbRequest(
          stores.seedBlocks.index("byBlock").getKey([blockHash, hash]) as IDBRequest<IDBValidKey | undefined>);
        if (relation === undefined) throw volumeFail("storage", "local Block 不存在");
        const row = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
        if (!row) throw volumeFail("storage", "local Block 不存在");
        blocks.set(blockHash, row.bytes.slice());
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
    assertNotAborted(signal);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw volumeFail("storage", "读取范围无效");
    }
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE, MSFILE_SEED_BLOCKS_STORE], async (stores) => {
      const file = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      if (!file) return undefined;
      const seed = await idbRequest<SeedRow | undefined>(stores.seeds.get(hash));
      if (!seed) throw volumeFail("storage", "local Seed 不存在");
      const fileSizeBytes = Number(file.fileSizeBytes);
      if (!Number.isSafeInteger(fileSizeBytes)) throw volumeFail("storage", "文件大小超出范围");
      const end = Math.min(offset + length, fileSizeBytes);
      if (offset >= end) return { fileSizeBytes, mediaType: file.mediaType };
      const first = Math.floor(offset / BLOCK_SIZE);
      const last = Math.floor((end - 1) / BLOCK_SIZE);
      // 顺序关系定位块；关系缺失时回退由 Seed 字节切分（迁移完成前兼容）。
      const relationRows = await idbRequest<SeedBlockRow[]>(
        stores.seedBlocks.getAll(IDBKeyRange.bound([hash, first], [hash, last])),
      );
      const hashes = relationRows.length === last - first + 1 && relationRows.every((row, i) => row.blockIndex === first + i)
        ? relationRows.map((row) => row.blockHashHex)
        : seedBlockHashes(seed.seedBytes).slice(first, last + 1);
      const bytes = new Uint8Array(end - offset);
      let written = 0;
      for (let index = first; index <= last; index += 1) {
        const blockHash = hashes[index - first];
        if (!blockHash) throw volumeFail("storage", "local Block 不存在");
        const row = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
        if (!row) throw volumeFail("storage", "local Block 不存在");
        const base = index * BLOCK_SIZE;
        const part = row.bytes.subarray(Math.max(0, offset - base), Math.min(row.bytes.byteLength, end - base));
        bytes.set(part, written);
        written += part.length;
      }
      assertNotAborted(signal);
      return { fileSizeBytes, mediaType: file.mediaType, bytes: bytes.subarray(0, written) };
    });
  }

  async function verifySeed(seedHashHex: string): Promise<MsFileSeedVerifyResult> {
    const hash = assertHashHex(seedHashHex, "Seed Hash");
    return readable([MSFILE_FILES_STORE, MSFILE_SEEDS_STORE, MSFILE_BLOCKS_STORE], async (stores) => {
      const file = await idbRequest<FileRow | undefined>(stores.files.get(hash));
      const seed = await idbRequest<SeedRow | undefined>(stores.seeds.get(hash));
      if (!seed) {
        return { metaAvailable: false, seedPresent: false, seedValid: false, metaConsistent: false, blockCount: "0", missingBlocks: 0, complete: false };
      }
      const seedValid = seed.seedBytes.byteLength % 32 === 0 && seed.seedBytes.byteLength / 32 === seed.blockCount;
      const metaConsistent = Boolean(file)
        && seed.seedSizeBytes === String(seed.seedBytes.byteLength)
        && file!.blockCount === seed.blockCount
        && file!.fileSizeBytes === seed.fileSizeBytes;
      let missingBlocks = 0;
      if (seedValid) {
        const distinct = new Set(seedBlockHashes(seed.seedBytes));
        for (const blockHash of distinct) {
          const row = await idbRequest<BlockRow | undefined>(stores.blocks.get(blockHash));
          if (!row) missingBlocks += 1;
        }
      }
      return {
        metaAvailable: Boolean(file),
        seedPresent: true,
        seedValid,
        metaConsistent,
        blockCount: String(seed.blockCount),
        missingBlocks,
        complete: metaConsistent && missingBlocks === 0,
      };
    });
  }

  function close(): void {
    closed = true;
    for (const importId of [...importLockHolds.keys()]) releaseImportLock(importId);
    // 绑定的插件库连接归装配所有，本句柄关闭不关闭连接。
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
    renameFile,
    removeFile,
    updateFileDescription,
    statSeed,
    listSeeds,
    listCommittedSeedHashes,
    getSeedBytes,
    getBlock,
    getBlocks,
    readRange,
    verifySeed,
    close,
  };
  return volume;
}
