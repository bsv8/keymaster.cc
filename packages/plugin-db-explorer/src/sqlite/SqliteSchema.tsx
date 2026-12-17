import { sqlitePkBadge, type SqliteColumnInfo } from "../reader.js";
import { formatSqliteCell } from "./formatSqliteValue.js";

/** 表结构页签：逐列展示 cid、名称、类型、主键顺序、非空与默认值（原始元数据）。 */
export function SqliteSchema({ columns, zh }: { columns: SqliteColumnInfo[]; zh: boolean }) {
  const pkCount = columns.filter(c => c.pk > 0).length;
  return <div className="dbx-table-scroll dbx-table-scroll--short">
    <table className="dbx-data-table">
      <thead>
        <tr>
          <th scope="col">{zh ? "序号" : "#"}</th>
          <th scope="col">{zh ? "字段名" : "Column"}</th>
          <th scope="col">{zh ? "类型" : "Type"}</th>
          <th scope="col">{zh ? "主键" : "Primary key"}</th>
          <th scope="col">{zh ? "非空" : "Not null"}</th>
          <th scope="col">{zh ? "默认值" : "Default"}</th>
        </tr>
      </thead>
      <tbody>
        {columns.map(column => (
          <tr key={column.name}>
            <td className="dbx-rowno">{column.cid}</td>
            <td>{column.name}</td>
            <td>{column.type || "—"}</td>
            <td>{sqlitePkBadge(column, pkCount) || "—"}</td>
            <td>{column.notnull ? "YES" : "—"}</td>
            <td>{column.dflt_value === null || column.dflt_value === undefined
              ? "—"
              : formatSqliteCell(column.dflt_value).display}</td>
          </tr>
        ))}
        {!columns.length && (
          <tr><td className="dbx-empty-row" colSpan={6}>{zh ? "无字段定义" : "No columns"}</td></tr>
        )}
      </tbody>
    </table>
  </div>;
}
