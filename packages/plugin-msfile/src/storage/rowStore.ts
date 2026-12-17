// 行级访问的错误与比较基元：条件写冲突统一以 storage_conflict 分类，
// 供各仓储 CAS 重试循环识别；业务读写经共享 SQLite 已注册语句执行。
export function dbConflict(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "storage_conflict";
  return error;
}

export function isDbConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const name = (error as { name?: unknown }).name;
  return code === "storage_conflict" || name === "ConstraintError";
}

/** 需要按集合做 JSON 深比较的差异计算（按业务键逐行）。 */
export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
