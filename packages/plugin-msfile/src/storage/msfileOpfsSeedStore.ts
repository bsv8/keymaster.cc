// OPFS Seed 文件仓：MasterSeed 原始二进制按内容哈希寻址存放。
//
// 路径：<msfile-seeds-v2-<公钥>>/<前两位十六进制>/<完整哈希>.seed
// 顺序与重复块位置完整保留；按序号读第 i 个 32 字节块哈希无需整读。
// 写入以流式分片追加，禁止整文件驻留内存。句柄仅在本公钥目录内操作。
import { validateStoragePublicKeyHex } from "@keymaster/contracts";
import { msFileSeedsDirectoryName } from "@keymaster/runtime/storage";

const HASH_HEX = /^[0-9a-f]{64}$/u;

function assertSeedHashHex(seedHashHex: string): string {
  if (!HASH_HEX.test(seedHashHex)) throw new Error("Invalid Seed Hash");
  return seedHashHex;
}

export class MsFileOpfsSeedStore {
  constructor(private readonly publicKeyHex: string) {}

  private async seedDirectory(seedHashHex: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
    if (!storage?.getDirectory) throw new Error("OPFS is unavailable in this context");
    const root = await storage.getDirectory();
    const seedsDir = await root.getDirectoryHandle(msFileSeedsDirectoryName(this.publicKeyHex), { create });
    return seedsDir.getDirectoryHandle(seedHashHex.slice(0, 2), { create });
  }

  private async seedFileHandle(seedHashHex: string, create: boolean): Promise<FileSystemFileHandle> {
    const dir = await this.seedDirectory(seedHashHex, create);
    return dir.getFileHandle(`${seedHashHex}.seed`, { create });
  }

  async exists(seedHashHex: string): Promise<boolean> {
    assertSeedHashHex(seedHashHex);
    try {
      await this.seedFileHandle(seedHashHex, false);
      return true;
    } catch {
      return false;
    }
  }

