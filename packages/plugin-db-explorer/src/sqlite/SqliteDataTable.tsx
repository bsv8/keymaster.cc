import type { SqliteColumnInfo } from "../reader.js";
import { sqliteCellKind } from "./formatSqliteValue.js";
import { SqliteCell } from "./SqliteCell.js";

interface Props {
  columns: SqliteColumnInfo[];
  badges: Map<string, string[]>;
  rows: Array<Record<string, unknown>>;
  /** 0 起的页号，用于连续行号。 */
  pageNo: number;
  zh: boolean;
  onOpenCell: (column: SqliteColumnInfo, value: unknown) => void;
}

/**
 * 原生 HTML 数据表：一字段一列（按 cid 顺序的 columns）、一记录一行。
 * 表头与行号列固定（CSS sticky），容器独立横/纵向滚动。
 * 内部诊断列 `__diag_rowid` 不在 columns 中，天然不显示，仅供分页使用。
 */
export function SqliteDataTable({ columns, badges, rows, pageNo, zh, onOpenCell }: Props) {
  return <div className="dbx-table-scroll">
    <table className="dbx-data-table">
      <thead>
        <tr>
          <th scope="col" className="dbx-rowno-head">
            <span className="dbx-col-name">#</span>
            <span className="dbx-col-type">—</span>
          </th>
          {columns.map(column => (
            <th key={column.name} scope="col">
              <span className="dbx-col-name">
                {column.name}
                {(badges.get(column.name) ?? []).map(badge => (
                  <span key={badge} className="dbx-badge">{badge}</span>
                ))}
              </span>
              <span className="dbx-col-type">{column.type || "—"}</span>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            <td className="dbx-rowno">{pageNo * 50 + index + 1}</td>
            {columns.map(column => {
              const value = row[column.name];
              return (
                <td key={column.name} className={`dbx-align-${sqliteCellKind(value)}`}>
                  <SqliteCell value={value} onOpen={() => onOpenCell(column, value)} />
                </td>
              );
            })}
          </tr>
        ))}
        {!rows.length && (
          <tr>
            <td className="dbx-empty-row" colSpan={columns.length + 1}>{zh ? "空表" : "Empty table"}</td>
          </tr>
        )}
      </tbody>
    </table>
  </div>;
}
