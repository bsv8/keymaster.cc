import { useEffect, useState, useSyncExternalStore } from "react";
import { usePluginLocale } from "@keymaster/runtime";
import type { VaultWalletState } from "@keymaster/contracts";
import { databases, schema, page, detail, format, readSeedBlockHash, seedPrefixes, seedsInPrefix, sqliteObjects, type Row } from "./reader.js";
import { Load } from "./Load.js";
import { SqliteBrowser } from "./sqlite/SqliteBrowser.js";
import "./styles.css";

function Usage({zh}: {zh: boolean}) {
  const [bytes, set] = useState<number>();
  useEffect(() => {
    void navigator.storage?.estimate?.().then(result => set(result.usage)).catch(error => console.error("Storage estimate unavailable", error));
  }, []);
  return bytes === undefined ? null : <small>{zh ? "本站存储估算（含其他数据）" : "Site storage estimate (all data)"} · {(bytes/1048576).toFixed(2)} MiB</small>;
}

type ExplorerTab = "idb" | "sqlite" | "opfs";

export function Explorer({wallet}: {wallet: VaultWalletState}) {
  const zh = usePluginLocale() === "zh-CN";
  const [refresh, reset] = useState(0);
  const [tab, setTab] = useState<ExplorerTab>("idb");
  const publicKeyHex = useSyncExternalStore(cb => wallet.subscribe(cb), () => {
    const state = wallet.snapshot();
    // 遮罩不改变 status 与运行代次，必须单独作为撤回条件：遮罩时整棵诊断子树卸载。
    return state.status === "unlocked" && state.screenMasked !== true ? state.activePublicKeyHex : undefined;
  });
  if (!publicKeyHex) return null;
  // 诊断请求与业务请求同一绑定：捕获呈现时刻的运行代次，换代时整树重挂载（key 含代次）。
  const runGeneration = wallet.snapshot().runGeneration;
  return <section className="dbx">
    <header><h2>DB Explorer</h2><span>{zh ? "只读 · 当前钱包" : "Read only · Current wallet"}</span>
      <button onClick={() => reset(n => n + 1)}>{zh ? "刷新" : "Refresh"}</button></header>
    <nav aria-label={zh ? "诊断来源" : "Diagnostics source"}>
      <button aria-pressed={tab === "idb"} onClick={() => setTab("idb")}>IndexedDB</button>
      <button aria-pressed={tab === "sqlite"} onClick={() => setTab("sqlite")}>SQLite</button>
      <button aria-pressed={tab === "opfs"} onClick={() => setTab("opfs")}>OPFS Seed</button>
    </nav>
    <Usage key={refresh} zh={zh}/>
    {/* key 只含代次与页签：刷新（refresh 变化使 read 变化）只重取列表，不卸载子树，
        从而保留当前对象、页签、搜索与分页；代次变化则整树重挂载清空。 */}
    {tab === "idb" ? (
      <Load key={publicKeyHex + tab} zh={zh} read={() => databases(publicKeyHex)}>{names =>
        names.length ? <Browser {...{names, publicKeyHex, zh}} /> : <p>{zh ? "未找到数据库" : "No databases found"}</p>}
      </Load>
    ) : tab === "sqlite" ? (
      <Load key={publicKeyHex + runGeneration + tab} zh={zh} read={() => sqliteObjects(publicKeyHex, runGeneration)}>{objects =>
        objects.length ? <SqliteBrowser {...{objects, publicKeyHex, runGeneration, zh, refresh}} /> : <p>{zh ? "未找到 SQLite 对象（钱包尚未就绪）" : "No SQLite objects (wallet not ready)"}</p>}
      </Load>
    ) : (
      <Load key={publicKeyHex + tab} zh={zh} read={() => seedPrefixes(publicKeyHex)}>{prefixes =>
        prefixes.length ? <OpfsBrowser {...{prefixes, publicKeyHex, zh}} /> : <p>{zh ? "本公钥没有 OPFS Seed" : "No OPFS seeds for this publicKeyHex"}</p>}
      </Load>
    )}
  </section>;
}

