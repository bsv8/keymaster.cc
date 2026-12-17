// BitFS 已验暂存内容：按 Seed Hash 分行存于 staging_seeds/staging_blocks。
// 持有删除栅栏的句柄（仲裁恢复路径）在会话进入删除记录后改写
// recovery_content 隔离行，迟到写入在会话行消失时拒绝。
import type { MsFileContent } from "../msfileContent.js";
import { idbRequest } from "@keymaster/runtime/storage";
import { BITFS_RECOVERY_CONTENT_STORE, BITFS_SESSIONS_STORE, BITFS_STAGING_BLOCKS_STORE, BITFS_STAGING_SEEDS_STORE } from "./database.js";
import { resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import { readBitfsDeletedHistory, withBitfsContentLock } from "./purchaseRetention.js";

export interface BitfsWindowContentCommit {
  seedHashHex: string;
  fileName: string;
  mediaType: string;
  /** 购买方公钥（由调用方从原请求/任务恢复）。 */
  sourcePublicKeyHex: string;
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

export function createBitfsStagingContent(connectionProvider: ConnectionProvider, fence?: BitfsStagingFence): BitfsStagingContent {
  const isFenced = async (): Promise<boolean> => {
    if (!fence) return false;
    return (await readBitfsDeletedHistory(connectionProvider, fence.seed)).has(fence.sessionId);
  };
  const lockKey = fence ? `bitfs-content:${fence.owner}:${fence.seed}` : undefined;
  const withFence = async <T>(run: () => Promise<T>): Promise<T> =>
    lockKey === undefined ? run() : withBitfsContentLock(lockKey, run);
  const recoveryKey = (seedHashHex: string, blockHashHex: string | undefined): string =>
    blockHashHex === undefined ? `${seedHashHex}/seed` : `${seedHashHex}/blocks/${blockHashHex}`;

  return {
    async getSeed(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      return withFence(async () => {
        if (fence && await isFenced()) {
          const connection = await resolveConnection(connectionProvider);
          const row = await connection.run([BITFS_RECOVERY_CONTENT_STORE], "readonly", (tx) =>
            idbRequest(tx.objectStore(BITFS_RECOVERY_CONTENT_STORE).get([fence.sessionId, recoveryKey(seed, undefined)]) as IDBRequest<{ sessionId: string; contentKey: string; bytes: Uint8Array } | undefined>));
          return row?.bytes.slice();
        }
        const connection = await resolveConnection(connectionProvider);
        const row = await connection.run([BITFS_STAGING_SEEDS_STORE], "readonly", (tx) =>
          idbRequest(tx.objectStore(BITFS_STAGING_SEEDS_STORE).get(seed) as IDBRequest<{ seedHashHex: string; bytes: Uint8Array } | undefined>));
        return row?.bytes.slice();
      });
    },
    async getBlock(seedHashHex, blockHashHex) {
      const seed = assertSeed(seedHashHex);
      const hash = assertBlock(blockHashHex);
      return withFence(async () => {
        if (fence && await isFenced()) {
          const connection = await resolveConnection(connectionProvider);
          const row = await connection.run([BITFS_RECOVERY_CONTENT_STORE], "readonly", (tx) =>
            idbRequest(tx.objectStore(BITFS_RECOVERY_CONTENT_STORE).get([fence.sessionId, recoveryKey(seed, hash)]) as IDBRequest<{ sessionId: string; contentKey: string; bytes: Uint8Array } | undefined>));
          return row?.bytes.slice();
        }
        const connection = await resolveConnection(connectionProvider);
        const row = await connection.run([BITFS_STAGING_BLOCKS_STORE], "readonly", (tx) =>
          idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).get([seed, hash]) as IDBRequest<{ seedHashHex: string; blockHashHex: string; bytes: Uint8Array } | undefined>));
        return row?.bytes.slice();
      });
    },
    async hasStaged(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const connection = await resolveConnection(connectionProvider);
      return connection.run([BITFS_STAGING_SEEDS_STORE, BITFS_STAGING_BLOCKS_STORE], "readonly", async (tx) => {
        const seedRow = await idbRequest(tx.objectStore(BITFS_STAGING_SEEDS_STORE).get(seed) as IDBRequest<{ seedHashHex: string; bytes: Uint8Array } | undefined>);
        if (seedRow) return true;
        const keys = await idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).getAllKeys(IDBKeyRange.bound([seed, ""], [seed, "\uffff"]), 1) as IDBRequest<IDBValidKey[]>);
        return keys.length > 0;
      });
    },
    async listStagedBlockSizes(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const connection = await resolveConnection(connectionProvider);
      const rows = await connection.run([BITFS_STAGING_BLOCKS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).getAll(IDBKeyRange.bound([seed, ""], [seed, "\uffff"])) as IDBRequest<Array<{ seedHashHex: string; blockHashHex: string; bytes: Uint8Array }>>));
      return rows.map((row) => ({ blockHashHex: row.blockHashHex, sizeBytes: row.bytes.byteLength }));
    },
    async stage(input) {
      const seed = assertSeed(input.seedHashHex);
      const hash = input.blockHashHex === undefined ? undefined : assertBlock(input.blockHashHex);
      return withFence(async () => {
        const connection = await resolveConnection(connectionProvider);
        if (fence && await isFenced()) {
          const sessionExists = await connection.run([BITFS_SESSIONS_STORE], "readonly", (tx) =>
            idbRequest(tx.objectStore(BITFS_SESSIONS_STORE).get(fence.sessionId) as IDBRequest<unknown>));
          if (sessionExists === undefined) throw new Error("采购已删除，停止迟到内容写入");
          await connection.run([BITFS_RECOVERY_CONTENT_STORE], "readwrite", (tx) =>
            idbRequest(tx.objectStore(BITFS_RECOVERY_CONTENT_STORE).put({ sessionId: fence.sessionId, contentKey: recoveryKey(seed, hash), bytes: input.wire.slice() }) as IDBRequest<IDBValidKey>));
          return;
        }
        if (hash === undefined) {
          await connection.run([BITFS_STAGING_SEEDS_STORE], "readwrite", (tx) =>
            idbRequest(tx.objectStore(BITFS_STAGING_SEEDS_STORE).put({ seedHashHex: seed, bytes: input.wire.slice() }) as IDBRequest<IDBValidKey>));
        } else {
          await connection.run([BITFS_STAGING_BLOCKS_STORE], "readwrite", (tx) =>
            idbRequest(tx.objectStore(BITFS_STAGING_BLOCKS_STORE).put({ seedHashHex: seed, blockHashHex: hash, bytes: input.wire.slice() }) as IDBRequest<IDBValidKey>));
        }
      });
    },
    async deleteStaged(seedHashHex) {
      const seed = assertSeed(seedHashHex);
      const connection = await resolveConnection(connectionProvider);
      await connection.run([BITFS_STAGING_SEEDS_STORE, BITFS_STAGING_BLOCKS_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(BITFS_STAGING_SEEDS_STORE).delete(seed) as IDBRequest<undefined>);
        const store = tx.objectStore(BITFS_STAGING_BLOCKS_STORE);
        const keys = await idbRequest(store.getAllKeys(IDBKeyRange.bound([seed, ""], [seed, "\uffff"])) as IDBRequest<IDBValidKey[]>);
        for (const key of keys) await idbRequest(store.delete(key) as IDBRequest<undefined>);
      });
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

  await commit.commit({
    seedHashHex, fileName, mediaType, seedBytes, signal, sourcePublicKeyHex,
    async readBlock(_index, hash, blockSignal) {
      void blockSignal;
      const block = await content.getBlock(seedHashHex, hash);
      if (!block) throw new Error(`BitFS 入库缺少已验收 Block：${hash}`);
      return block;
    },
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
