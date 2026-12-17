// OPFS 池目录代次清理：连接须先由 Leader 关闭并终止 Worker，
// 本模块只做异步文件系统层删除与存在性核查（Window/SharedWorker 均可用）。
import { sqliteLegacyPoolDirectory, sqlitePoolDirectory, sqliteV1PoolDirectory } from "./protocol.js";

async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  const storage = (globalThis as { navigator?: Navigator }).navigator?.storage;
  if (!storage?.getDirectory) throw new Error("OPFS is unavailable in this context");
  return storage.getDirectory();
}

async function removePoolDir(root: FileSystemDirectoryHandle, name: string): Promise<void> {
  let exists = true;
  try {
    await root.getDirectoryHandle(name);
  } catch {
    exists = false;
  }
  if (!exists) return;
  await root.removeEntry(name, { recursive: true });
  // 核对结果：不得以「列表变空」代替实际删除确认。
  let stillExists = true;
  try {
    await root.getDirectoryHandle(name);
  } catch {
    stillExists = false;
  }
  if (stillExists) throw new Error(`SQLite pool directory ${name} still exists after deletion`);
}

/**
 * 删除者必须先确保该代次的 DB Worker 已关闭（句柄锁释放），否则抛错不谎报成功。
 * 同时删除现行池与硬切换前的旧池命名空间：升级/启动路径从不触碰旧池，
 * 只有用户主动注销/保留重置这类代次清理才删除两池（本代次业务存储全清）。
 */
export async function deleteSqliteGenerationPool(generation: string): Promise<void> {
  const root = await opfsRoot();
  await removePoolDir(root, sqlitePoolDirectory(generation));
  await removePoolDir(root, sqliteLegacyPoolDirectory(generation));
  await removePoolDir(root, sqliteV1PoolDirectory(generation));
}

/** 仅报告现行命名空间池是否存在（旧池存在与否不代表业务库已就绪）。 */
export async function sqliteGenerationPoolExists(generation: string): Promise<boolean> {
  const root = await opfsRoot();
  try {
    await root.getDirectoryHandle(sqlitePoolDirectory(generation));
    return true;
  } catch {
    return false;
  }
}
