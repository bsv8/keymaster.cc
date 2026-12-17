import type { SqliteIndexInfo } from "../reader.js";

/**
 * 索引页签：每个索引一行，保留原名，字段按索引内顺序（seqno）排列；
 * 类型按元数据区分 PRIMARY / UNIQUE / INDEX，部分索引另行标注。
 */
export function SqliteIndexes({ indexes, zh }: { indexes: SqliteIndexInfo[]; zh: boolean }) {
  if (!indexes.length) {
    return <p className="dbx-empty-note">{zh ? "未定义索引" : "No indexes defined"}</p>;
  }
  return <div className="dbx-table-scroll dbx-table-scroll--short">
    <table className="dbx-data-table">
      <thead>
        <tr>
          <th scope="col">{zh ? "索引名称" : "Index name"}</th>
          <th scope="col">{zh ? "索引字段" : "Columns"}</th>
          <th scope="col">{zh ? "类型" : "Type"}</th>
        </tr>
      </thead>
      <tbody>
        {indexes.map(index => (
          <tr key={index.name}>
            <td>{index.name}</td>
            <td>{index.columns.map(c => c.name ?? "—").join(", ")}</td>
            <td>{index.kind}{index.partial ? (zh ? " · 部分" : " · PARTIAL") : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>;
}
