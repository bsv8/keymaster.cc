import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Load } from "../Load.js";
import {
  SQLITE_DIAG_VIEW_MAX_OFFSET,
  SQLITE_OBJECT_GROUP_ORDER,
  sqliteColumnBadges,
  sqliteInfo,
  sqliteObjectGroupKey,
  sqlitePage,
  type SqliteColumnInfo,
  type SqliteDiagObject,
  type SqliteObjectGroupKey,
  type SqlitePage,
  type SqliteTableInfo,
} from "../reader.js";
import {
  blobDetailText,
  sqliteCellCopyText,
  sqliteCellKind,
  toSqliteBytes,
  type SqliteCellKind,
} from "./formatSqliteValue.js";
import { SqliteDataTable } from "./SqliteDataTable.js";
import { SqliteSchema } from "./SqliteSchema.js";
import { SqliteIndexes } from "./SqliteIndexes.js";
import { SqliteForeignKeys } from "./SqliteForeignKeys.js";

const GROUP_LABELS: Record<SqliteObjectGroupKey, { zh: string; en: string }> = {
  msfile: { zh: "MSFile", en: "MSFile" },
  bitfs: { zh: "BitFS", en: "BitFS" },
  apps: { zh: "Apps", en: "Apps" },
  p2pkh: { zh: "P2PKH", en: "P2PKH" },
  settings: { zh: "Settings", en: "Settings" },
  protocol: { zh: "Protocol", en: "Protocol" },
  ai: { zh: "AI", en: "AI" },
  sat: { zh: "Sat", en: "Sat" },
  vault: { zh: "Vault", en: "Vault" },
  publicViews: { zh: "Public Views", en: "Public Views" },
  views: { zh: "Views", en: "Views" },
  system: { zh: "System", en: "System" },
  other: { zh: "Other", en: "Other" },
};

interface ObjectGroup {
  key: SqliteObjectGroupKey;
  visible: SqliteDiagObject[];
}

/**
 * SQLite 对象导航 + 对象视图：左侧按数据域分组（可搜索、折叠，手机改为选择面板），
 * 右侧为当前对象的四页签。切换对象回到浏览数据第一页；同对象切页签保留分页位置。
 * 分组只用于展示，不改变任何访问权限。
 */
