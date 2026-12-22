// OPFS 池目录清理：连接须先由 Leader 关闭并终止 Worker，
// 本模块只做异步文件系统层删除与存在性核查（Window/SharedWorker 均可用）。
// 只删除本公钥的 v4 池目录；旧命名空间目录保留不删（本次硬切边界）。
import { sqlitePoolDirectory } from "./protocol.js";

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
 * 删除者必须先确保该公钥的 DB Worker 已关闭（句柄锁释放），否则抛错不谎报成功。
 * 只删本公钥现行 v4 池；退出当前钱包不调用本函数（数据保留），只有重置清理调用。
 */
export async function deleteSqlitePoolForPublicKey(publicKeyHex: string): Promise<void> {
  const root = await opfsRoot();
  await removePoolDir(root, sqlitePoolDirectory(publicKeyHex));
}

/** 仅报告现行命名空间池是否存在（不存在不代表业务库已就绪）。 */
export async function sqlitePoolForPublicKeyExists(publicKeyHex: string): Promise<boolean> {
  const root = await opfsRoot();
  try {
    await root.getDirectoryHandle(sqlitePoolDirectory(publicKeyHex));
    return true;
  } catch {
    return false;
  }
}
