import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePluginLocale } from "@keymaster/runtime";
import type { VaultWalletState } from "@keymaster/contracts";
import { databases, schema, page, detail, format, type Row } from "./reader.js";
import "./styles.css";

function Usage({zh}: {zh: boolean}) {
  const [bytes, set] = useState<number>();
  useEffect(() => {
    void navigator.storage?.estimate?.().then(result => set(result.usage)).catch(error => console.error("Storage estimate unavailable", error));
  }, []);
  return bytes === undefined ? null : <small>{zh ? "本站存储估算（含其他数据）" : "Site storage estimate (all data)"} · {(bytes/1048576).toFixed(2)} MiB</small>;
}

function Load<T>({ read, children }: { read: () => Promise<T>; children: (data: T) => ReactNode }) {
  const [result, set] = useState<{ value: T } | { error: string }>();
  useEffect(() => {
    let live = true;
    read().then(value => { if (live) set({ value }); }, error => { if (live) set({ error: String(error) }); });
    return () => { live = false; };
  }, [read]);
  if (!result) return <p role="status">…</p>;
  return "error" in result ? <p role="alert">{result.error}</p> : children(result.value);
}

export function Explorer({wallet}: {wallet: VaultWalletState}) {
  const zh = usePluginLocale() === "zh-CN";
  const [refresh, reset] = useState(0);
  const generation = useSyncExternalStore(cb => wallet.subscribe(cb), () => {
    const state = wallet.snapshot();
    return state.status === "unlocked" ? state.walletGeneration : undefined;
  });
  if (!generation) return null;
  return <section className="dbx">
    <header><h2>DB Explorer</h2><span>{zh ? "只读 · 当前钱包" : "Read only · Current wallet"}</span>
      <button onClick={() => reset(n => n + 1)}>{zh ? "刷新" : "Refresh"}</button></header>
    <Usage key={refresh} zh={zh}/>
    <Load key={generation + refresh} read={() => databases(generation)}>{names =>
      names.length ? <Browser {...{names, generation, zh}} /> : <p>{zh ? "未找到数据库" : "No databases found"}</p>}
    </Load>
  </section>;
}

type Context = { generation: string; zh: boolean };
function Browser({names, generation, zh}: Context & {names: string[]}) {
  const [name, choose] = useState(names[0]!);
  const label = (n: string) => n.split(generation + ".").pop()!.replace(/^keymaster\.cc\./, "");
  return <div className="dbx-grid">
    <nav aria-label="IndexedDB"><strong>{zh ? "数据库" : "Databases"} · {names.length}</strong>
      {names.map(n => <button key={n} title={n} aria-pressed={name === n} onClick={() => choose(n)}>{label(n)}</button>)}
    </nav>
    <div><Load key={name} read={() => schema(generation, name)}>{data =>
      <Tables {...{name, generation, zh, data}}/>}</Load></div>
  </div>;
}

type Database = Context & { name: string };
function Tables({data, ...props}: Database & {data: Awaited<ReturnType<typeof schema>>}) {
  const [selected, select] = useState(0);
  const info = data.tables[selected];
  const {zh} = props;
  return <>
    <small>{props.name} · v{data.version}</small>
    <label>{zh ? "数据表" : "Table"} ({data.tables.length})
      <select value={selected} onChange={e => select(Number(e.target.value))}>
        {data.tables.map(({table}, i) => <option key={table} value={i}>{table}</option>)}
      </select>
    </label>
    {info && <Records key={info.table} {...props} info={info}/>}
  </>;
}

function Records({generation, name, zh, info}: Database & {info: Awaited<ReturnType<typeof schema>>["tables"][number]}) {
  const [index, setIndex] = useState("");
  const [input, edit] = useState("");
  const [query, search] = useState("");
  const [trail, move] = useState<Row[]>([]);
  const path = (key: string | string[] | null) => Array.isArray(key) ? key.join(", ") : key ?? "—";
  return <>
    <details><summary>{zh ? "表结构与索引" : "Schema & indexes"} · {info.indexes.length}</summary>
      <p>PRIMARY · {path(info.key)}</p>
      {info.indexes.map(i => <p key={i.id}>{i.id} · {path(i.key)} {i.unique && "UNIQUE"} {i.multi && "MULTI"}</p>)}
    </details>
    <form onSubmit={e => { e.preventDefault(); search(input); move([]); }}>
      <select aria-label={zh ? "索引" : "Index"} value={index} onChange={e => { setIndex(e.target.value); move([]); edit(""); search(""); }}>
        <option value="">{zh ? "主键" : "Primary"} · {path(info.key)}</option>
        {info.indexes.map(i => <option key={i.id} value={i.id}>{i.id} · {path(i.key)}</option>)}
      </select>
      <input autoComplete="off" spellCheck={false} aria-label={zh ? "精确键值" : "Exact key"} value={input} onChange={e => edit(e.target.value)}
        placeholder={zh ? '精确键值或 ["hash",0]' : 'Exact key or ["hash",0]'}/>
      <button>{zh ? "查询" : "Find"}</button>
      <button type="button" onClick={() => { edit(""); search(""); move([]); }}>{zh ? "全部" : "All"}</button>
    </form>
    <Load key={JSON.stringify([index, query, trail.length])} read={() => page(generation, name, info.table, index, query, trail.at(-1))}>
      {data => <>
        <header><span>{data.total.toLocaleString()} {zh ? "条" : "entries"} · {trail.length+1} / {Math.max(1,Math.ceil(data.total/50))}</span>
          <button disabled={!trail.length} onClick={() => move(trail.slice(0,-1))}>{zh ? "上一页" : "Previous"}</button>
          <button disabled={!data.more} onClick={() => move([...trail,data.items.at(-1)!])}>{zh ? "下一页" : "Next"}</button>
        </header>
        <Rows {...{generation, name, zh, index}} table={info.table} items={data.items}/>
      </>}
    </Load>
  </>;
}

function Rows({generation, name, zh, index, table, items}: Database & {index: string; table: string; items: Row[]}) {
  const [selected, select] = useState(-1);
  return <div className="dbx-rows">
    {items.map((row,i) => <div key={i}>
      <button aria-expanded={selected === i} onClick={() => select(selected === i ? -1 : i)}>
        {selected === i ? "▾ " : "▸ "}{index && JSON.stringify(row.key) + " → "}{JSON.stringify(row.primary)}
      </button>
      {selected === i && <Load read={() => detail(generation, name, table, row.primary)}>{value =>
        value === undefined ? <p>{zh ? "记录已删除" : "Record deleted"}</p> : <>
          <pre>{format(value)}</pre>
          <button onClick={() => {
            const url = URL.createObjectURL(new Blob([format({key:row.primary,value},true)], {type:"application/json"}));
            const a = document.createElement("a");
            a.href = url; a.download = table + ".json"; a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}>{zh ? "导出本条 JSON（含完整二进制十六进制）" : "Export record as JSON with full hex"}</button>
        </>}</Load>}
    </div>)}
  </div>;
}
