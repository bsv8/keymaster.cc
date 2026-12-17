import { formatSqliteCell } from "./formatSqliteValue.js";

/**
 * 单个数据库单元格：按存储值类型展示单行预览（长文本省略、BLOB 有限预览）。
 * 点击（含键盘 Enter/Space）打开字段详情；不提供行内编辑。
 */
export function SqliteCell({ value, onOpen }: { value: unknown; onOpen?: () => void }) {
  const format = formatSqliteCell(value);
  const content = <span className={`dbx-cell dbx-cell--${format.kind}`}>{format.display}</span>;
  if (!onOpen) return content;
  return <button type="button" className="dbx-cell-btn" onClick={onOpen}>{content}</button>;
}
