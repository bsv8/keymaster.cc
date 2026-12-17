// MSFile 插件数据库定义（细则 §一.1、§三 MSFile 与 BitFS）。
// 唯一系统仓：文件/种子/块/顺序关系/导入 + 应用策略 + 卖方价格 + 采集状态同库。
// 新库从版本零建全结构；后续升级逐版执行，禁止删库修复。
// v2：块按内容哈希全局去重（blocks 以 blockHashHex 为主键），
// seedBlocks [seedHashHex, blockIndex] 记录文件内顺序并以 byBlock 反查引用。
// v3：importBlocks [importId, blockHashHex] 结构化在途候选引用（双向索引）。
// v4：gc_tasks 持久化回收任务（删除/中止登记，冷启动恢复执行完毕才删除登记）。
// v5：gc_blocks 按 Seed 与块哈希记录候选回收明细。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const MSFILE_FILES_STORE = "files";
export const MSFILE_SEEDS_STORE = "seeds";
export const MSFILE_BLOCKS_STORE = "blocks";
export const MSFILE_SEED_BLOCKS_STORE = "seedBlocks";
export const MSFILE_IMPORTS_STORE = "imports";
export const MSFILE_IMPORT_BLOCKS_STORE = "importBlocks";
export const MSFILE_GC_BLOCKS_STORE = "gc_blocks";
export const MSFILE_GC_TASKS_STORE = "gc_tasks";
export const MSFILE_APP_POLICIES_STORE = "app_policies";
export const MSFILE_SELLER_PRICES_STORE = "seller_prices";
export const MSFILE_SELLER_SYSTEM_STORE = "seller_system";
export const MSFILE_COLLECTOR_ENDPOINTS_STORE = "collector_endpoints";
export const COLLECTOR_CONFIRMED_STORE = "collector_confirmed";
export const COLLECTOR_PENDING_STORE = "collector_pending";
export const COLLECTOR_DESCRIPTIONS_STORE = "collector_descriptions";
export const COLLECTOR_INFLIGHT_STORE = "collector_inflight";
export const COLLECTOR_INFLIGHT_ITEMS_STORE = "collector_inflight_items";
export const COLLECTOR_META_STORE = "collector_meta";

function createAllStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(MSFILE_FILES_STORE)) {
    const store = db.createObjectStore(MSFILE_FILES_STORE, { keyPath: "seedHashHex" });
    store.createIndex("bySearchName", ["searchName", "seedHashHex"]);
    store.createIndex("bySearchTokens", "searchTokenKeys", { multiEntry: true });
    store.createIndex("byMediaType", ["mediaType", "seedHashHex"]);
    store.createIndex("bySizeKey", ["sizeKey", "seedHashHex"]);
    store.createIndex("bySource", ["sourceType", "sourcePublicKeyHex", "seedHashHex"]);
    store.createIndex("bySourcePublicKey", ["sourcePublicKeyHex", "seedHashHex"]);
  }
  if (!db.objectStoreNames.contains(MSFILE_SEEDS_STORE)) {
    db.createObjectStore(MSFILE_SEEDS_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(MSFILE_BLOCKS_STORE)) {
    db.createObjectStore(MSFILE_BLOCKS_STORE, { keyPath: "blockHashHex" });
  }
  if (!db.objectStoreNames.contains(MSFILE_SEED_BLOCKS_STORE)) {
    const store = db.createObjectStore(MSFILE_SEED_BLOCKS_STORE, { keyPath: ["seedHashHex", "blockIndex"] });
    store.createIndex("byBlock", ["blockHashHex", "seedHashHex"]);
  }
  if (!db.objectStoreNames.contains(MSFILE_IMPORTS_STORE)) {
    const store = db.createObjectStore(MSFILE_IMPORTS_STORE, { keyPath: "importId" });
    store.createIndex("byCandidate", "candidateSeedHashHex");
  }
  if (!db.objectStoreNames.contains(MSFILE_IMPORT_BLOCKS_STORE)) {
    const store = db.createObjectStore(MSFILE_IMPORT_BLOCKS_STORE, { keyPath: ["importId", "blockHashHex"] });
    store.createIndex("byBlock", ["blockHashHex", "importId"]);
  }
  if (!db.objectStoreNames.contains(MSFILE_GC_TASKS_STORE)) {
    db.createObjectStore(MSFILE_GC_TASKS_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(MSFILE_APP_POLICIES_STORE)) {
    db.createObjectStore(MSFILE_APP_POLICIES_STORE, { keyPath: "origin" });
  }
  if (!db.objectStoreNames.contains(MSFILE_SELLER_PRICES_STORE)) {
    db.createObjectStore(MSFILE_SELLER_PRICES_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(MSFILE_SELLER_SYSTEM_STORE)) {
    db.createObjectStore(MSFILE_SELLER_SYSTEM_STORE, { keyPath: "key" });
  }
  if (!db.objectStoreNames.contains(MSFILE_COLLECTOR_ENDPOINTS_STORE)) {
    db.createObjectStore(MSFILE_COLLECTOR_ENDPOINTS_STORE, { keyPath: "url" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_CONFIRMED_STORE)) {
    db.createObjectStore(COLLECTOR_CONFIRMED_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_PENDING_STORE)) {
    db.createObjectStore(COLLECTOR_PENDING_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_DESCRIPTIONS_STORE)) {
    db.createObjectStore(COLLECTOR_DESCRIPTIONS_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_INFLIGHT_STORE)) {
    db.createObjectStore(COLLECTOR_INFLIGHT_STORE, { keyPath: "key" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_INFLIGHT_ITEMS_STORE)) {
    db.createObjectStore(COLLECTOR_INFLIGHT_ITEMS_STORE, { keyPath: "seedHashHex" });
  }
  if (!db.objectStoreNames.contains(COLLECTOR_META_STORE)) {
    db.createObjectStore(COLLECTOR_META_STORE, { keyPath: "key" });
  }
}

function hexOf(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * v1 → v2：旧 blocks 以 [seedHashHex, blockHashHex] 复合键重复存储；
 * 新建 seedBlocks 顺序关系（按 seeds 字节切分回填）与以 blockHashHex 为
 * 主键的去重块表，旧块表在复制完成后删除重建。
 */
function migrateBlocksV1ToV2(db: IDBDatabase, transaction: IDBTransaction): void {
  const seedBlocks = db.createObjectStore(MSFILE_SEED_BLOCKS_STORE, { keyPath: ["seedHashHex", "blockIndex"] });
  seedBlocks.createIndex("byBlock", ["blockHashHex", "seedHashHex"]);
  const fresh = db.createObjectStore("blocks_v2", { keyPath: "blockHashHex" });
  const seen = new Set<string>();
  const oldBlocks = transaction.objectStore(MSFILE_BLOCKS_STORE);
  const copyCursor = oldBlocks.openCursor();
  copyCursor.onsuccess = () => {
    const cursor = copyCursor.result;
    if (!cursor) {
      copyBlocksBack();
      return;
    }
    const row = cursor.value as { blockHashHex: string; bytes: Uint8Array };
    if (!seen.has(row.blockHashHex)) {
      seen.add(row.blockHashHex);
      fresh.put({ blockHashHex: row.blockHashHex, bytes: row.bytes });
    }
    cursor.continue();
  };
  function copyBlocksBack(): void {
    const seeds = transaction.objectStore(MSFILE_SEEDS_STORE);
    const seedCursor = seeds.openCursor();
    seedCursor.onsuccess = () => {
      const cursor = seedCursor.result;
      if (!cursor) {
        finishMigration();
        return;
      }
      const seed = cursor.value as { seedHashHex: string; seedBytes: Uint8Array };
      const bytes = seed.seedBytes;
      for (let index = 0; index * 32 < bytes.byteLength; index += 1) {
        seedBlocks.put({
          seedHashHex: seed.seedHashHex,
          blockIndex: index,
          blockHashHex: hexOf(bytes.subarray(index * 32, index * 32 + 32)),
        });
      }
      cursor.continue();
    };
  }
  function finishMigration(): void {
    db.deleteObjectStore(MSFILE_BLOCKS_STORE);
    const rebuilt = db.createObjectStore(MSFILE_BLOCKS_STORE, { keyPath: "blockHashHex" });
    const source = transaction.objectStore("blocks_v2");
    const copy = source.openCursor();
    copy.onsuccess = () => {
      const cursor = copy.result;
      if (!cursor) {
        db.deleteObjectStore("blocks_v2");
        return;
      }
      rebuilt.put(cursor.value);
      cursor.continue();
    };
  }
}

function createImportBlocksStore(db: IDBDatabase): void {
  if (db.objectStoreNames.contains(MSFILE_IMPORT_BLOCKS_STORE)) return;
  const store = db.createObjectStore(MSFILE_IMPORT_BLOCKS_STORE, { keyPath: ["importId", "blockHashHex"] });
  store.createIndex("byBlock", ["blockHashHex", "importId"]);
}

/** v2 → v3：候选块清单从 imports.candidateBlockHashes 回填 importBlocks。 */
function migrateImportBlocksV2ToV3(db: IDBDatabase, transaction: IDBTransaction): void {
  createImportBlocksStore(db);
  const imports = transaction.objectStore(MSFILE_IMPORTS_STORE);
  const refs = transaction.objectStore(MSFILE_IMPORT_BLOCKS_STORE);
  const cursor = imports.openCursor();
  cursor.onsuccess = () => {
    const row = cursor.result;
    if (!row) return;
    const value = row.value as { importId: string; candidateBlockHashes?: string[] };
    for (const blockHashHex of value.candidateBlockHashes ?? []) {
      refs.put({ importId: value.importId, blockHashHex });
    }
    row.continue();
  };
}

// v4 中止后可能只剩块字节，无法再从 Seed 找到它。升级事务独占库，
// 只遍历键，并在两个反向索引均无引用时删除。普通回收不再扫库。
function reclaimDetachedV4Blocks(tx: IDBTransaction): void {
  const blocks = tx.objectStore(MSFILE_BLOCKS_STORE);
  const committed = tx.objectStore(MSFILE_SEED_BLOCKS_STORE).index("byBlock");
  const pending = tx.objectStore(MSFILE_IMPORT_BLOCKS_STORE).index("byBlock");
  const keys = blocks.openKeyCursor();
  keys.onsuccess = () => {
    const cursor = keys.result;
    if (!cursor) return;
    const hash = cursor.primaryKey;
    const range = IDBKeyRange.bound([hash, ""], [hash, "\uffff"]);
    const file = committed.getKey(range);
    file.onsuccess = () => {
      if (file.result !== undefined) return cursor.continue();
      const candidate = pending.getKey(range);
      candidate.onsuccess = () => {
        if (candidate.result === undefined) blocks.delete(hash);
        cursor.continue();
      };
    };
  };
}

export const msfileDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "msfile",
  version: 5,
  upgrade(db, transaction, oldVersion) {
    if (oldVersion < 5) {
      db.createObjectStore(MSFILE_GC_BLOCKS_STORE, { keyPath: ["seedHashHex", "blockHashHex"] });
      if (oldVersion === 4) reclaimDetachedV4Blocks(transaction);
    }
    if (oldVersion === 0) {
      createAllStores(db);
      return;
    }
    if (oldVersion === 1) {
      migrateBlocksV1ToV2(db, transaction);
    }
    if (oldVersion <= 2) {
      migrateImportBlocksV2ToV3(db, transaction);
    }
    if (oldVersion <= 3) {
      // v3 → v4：新增持久化回收任务表（删除/中止时登记，启动时恢复执行）。
      if (!db.objectStoreNames.contains(MSFILE_GC_TASKS_STORE)) {
        db.createObjectStore(MSFILE_GC_TASKS_STORE, { keyPath: "seedHashHex" });
      }
    }
  },
};
