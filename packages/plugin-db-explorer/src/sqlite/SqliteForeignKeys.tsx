import type { SqliteForeignKeyInfo } from "../reader.js";

interface Props {
  foreignKeys: SqliteForeignKeyInfo[];
  /** 可浏览对象名集合；目标表在其中时名称可点击跳转。 */
  objectNames: ReadonlySet<string>;
  zh: boolean;
  onNavigate: (name: string) => void;
}

/**
 * 外键页签：只展示数据库真实声明的外键（含 ON UPDATE/ON DELETE 规则），
 * 不根据同名字段推断关联。复合外键按 (id, seq) 逐字段列出。
 */
export function SqliteForeignKeys({ foreignKeys, objectNames, zh, onNavigate }: Props) {
  if (!foreignKeys.length) {
    return <p className="dbx-empty-note">{zh ? "未定义外键" : "No foreign keys defined"}</p>;
  }
  return <div className="dbx-table-scroll dbx-table-scroll--short">
    <table className="dbx-data-table">
      <thead>
        <tr>
          <th scope="col">{zh ? "当前字段" : "Column"}</th>
          <th scope="col">{zh ? "关联表" : "Referenced table"}</th>
          <th scope="col">{zh ? "关联字段" : "Referenced column"}</th>
          <th scope="col">ON UPDATE</th>
          <th scope="col">ON DELETE</th>
        </tr>
      </thead>
      <tbody>
        {foreignKeys.map((fk, i) => (
          <tr key={i}>
            <td>{fk.from}</td>
            <td>{objectNames.has(fk.table)
              ? <button type="button" className="dbx-link-btn" onClick={() => onNavigate(fk.table)}>{fk.table}</button>
              : fk.table}</td>
            <td>{fk.to ?? "—"}</td>
            <td>{fk.on_update ?? "—"}</td>
            <td>{fk.on_delete ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>;
}