  /** 流式写入 Seed；失败时中止并删除半成品，绝不留下可读的截断文件。 */
  async writeSeed(seedHashHex: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
    assertSeedHashHex(seedHashHex);
    const handle = await this.seedFileHandle(seedHashHex, true);
    const writable = await handle.createWritable();
    try {
      for await (const chunk of chunks) {
        await writable.write(chunk.slice() as Uint8Array<ArrayBuffer>);
      }
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 已中止 */ }
      try {
        const dir = await this.seedDirectory(seedHashHex, false);
        await dir.removeEntry(`${seedHashHex}.seed`).catch(() => undefined);
      } catch { /* 目录清理失败不掩盖原错误 */ }
      throw error;
    }
  }

  /** 按块序号读 32 字节块哈希（单次 slice，不整读 Seed）。 */
  async readBlockHash(seedHashHex: string, blockIndex: number): Promise<Uint8Array> {
    assertSeedHashHex(seedHashHex);
    if (!Number.isSafeInteger(blockIndex) || blockIndex < 0) throw new Error("Invalid block index");
    const handle = await this.seedFileHandle(seedHashHex, false);
    const file = await handle.getFile();
    const offset = blockIndex * 32;
    if (offset + 32 > file.size) throw new Error("Seed block index out of range");
    return new Uint8Array(await file.slice(offset, offset + 32).arrayBuffer());
  }

  async seedSize(seedHashHex: string): Promise<number> {
    assertSeedHashHex(seedHashHex);
    const handle = await this.seedFileHandle(seedHashHex, false);
    const file = await handle.getFile();
    return file.size;
  }

  async readSeedBytes(seedHashHex: string): Promise<Uint8Array> {
    assertSeedHashHex(seedHashHex);
    const handle = await this.seedFileHandle(seedHashHex, false);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  private async seedsDirectory(create: boolean): Promise<FileSystemDirectoryHandle> {
    const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
    if (!storage?.getDirectory) throw new Error("OPFS is unavailable in this context");
    const root = await storage.getDirectory();
    return root.getDirectoryHandle(msFileSeedsDirectoryName(this.publicKeyHex), { create });
  }

  /**
   * 流式写入临时 Seed（最终哈希未知时）：返回临时名，作为 finalizeTempSeed 输入。
   * 临时文件位于代次根目录 incoming-<uuid>.seed，失败时由 abortTempSeed 清理。
   */
  async writeSeedTemp(chunks: AsyncIterable<Uint8Array>): Promise<string> {
    const token = `incoming-${crypto.randomUUID()}.seed`;
    const dir = await this.seedsDirectory(true);
    const handle = await dir.getFileHandle(token, { create: true });
    const writable = await handle.createWritable();
    try {
      for await (const chunk of chunks) {
        await writable.write(chunk.slice() as Uint8Array<ArrayBuffer>);
      }
      await writable.close();
      return token;
    } catch (error) {
      try { await writable.abort(); } catch { /* 已中止 */ }
      try { await dir.removeEntry(token); } catch { /* 清理失败不掩盖原错误 */ }
      throw error;
    }
  }

  /** 把临时 Seed 定名为最终哈希路径（同卷 move 优先，失败回退拷贝后删临时）。 */
  async finalizeTempSeed(token: string, seedHashHex: string): Promise<void> {
    assertSeedHashHex(seedHashHex);
    const dir = await this.seedsDirectory(false);
    const tempHandle = await dir.getFileHandle(token);
    const targetDir = await this.seedDirectory(seedHashHex, true);
    const movable = tempHandle as FileSystemFileHandle & {
      move?: (target: FileSystemDirectoryHandle, name: string) => Promise<void>;
    };
    if (typeof movable.move === "function") {
      try {
        await movable.move(targetDir, `${seedHashHex}.seed`);
        return;
      } catch { /* 回退拷贝路径 */ }
    }
    const buffer: ArrayBuffer = await tempHandle.getFile().then((f) => f.arrayBuffer());
    const bytes = new Uint8Array(buffer);
    await this.writeSeed(seedHashHex, (async function* () { yield bytes; })());
    await dir.removeEntry(token).catch(() => undefined);
  }

  async abortTempSeed(token: string): Promise<void> {
    try {
      const dir = await this.seedsDirectory(false);
      await dir.removeEntry(token);
    } catch { /* 不存在视为已清理 */ }
  }

  /** 批量读取连续块哈希（同一 File 对象切片，不整读 Seed）。 */
  async readBlockHashes(seedHashHex: string, startIndex: number, count: number): Promise<Uint8Array[]> {
    assertSeedHashHex(seedHashHex);
    const handle = await this.seedFileHandle(seedHashHex, false);
    const file = await handle.getFile();
    const out: Uint8Array[] = [];
    for (let i = 0; i < count; i += 1) {
      const offset = (startIndex + i) * 32;
      if (offset + 32 > file.size) break;
      out.push(new Uint8Array(await file.slice(offset, offset + 32).arrayBuffer()));
    }
    return out;
  }

  // ---- 导入暂存：候选块字节在提交前只写本区，提交/中止后整目录清理 ----
  private async stagingImportDirectory(importId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    if (!/^[A-Za-z0-9_-]+$/u.test(importId)) throw new Error("Invalid import id");
    const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
    if (!storage?.getDirectory) throw new Error("OPFS is unavailable in this context");
    const root = await storage.getDirectory();
    const stagingRoot = await root.getDirectoryHandle(`msfile-staging-v2-${validateStoragePublicKeyHex(this.publicKeyHex)}`, { create });
    return stagingRoot.getDirectoryHandle(importId, { create });
  }

  async writeStagingBlock(importId: string, blockHashHex: string, bytes: Uint8Array): Promise<void> {
    if (!HASH_HEX.test(blockHashHex)) throw new Error("Invalid Block Hash");
    const dir = await this.stagingImportDirectory(importId, true);
    const handle = await dir.getFileHandle(`${blockHashHex}.bin`, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(bytes.slice() as Uint8Array<ArrayBuffer>);
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch { /* 已中止 */ }
      throw error;
    }
  }

  async readStagingBlock(importId: string, blockHashHex: string): Promise<Uint8Array | undefined> {
    if (!HASH_HEX.test(blockHashHex)) return undefined;
    try {
      const dir = await this.stagingImportDirectory(importId, false);
      const handle = await dir.getFileHandle(`${blockHashHex}.bin`);
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      return undefined;
    }
  }

  async stagingBlockExists(importId: string, blockHashHex: string): Promise<boolean> {
    if (!HASH_HEX.test(blockHashHex)) return false;
    try {
      const dir = await this.stagingImportDirectory(importId, false);
      await dir.getFileHandle(`${blockHashHex}.bin`);
      return true;
    } catch {
      return false;
    }
  }

  async deleteStagingImport(importId: string): Promise<void> {
    const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
    if (!storage?.getDirectory) return;
    try {
      const root = await storage.getDirectory();
      const stagingRoot = await root.getDirectoryHandle(`msfile-staging-v2-${validateStoragePublicKeyHex(this.publicKeyHex)}`, { create: false });
      await stagingRoot.removeEntry(importId, { recursive: true });
    } catch { /* 不存在视为已清理 */ }
  }

  async deleteSeed(seedHashHex: string): Promise<void> {
    assertSeedHashHex(seedHashHex);
    try {
      const dir = await this.seedDirectory(seedHashHex, false);
      await dir.removeEntry(`${seedHashHex}.seed`);
    } catch (error) {
      if ((error as { name?: string })?.name !== "NotFoundError") throw error;
    }
  }
}
