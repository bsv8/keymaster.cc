import { AppLink, usePluginI18n } from "@keymaster/runtime";
import { useEffect, useRef, useState } from "react";
import type { MsFileBitfsFundingPoolSnapshot } from "@keymaster/contracts";
import type { BitfsManagementService } from "./bitfs/managementService.js";

/** 费用池始终从独立资金账本读取；采购历史删除与否不改变其来源。 */
export function MsFileFundingPoolsTable({ service, revision = 0 }: { service: BitfsManagementService; revision?: number }) {
  const { t: translate, language } = usePluginI18n();
  const money = (amount: string | null) => amount === null ? translate("msfile.pools.unverified") : `${BigInt(amount).toLocaleString(language())} sats`;
  const [pools, setPools] = useState<MsFileBitfsFundingPoolSnapshot[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const request = useRef(0);
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      const version = ++request.current;
      if (!service.listBitfsFundingPools) { setLoading(false); return; }
      try {
        const next = await service.listBitfsFundingPools();
        if (mounted && version === request.current) { setPools(next.filter(p => p.needsRecovery || p.historyDeleted)); setError(""); }
      } catch (cause) { if (mounted && version === request.current) setError(cause instanceof Error ? cause.message : String(cause)); }
      finally { if (mounted && version === request.current) setLoading(false); }
    };
    void load(); const timer = setInterval(() => void load(), 5000);
    return () => { mounted = false; request.current++; clearInterval(timer); };
  }, [service, revision]);
  return <section className="msfile-purchases__funding" id="pending-pools" aria-label={translate("msfile.pools.title")}>
    <h3>{translate("msfile.pools.title")}</h3>
    <p>{translate("msfile.pools.description")}</p>
    {error ? <p role="alert">{translate("msfile.pools.loadFailed")}{error}</p> : null}
    {loading ? <p role="status">{translate("msfile.pools.loading")}</p> : null}
    {!loading && !error && !pools.length ? <p>{translate("msfile.pools.empty")}</p> : null}
    {pools.length ? <div className="msfile-purchases__scroll"><table className="msfile-purchases__table"><thead><tr><th>{translate("msfile.pools.file")}</th><th>{translate("msfile.pools.seller")}</th><th>{translate("msfile.pools.status")}</th><th className="numeric">{translate("msfile.pools.amount")}</th><th className="numeric">{translate("msfile.pools.balance")}</th><th className="numeric">{translate("msfile.pools.returnPending")}</th><th>{translate("msfile.pools.actions")}</th></tr></thead>
      <tbody>{pools.map(pool => <tr key={`${pool.network}:${pool.poolId}`}><td title={pool.seedHashHex}>{pool.recommendedFilename ?? `${pool.seedHashHex.slice(0, 12)}…`}{pool.historyDeleted ? <small> {translate("msfile.pools.historyDeleted")}</small> : null}</td><td><code title={pool.sellerPublicKeyHex ?? ""}>{pool.sellerPublicKeyHex ? `${pool.sellerPublicKeyHex.slice(0, 10)}…` : translate("msfile.pools.unverified")}</code></td><td>{translate(`msfile.pools.states.${pool.state}`)}{pool.state === "closed" && pool.needsRecovery ? translate("msfile.pools.inputs") : ""}</td><td className="numeric">{money(pool.poolAmountSatoshis)}</td><td className="numeric">{money(pool.lockedSatoshis)}</td><td className="numeric">{money(pool.pendingReturnSatoshis)}</td><td>{pool.canManage ? <AppLink to={`/bitfs/purchases/${encodeURIComponent(pool.poolId)}`}>{pool.needsRecovery ? translate("msfile.pools.manage") : translate("msfile.pools.clear")}</AppLink> : translate("msfile.pools.evidenceMissing")}</td></tr>)}</tbody>
    </table></div> : null}
  </section>;
}
