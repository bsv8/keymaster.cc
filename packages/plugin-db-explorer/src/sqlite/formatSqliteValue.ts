// SQLite 单元格值的纯格式化：不依赖 DOM/React，供表格组件与单元测试共用。
// 类型按桥接后的 JS 值判定（string=TEXT、number/bigint=INTEGER|REAL、
// Uint8Array 等字节视图=BLOB、null=NULL），与数据库实际存储值一致。

export type SqliteCellKind = "null" | "text" | "integer" | "real" | "blob";

export interface SqliteCellFormat {
  kind: SqliteCellKind;
  /** 表格内单行预览；BLOB 只生成有限预览，绝不生成完整 Hex。 */
  display: string;
  /** BLOB 的实际字节数；非 BLOB 为 undefined。 */
  byteLength?: number;
}

/** 把 ArrayBuffer / 任意字节视图规范为 Uint8Array；非二进制值返回 null。 */
export function toSqliteBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/** 只转换 [start, end) 区间的字节为小写 Hex，不触碰区间外的字节。 */
export function bytesToHex(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let hex = "";
  for (let i = Math.max(0, start); i < Math.min(bytes.length, end); i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * 表格内 BLOB 预览：
 * 0 字节显示 `BLOB (0 B)`；1–8 字节完整 Hex；9–64 字节首尾各 4 字节缩略；
 * 更大时只显示 `BLOB (实际字节数)`，不把整段二进制转成 Hex。
 */
export function blobPreview(bytes: Uint8Array): string {
  if (bytes.length === 0) return "BLOB (0 B)";
  if (bytes.length <= 8) return bytesToHex(bytes);
  if (bytes.length <= 64) return `${bytesToHex(bytes, 0, 4)}…${bytesToHex(bytes, bytes.length - 4)}`;
  return `BLOB (${bytes.length} B)`;
}

/** 详情浮层中的 BLOB 文本：短值完整显示，长值仅显示有限头部预览。 */
export function blobDetailText(bytes: Uint8Array): string {
  if (bytes.length === 0) return "BLOB (0 B)";
  if (bytes.length <= 512) return bytesToHex(bytes);
  return `${bytesToHex(bytes, 0, 256)}…`;
}

export function sqliteCellKind(value: unknown): SqliteCellKind {
  if (value === null || value === undefined) return "null";
  if (toSqliteBytes(value) !== null) return "blob";
  if (typeof value === "string") return "text";
  if (typeof value === "bigint") return "integer";
  if (typeof value === "boolean") return "integer";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "real";
  return "text";
}

export function formatSqliteCell(value: unknown): SqliteCellFormat {
  const bytes = toSqliteBytes(value);
  if (bytes) return { kind: "blob", display: blobPreview(bytes), byteLength: bytes.length };
  if (value === null || value === undefined) return { kind: "null", display: "NULL" };
  if (typeof value === "string") return { kind: "text", display: value === "" ? "\"\"" : value };
  if (typeof value === "bigint") return { kind: "integer", display: String(value) };
  if (typeof value === "boolean") return { kind: "integer", display: value ? "1" : "0" };
  if (typeof value === "number") {
    return { kind: Number.isInteger(value) ? "integer" : "real", display: String(value) };
  }
  return { kind: "text", display: String(value) };
}

/**
 * 复制完整值时才调用：BLOB 在此处生成完整 Hex（用户主动触发）；
 * 文本与数字复制原始值；NULL 复制字面量 `NULL`。
 */
export function sqliteCellCopyText(value: unknown): string {
  const bytes = toSqliteBytes(value);
  if (bytes) return bytesToHex(bytes);
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}