function OpfsBrowser({prefixes, publicKeyHex, zh}: {prefixes: string[]; publicKeyHex: string; zh: boolean}) {
  const [prefix, setPrefix] = useState(prefixes[0]!);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [blockIndex, setBlockIndex] = useState("0");
  const [queried, setQueried] = useState<{hash: string; index: number} | undefined>(undefined);
  return <div className="dbx-grid">
    <nav aria-label="OPFS prefixes"><strong>{zh ? "前缀" : "Prefixes"} · {prefixes.length}</strong>
      {prefixes.map(p => <button key={p} aria-pressed={prefix === p} onClick={() => { setPrefix(p); setSelected(undefined); setQueried(undefined); }}>{p}</button>)}
    </nav>
    <div>
      <Load key={prefix} zh={zh} read={() => seedsInPrefix(publicKeyHex, prefix)}>{seeds =>
        seeds.length ? <div className="dbx-rows">
          {seeds.map(seed => <div key={seed.hashHex}>
            <button aria-expanded={selected === seed.hashHex} onClick={() => { setSelected(seed.hashHex); setQueried(undefined); }}>
              {selected === seed.hashHex ? "▾ " : "▸ "}{seed.hashHex} · {seed.size} B
            </button>
            {selected === seed.hashHex ? <div>
              <form onSubmit={e => { e.preventDefault(); setQueried({ hash: seed.hashHex, index: Number(blockIndex) }); }}>
                <input aria-label={zh ? "Block 序号" : "Block index"} inputMode="numeric" value={blockIndex} onChange={e => setBlockIndex(e.target.value)} />
                <button type="submit">{zh ? "读取块哈希" : "Read block hash"}</button>
              </form>
              {queried && queried.hash === seed.hashHex ? <Load zh={zh} read={() => readSeedBlockHash(publicKeyHex, queried.hash, queried.index)}>{hash =>
                <pre>{hash}</pre>}</Load> : null}
            </div> : null}
          </div>)}
        </div> : <p>{zh ? "空" : "Empty"}</p>}
      </Load>
    </div>
  </div>;
}

type Context = { publicKeyHex: string; zh: boolean };
function Browser({names, publicKeyHex, zh}: Context & {names: string[]}) {
  const [name, choose] = useState(names[0]!);
  const label = (n: string) => {
    const stripped = n.replace(/^keymaster\.cc\./, "");
    if (stripped.startsWith("plugin.")) return stripped.split(".").pop()!;
    if (stripped.startsWith("msfile.")) return "msfile";
    return stripped;
  };
  return <div className="dbx-grid">
    <nav aria-label="IndexedDB"><strong>{zh ? "数据库" : "Databases"} · {names.length}</strong>
      {names.map(n => <button key={n} title={n} aria-pressed={name === n} onClick={() => choose(n)}>{label(n)}</button>)}
    </nav>
    <div><Load key={name} zh={zh} read={() => schema(publicKeyHex, name)}>{data =>
      <Tables {...{name, publicKeyHex, zh, data}}/>}</Load></div>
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

function Records({publicKeyHex, name, zh, info}: Database & {info: Awaited<ReturnType<typeof schema>>["tables"][number]}) {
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
    <Load key={JSON.stringify([index, query, trail.length])} zh={zh} read={() => page(publicKeyHex, name, info.table, index, query, trail.at(-1))}>
      {data => <>
        <header><span>{data.total.toLocaleString()} {zh ? "条" : "entries"} · {trail.length+1} / {Math.max(1,Math.ceil(data.total/50))}</span>
          <button disabled={!trail.length} onClick={() => move(trail.slice(0,-1))}>{zh ? "上一页" : "Previous"}</button>
          <button disabled={!data.more} onClick={() => move([...trail,data.items.at(-1)!])}>{zh ? "下一页" : "Next"}</button>
        </header>
        <Rows {...{publicKeyHex, name, zh, index}} table={info.table} items={data.items}/>
      </>}
    </Load>
  </>;
}

function Rows({publicKeyHex, name, zh, index, table, items}: Database & {index: string; table: string; items: Row[]}) {
  const [selected, select] = useState(-1);
  return <div className="dbx-rows">
    {items.map((row,i) => <div key={i}>
      <button aria-expanded={selected === i} onClick={() => select(selected === i ? -1 : i)}>
        {selected === i ? "▾ " : "▸ "}{index && JSON.stringify(row.key) + " → "}{JSON.stringify(row.primary)}
      </button>
      {selected === i && <Load zh={zh} read={() => detail(publicKeyHex, name, table, row.primary)}>{value =>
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