export function SqliteBrowser({ objects, publicKeyHex, runGeneration, zh, refresh }: { objects: SqliteDiagObject[]; publicKeyHex: string; runGeneration: string; zh: boolean; refresh: number }) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(objects[0]!.name);
  const [collapsed, setCollapsed] = useState<ReadonlySet<SqliteObjectGroupKey>>(new Set());
  const current = objects.find(o => o.name === selected) ?? objects[0]!;
  const objectNames = useMemo(() => new Set(objects.map(o => o.name)), [objects]);

  const groups: ObjectGroup[] = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return SQLITE_OBJECT_GROUP_ORDER
      .map(key => {
        const all = objects.filter(o => sqliteObjectGroupKey(o) === key);
        return { key, visible: needle ? all.filter(o => o.name.toLowerCase().includes(needle)) : all };
      })
      .filter(group => group.visible.length > 0);
  }, [objects, query]);

  const searching = query.trim().length > 0;
  // 当前对象不在过滤结果中时，手机选择器不得误显第一个匹配项：
  // 显示占位项（空值），由用户明确选择后才切换实际表格。
  const currentVisible = groups.some(group => group.visible.some(o => o.name === current.name));
  const toggleGroup = (key: SqliteObjectGroupKey) => setCollapsed(previous => {
    const next = new Set(previous);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  return <div className="dbx-grid dbx-sqlite-layout">
    <nav aria-label={zh ? "数据库对象" : "Database objects"} className="dbx-sqlite-nav">
      <strong>{zh ? "数据库对象" : "Database objects"} · {objects.length}</strong>
      <input
        type="search"
        className="dbx-sqlite-search"
        aria-label={zh ? "搜索数据库对象" : "Search database objects"}
        placeholder={zh ? "搜索表名..." : "Search tables..."}
        value={query}
        onChange={e => setQuery(e.target.value)}
      />
      <select
        className="dbx-sqlite-select"
        aria-label={zh ? "数据库对象" : "Database objects"}
        value={currentVisible ? current.name : ""}
        onChange={e => setSelected(e.target.value)}
      >
        {!currentVisible && (
          <option value="">
            {groups.length ? (zh ? "请选择数据库对象" : "Select a database object") : (zh ? "无匹配对象" : "No matching objects")}
          </option>
        )}
        {groups.map(group => (
          <optgroup key={group.key} label={GROUP_LABELS[group.key][zh ? "zh" : "en"]}>
            {group.visible.map(o => (
              <option key={o.type + o.name} value={o.name}>{o.type === "view" ? "VIEW " : "TABLE "}{o.name}</option>
            ))}
          </optgroup>
        ))}
      </select>
      <div className="dbx-sqlite-groups">
        {groups.map(group => {
          const expanded = searching || !collapsed.has(group.key);
          const label = GROUP_LABELS[group.key][zh ? "zh" : "en"];
          return <div key={group.key} className="dbx-sqlite-group">
            <button aria-expanded={expanded} onClick={() => toggleGroup(group.key)}>
              {expanded ? "▼" : "▶"} {label} · {group.visible.length}
            </button>
            {expanded && <div className="dbx-sqlite-objects">
              {group.visible.map(o => (
                <button
                  key={o.type + o.name}
                  aria-pressed={current.name === o.name}
                  title={o.name}
                  onClick={() => setSelected(o.name)}
                >
                  <span className="dbx-object-type">{o.type === "view" ? "VIEW" : "TABLE"}</span>
                  {o.name}
                </button>
              ))}
            </div>}
          </div>;
        })}
        {!groups.length && <p className="dbx-empty-note">{zh ? "无匹配对象" : "No matching objects"}</p>}
      </div>
    </nav>
    <div className="dbx-sqlite-main">
      <SqliteObjectView
        key={current.type + current.name}
        object={current}
        publicKeyHex={publicKeyHex}
        runGeneration={runGeneration}
        zh={zh}
        refresh={refresh}
        objectNames={objectNames}
        onNavigate={name => setSelected(name)}
      />
    </div>
  </div>;
}

function SqliteObjectView({ object, publicKeyHex, runGeneration, zh, refresh, objectNames, onNavigate }: {
  object: SqliteDiagObject;
  publicKeyHex: string;
  runGeneration: string;
  zh: boolean;
  refresh: number;
  objectNames: ReadonlySet<string>;
  onNavigate: (name: string) => void;
}) {
  // refresh 进入依赖：点击刷新时表结构与当前页数据真正重读（状态仍保留，不卸载）。
  const readInfo = useCallback(() => sqliteInfo(publicKeyHex, runGeneration, object.name), [publicKeyHex, runGeneration, object.name, refresh]);
  return <Load read={readInfo} zh={zh}>{info => (
    <SqliteObjectTabs object={object} info={info} publicKeyHex={publicKeyHex} runGeneration={runGeneration} zh={zh} refresh={refresh} objectNames={objectNames} onNavigate={onNavigate} />
  )}</Load>;
}

type SqliteTab = "data" | "schema" | "indexes" | "fks";

const TABS: ReadonlyArray<{ key: SqliteTab; zh: string; en: string }> = [
  { key: "data", zh: "浏览数据", en: "Browse data" },
  { key: "schema", zh: "表结构", en: "Schema" },
  { key: "indexes", zh: "索引", en: "Indexes" },
  { key: "fks", zh: "外键", en: "Foreign keys" },
];

function SqliteObjectTabs({ object, info, publicKeyHex, runGeneration, zh, refresh, objectNames, onNavigate }: {
  object: SqliteDiagObject;
  info: SqliteTableInfo;
  publicKeyHex: string;
  runGeneration: string;
  zh: boolean;
  refresh: number;
  objectNames: ReadonlySet<string>;
  onNavigate: (name: string) => void;
}) {
  const isView = object.type === "view";
  const [tab, setTab] = useState<SqliteTab>("data");
  // 分页游标提升到页签容器：切换页签卸载数据组件时保留位置；切换对象由外层 key 重挂载而回到第一页。
  const [trail, setTrail] = useState<Array<{ afterRowid?: number; offset?: number }>>([]);
  const [detail, setDetail] = useState<{ column: SqliteColumnInfo; value: unknown } | null>(null);
  const badges = useMemo(() => sqliteColumnBadges(info), [info]);
  return <>
    <div className="dbx-sqlite-title">
      <h3>{object.name}</h3>
      <span>{isView ? "VIEW" : "TABLE"}</span>
    </div>
    <div className="dbx-tabs" role="tablist" aria-label={object.name}>
      {TABS.map(item => (
        <button
          key={item.key}
          role="tab"
          aria-selected={tab === item.key}
          onClick={() => setTab(item.key)}
        >
          {zh ? item.zh : item.en}
        </button>
      ))}
    </div>
    {tab === "data" && (
      <SqliteDataPage
        publicKeyHex={publicKeyHex}
        runGeneration={runGeneration}
        zh={zh}
        name={object.name}
        isView={isView}
        columns={info.columns}
        badges={badges}
        refresh={refresh}
        trail={trail}
        setTrail={setTrail}
        onOpenCell={(column, value) => setDetail({ column, value })}
      />
    )}
    {tab === "schema" && <SqliteSchema columns={info.columns} zh={zh} />}
    {tab === "indexes" && <SqliteIndexes indexes={info.indexes} zh={zh} />}
    {tab === "fks" && (
      <SqliteForeignKeys foreignKeys={info.foreignKeys} zh={zh} objectNames={objectNames} onNavigate={onNavigate} />
    )}
    {detail && <SqliteCellDetail column={detail.column} value={detail.value} zh={zh} onClose={() => setDetail(null)} />}
  </>;
}

function SqliteDataPage({ publicKeyHex, runGeneration, zh, name, isView, columns, badges, refresh, trail, setTrail, onOpenCell }: {
  publicKeyHex: string;
  runGeneration: string;
  zh: boolean;
  name: string;
  isView: boolean;
  columns: SqliteColumnInfo[];
  badges: Map<string, string[]>;
  refresh: number;
  trail: ReadonlyArray<{ afterRowid?: number; offset?: number }>;
  setTrail: Dispatch<SetStateAction<Array<{ afterRowid?: number; offset?: number }>>>;
  onOpenCell: (column: SqliteColumnInfo, value: unknown) => void;
}) {
  const pageNo = trail.length;
  const current = trail[trail.length - 1] ?? {};
  const afterRowid = current.afterRowid;
  const offset = current.offset;
  const readPage = useCallback(
    () => sqlitePage(publicKeyHex, runGeneration, name, { afterRowid, offset, isView }),
    [publicKeyHex, runGeneration, name, isView, afterRowid, offset, refresh],
  );

  // VIEW 达到偏移上限后禁止继续翻页（Worker 同步返回空页，双重保证不重复同一页）。
  const atViewCap = isView && pageNo * 50 >= SQLITE_DIAG_VIEW_MAX_OFFSET;
  const pager = (data: SqlitePage) => (
    <div className="dbx-pager">
      <span>{zh ? `第 ${pageNo + 1} 页 · 本页 ${data.rows.length} 条` : `Page ${pageNo + 1} · ${data.rows.length} rows`}</span>
      {atViewCap && <span className="dbx-pager-note">{zh ? "已达到诊断浏览上限" : "Diagnostic browsing limit reached"}</span>}
      <button disabled={!trail.length} onClick={() => setTrail(t => t.slice(0, -1))}>{zh ? "上一页" : "Previous"}</button>
      <button
        disabled={!data.hasMore || atViewCap}
        onClick={() => setTrail(t => [...t, isView ? { offset: (pageNo + 1) * 50 } : { afterRowid: data.nextAfterRowid ?? -1 }])}
      >
        {zh ? "下一页" : "Next"}
      </button>
    </div>
  );

  return <Load key={JSON.stringify(current)} read={readPage} zh={zh}>{data => <>
    {pager(data)}
    <SqliteDataTable columns={columns} badges={badges} rows={data.rows} pageNo={pageNo} zh={zh} onOpenCell={onOpenCell} />
    {pager(data)}
  </>}</Load>;
}

const KIND_LABELS: Record<SqliteCellKind, string> = {
  null: "NULL",
  text: "TEXT",
  integer: "INTEGER",
  real: "REAL",
  blob: "BLOB",
};

/**
 * 单元格详情浮层（手机端为底部弹层）：显示字段、类型、长度与完整值（大 BLOB 为有限预览），
 * 复制完整值由用户主动触发。钱包锁定/代次变化时随上层卸载一并关闭并清除内容。
 */
function SqliteCellDetail({ column, value, zh, onClose }: {
  column: SqliteColumnInfo;
  value: unknown;
  zh: boolean;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string>();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const kind = sqliteCellKind(value);
  const bytes = toSqliteBytes(value);
  const detailText = bytes ? blobDetailText(bytes) : (value === null || value === undefined ? "NULL" : String(value));
  const lengthText = bytes
    ? `${bytes.length} Bytes`
    : typeof value === "string" && value.length > 0
      ? (zh ? `${value.length} 字符` : `${value.length} characters`)
      : undefined;

  const copy = async () => {
    setCopyError(undefined);
    try {
      await navigator.clipboard.writeText(sqliteCellCopyText(value));
      setCopied(true);
    } catch (error) {
      setCopyError(String(error));
    }
  };

  return (
    <div className="dbx-cell-detail-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <section className="dbx-cell-detail" role="dialog" aria-modal="true" aria-label={column.name}>
        <header>
          <h3>{column.name}</h3>
          <button type="button" aria-label={zh ? "关闭" : "Close"} onClick={onClose}>×</button>
        </header>
        <dl>
          <dt>{zh ? "类型" : "Type"}</dt>
          <dd>{column.type || KIND_LABELS[kind]}</dd>
          {lengthText && <>
            <dt>{zh ? "长度" : "Length"}</dt>
            <dd>{lengthText}</dd>
          </>}
        </dl>
        <pre>{detailText}</pre>
        {copyError && <p role="alert">{copyError}</p>}
        <footer>
          <button type="button" onClick={() => void copy()} disabled={copied}>
            {copied ? (zh ? "已复制" : "Copied") : kind === "blob" ? (zh ? "复制完整 Hex" : "Copy full hex") : (zh ? "复制完整值" : "Copy full value")}
          </button>
          <button type="button" onClick={onClose}>{zh ? "关闭" : "Close"}</button>
        </footer>
      </section>
    </div>
  );
}
