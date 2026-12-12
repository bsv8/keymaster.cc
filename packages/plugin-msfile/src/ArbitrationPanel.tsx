import { usePluginI18n } from "@keymaster/runtime";
import { type BitfsWindowService } from "./bitfs/windowService.js";
import { useEffect, useState } from "react";
import type { MsFileArbitrationTask } from "@keymaster/contracts";

/** 初次打开只读历史进度；所有资金/取回动作都要求点击，不轮询或自动恢复。 */
export function ArbitrationPanel({ service, sessionId, role }: { service: BitfsWindowService; sessionId?: string; role?: "buyer" | "seller" }) {
  const { t: translate } = usePluginI18n();
  const [tasks, setTasks] = useState<MsFileArbitrationTask[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = async () => { try { setTasks(await service.listBitfsArbitrations?.() ?? []); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };
  useEffect(() => { let active = true; void service.listBitfsArbitrations?.().then(value => { if (active) setTasks(value); }).catch(e => { if (active) setError(String(e)); }); return () => { active = false; }; }, [service]);
  const operate = async (task: MsFileArbitrationTask) => {
    setBusy(true); setError("");
    try { await service.operateBitfsArbitration?.(task.sessionId, task.action); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { await refresh(); setBusy(false); }
  };
  const visibleTasks = tasks.filter(task => (!sessionId || task.sessionId === sessionId) && (!role || task.role === role));
  if (sessionId && visibleTasks.length === 0 && !error) return null;
  return <section className={sessionId ? "msfile-purchases__arbitration" : "msfile-settings__section"}>
    <h2>{translate("msfile.arbitration.title")}</h2>
    <p>{translate("msfile.arbitration.manual")}</p>
    <button disabled={busy} onClick={() => void refresh()}>{translate("msfile.arbitration.refresh")}</button>
    {error && <p role="alert">{error}</p>}
    {visibleTasks.length === 0 && <p>{translate("msfile.arbitration.empty")}</p>}
    {visibleTasks.map(task => <article key={task.sessionId}>
      <p>{task.role === "seller" ? translate("msfile.arbitration.seller") : translate("msfile.arbitration.buyer")} · <code>{task.seedHashHex}</code></p>
      <p>{task.message}</p>
      {task.txid && <p>{translate("msfile.arbitration.settlementTx")}: <code>{task.txid}</code></p>}
      <button disabled={busy} onClick={() => void operate(task)}>{task.action === "retrieve" ? translate("msfile.arbitration.retrieve") : task.action === "check" ? translate("msfile.arbitration.check") : translate("msfile.arbitration.resume")}</button>
    </article>)}
  </section>;
}
