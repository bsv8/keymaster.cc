import { usePluginI18n } from "@keymaster/runtime";
import { type BitfsWindowService } from "./bitfs/windowService.js";
import { useOptionalPluginCapability } from "webloom-framework/react";
import { BITFS_MANAGEMENT_CAPABILITY } from "./bitfs/managementService.js";
import { useEffect, useState } from "react";
import type { MsFileBitfsDemandSnapshot, MsFileBitfsQuoteView, MsFileBitfsTaskSnapshot } from "@keymaster/contracts";
import { AppLink } from "@keymaster/runtime";
import { Button } from "@keymaster/ui";

const short = (value: string) => `${value.slice(0, 10)}…${value.slice(-6)}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 报价与费用只读展示；购买沿用后端按剩余内容和卖家分配预算的原入口。 */
export function MsFilePurchasePanel({ service, demand, maximumPrice, onPurchase }: {
  service: BitfsWindowService; demand: MsFileBitfsDemandSnapshot; maximumPrice: string | null;
  onPurchase(sessionId: string): Promise<void>;
}) {
  const { t: translate, language } = usePluginI18n();
  const money = (amount: string | null | undefined) => amount == null
    ? translate("msfile.quote.amountPending")
    : `${BigInt(amount).toLocaleString(language())} sats`;
  const purchase = demand.purchase;
  const [starting, setStarting] = useState<string | null>(null);
  const begin = async (sessionId: string) => {
    if (starting) return;
    setStarting(sessionId);
    try { await onPurchase(sessionId); }
    finally { setStarting(null); }
  };
  return <section className="msfile-market" aria-label={translate("msfile.quote.configuration")}>
    <header className="msfile-section-heading"><div><h4>{translate("msfile.quote.title")}</h4><p>{translate("msfile.quote.description")}</p></div><span>{translate("msfile.quote.sellerCount", { count: demand.quotes.length })}</span></header>
    {starting ? <p role="status">{translate("msfile.quote.preparing")}</p> : null}
    {demand.quotes.length ? <div className="msfile-quote-cards" aria-label={translate("msfile.quote.signed")}>
      {demand.quotes.map(quote => {
        const samePurchase = purchase?.sessionId === quote.sessionId;
        // 报价长度仅为展示声明（未知填 0），不得据此判断空文件或禁用购买。
        const aboveLimit = maximumPrice === null || BigInt(quote.fullBlockPriceSatoshis) > BigInt(maximumPrice);
        const hasArbiter = quote.supportedArbiterPublicKeys.length > 0;
        // 保留原报价按钮的购买状态判断，不增加费用预览、余额预检或新的准入条件。
        const blockedByOtherPurchase = Boolean(purchase && !samePurchase
          && purchase.phase !== "cancelled" && purchase.phase !== "refunded" && purchase.phase !== "failed" && purchase.phase !== "connection-closed");
        const disabled = Boolean(starting || demand.existingPurchaseSessionId || demand.downloadReadOnly || demand.interrupted) || !service.startBitfsPurchase || !hasArbiter || aboveLimit || blockedByOtherPurchase || samePurchase;
        const reference = quoteContentReference(quote);
        const label = aboveLimit ? translate("msfile.quote.overLimit") : !hasArbiter ? translate("msfile.quote.noArbitrator") : samePurchase ? purchase?.phase === "completed" ? translate("msfile.quote.completed") : translate("msfile.quote.viewProgress") : blockedByOtherPurchase ? purchase?.phase === "completed" ? translate("msfile.quote.alreadyPurchased") : translate("msfile.quote.finishCurrent") : translate("msfile.quote.buy");
        return <article className="msfile-quote-card" key={quote.sessionId}>
          <header><span>{translate("msfile.quote.seller")} <code title={quote.sellerPublicKeyHex}>{short(quote.sellerPublicKeyHex)}</code></span>
            <Button disabled={disabled} onClick={() => void begin(quote.sessionId)}>{starting === quote.sessionId ? translate("msfile.quote.preparingAction") : demand.existingPurchaseSessionId ? translate("msfile.quote.existing") : label}</Button></header>
          <dl><div><dt>{translate("msfile.quote.seedPrice")}</dt><dd>{money(quote.seedPriceSatoshis)}</dd></div>
            <div><dt>{translate("msfile.quote.blockPrice")}</dt><dd>{money(quote.fullBlockPriceSatoshis)}</dd></div>
            <div><dt>{translate("msfile.quote.speed")}</dt><dd>{quote.recentBytesPerSecond == null ? translate("msfile.quote.unknown") : `${(Number(quote.recentBytesPerSecond) / 1024).toFixed(1)} KiB/s`}</dd></div>
            <div><dt>{translate("msfile.quote.upperBound")}</dt><dd>{money(reference)}</dd></div></dl>
          {samePurchase ? <AppLink to={`/bitfs/purchases/${encodeURIComponent(quote.sessionId)}`}>{translate("msfile.quote.viewPurchase")}</AppLink> : null}
          <details><summary>{translate("msfile.quote.details")}</summary><QuoteBill quote={quote} /></details>
        </article>;
      })}
    </div> : demand.requestMessageId && !demand.existingPurchaseSessionId ? <p className="msfile-empty" role="status">{translate("msfile.quote.awaiting")}</p> : null}
    <p className="msfile-checkout__help">{translate("msfile.quote.costHint")}</p>
    {purchase || demand.existingPurchaseSessionId ? <PurchaseProgress key={demand.seedHashHex} demand={demand} /> : null}
    <details className="msfile-market__discovery"><summary>{translate("msfile.quote.requestDetails")}</summary><dl className="msfile-checkout__details">
      <div><dt>{translate("msfile.quote.requestId")}</dt><dd><code>{demand.requestMessageId ?? "—"}</code></dd></div>
      <div><dt>{translate("msfile.quote.requestExpiry")}</dt><dd>{demand.expiresAtMs ? new Date(demand.expiresAtMs).toLocaleString(language()) : "—"}</dd></div>
    </dl></details>
  </section>;
}

function quoteContentReference(quote: MsFileBitfsQuoteView): string {
  // 长度未知（0）时仅按 Seed 计参考费；实际预算由调度器按 Seed 清单提供。
  const blocks = (BigInt(quote.fileSizeBytes) + 262143n) / 262144n;
  if (blocks === 0n) return BigInt(quote.seedPriceSatoshis).toString();
  return (BigInt(quote.seedPriceSatoshis) + (blocks - 1n) * BigInt(quote.fullBlockPriceSatoshis) + BigInt(quote.tailPriceSatoshis)).toString();
}

function QuoteBill({ quote }: { quote: MsFileBitfsQuoteView }) {
  const { t: translate, language } = usePluginI18n();
  const money = (amount: string | null | undefined) => amount == null
    ? translate("msfile.quote.amountPending")
    : `${BigInt(amount).toLocaleString(language())} sats`;
  const row = (label: string, value: string, hint?: string) => <div className="msfile-bill__row"><dt>{label}{hint ? <small>{hint}</small> : null}</dt><dd>{value}</dd></div>;
  return <div className="msfile-bill">
    <dl className="msfile-bill__lines">
      {row(translate("msfile.quote.seedPrice"), money(quote.seedPriceSatoshis))}
      {row(translate("msfile.quote.blockPrice"), money(quote.fullBlockPriceSatoshis))}
      {row(translate("msfile.quote.tailBlock"), money(quote.tailPriceSatoshis), translate("msfile.quote.tailBlockHint"))}
      {row(translate("msfile.purchase.blocks"), BigInt(quote.fileSizeBytes) === 0n ? translate("msfile.quote.seedPending") : ((BigInt(quote.fileSizeBytes) + 262143n) / 262144n).toString(), translate("msfile.quote.declared"))}
      {row(translate("msfile.quote.estimate"), money(quoteContentReference(quote)), translate("msfile.quote.estimateHint"))}
      {row(translate("msfile.quote.arbitrationBase"), translate("msfile.quote.amountPending"), translate("msfile.quote.arbitrationBaseHint"))}
      {row(translate("msfile.quote.arbitrationEntry"), translate("msfile.quote.amountPending"), translate("msfile.quote.arbitrationEntryHint"))}
      {row(translate("msfile.quote.settlementFee"), translate("msfile.quote.amountPending"), translate("msfile.quote.settlementFeeHint"))}
      {row(translate("msfile.quote.poolAmount"), translate("msfile.quote.amountPending"), translate("msfile.quote.poolAmountHint"))}
      {row(translate("msfile.quote.openingFee"), translate("msfile.quote.amountPending"), translate("msfile.quote.openingFeeHint"))}
      {row(translate("msfile.quote.walletAmount"), translate("msfile.quote.amountPending"), translate("msfile.quote.walletAmountHint"))}
    </dl>
    <p className="msfile-checkout__help">{translate("msfile.quote.feeHint")}</p>
    <dl className="msfile-checkout__details">
      <div><dt>{translate("msfile.quote.expiry")}</dt><dd>{new Date(Number(quote.quoteExpiresAtUnixSeconds) * 1000).toLocaleString(language())}</dd></div>
      <div><dt>{translate("msfile.quote.batchSize")}</dt><dd>{quote.maxBlocksPerBatch}</dd></div>
      <div><dt>{translate("msfile.quote.arbitrators")}</dt><dd>{translate("msfile.quote.arbitratorCount", { count: quote.supportedArbiterPublicKeys.length })}</dd></div>
      <div><dt>{translate("msfile.quote.sellerKey")}</dt><dd><code>{quote.sellerPublicKeyHex}</code></dd></div>
    </dl>
  </div>;
}

function PurchaseProgress({ demand }: { demand: MsFileBitfsDemandSnapshot }) {
  const { t: translate, language } = usePluginI18n();
  const money = (amount: string | null | undefined) => amount == null
    ? translate("msfile.quote.amountPending")
    : `${BigInt(amount).toLocaleString(language())} sats`;
  const bucket = useOptionalPluginCapability(BITFS_MANAGEMENT_CAPABILITY);
  const [records, setRecords] = useState<MsFileBitfsTaskSnapshot[]>([]);
  const [error, setError] = useState("");
  const sessionId = demand.existingPurchaseSessionId ?? demand.purchase?.sessionId;
  useEffect(() => {
    let cancelled = false, running = false;
    const load = async () => {
      if (running || !bucket?.listBitfsTasks) return;
      running = true;
      try {
        const all = await bucket.listBitfsTasks();
        const current = all.find(item => item.sessionId === sessionId);
        const related = current?.taskId ? all.filter(item => item.taskId === current.taskId) : all.filter(item => item.sessionId === sessionId);
        if (!cancelled) { setRecords(related); setError(""); }
      } catch (cause) { if (!cancelled) setError(errorText(cause)); }
      finally { running = false; }
    };
    void load(); const timer = setInterval(() => void load(), 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [bucket, sessionId]);
  const current = records.find(item => item.sessionId === sessionId);
  const progress = current ?? demand.purchase;
  return <section className="msfile-execution" aria-label={translate("msfile.execution.title")}>
    <header className="msfile-section-heading"><div><h4>{translate("msfile.execution.task")}</h4><p>{progress?.message ?? translate("msfile.execution.existing")}</p></div><AppLink to={`/bitfs/purchases/${encodeURIComponent(sessionId ?? "")}`}>{translate("msfile.execution.manage")}</AppLink></header>
    {demand.purchase?.feeBreakdown ? <dl className="msfile-bill__lines" aria-label={translate("msfile.execution.breakdown")}>
      {([
        [translate("msfile.execution.contentBudget"), demand.purchase.feeBreakdown.contentBudgetSatoshis],
        [translate("msfile.execution.feeReserve"), demand.purchase.feeBreakdown.settlementReserveSatoshis],
      ] as const).map(([label, amount]) => <div className="msfile-bill__row" key={label}><dt>{label}</dt><dd>{money(amount)}</dd></div>)}
    </dl> : null}
    {current?.schedulerState?.failure ? <p role="alert">{translate("msfile.execution.insufficientFunds", { status: current.schedulerState.inFlight })}</p> : null}
    <div className="msfile-execution__summary"><div><span>{translate("msfile.execution.content")}</span><strong>{progress?.verifiedBlockCount ?? "—"} / {progress?.totalBlockCount ?? "—"} Block</strong></div><div><span>{translate("msfile.execution.settlement")}</span><strong>{current?.schedulerState?.funds === "none" ? translate("msfile.execution.noPool") : records.length && records.every(item => item.fundingState === "closed") ? translate("msfile.execution.settled") : translate("msfile.execution.checking")}</strong></div></div>
    {demand.purchase?.openingAmountSatoshis != null ? <p>{translate("msfile.execution.openingAmount", { amount: money(demand.purchase.openingAmountSatoshis) })}</p> : null}
    <p className="msfile-checkout__help">{translate("msfile.execution.accounting")}</p>
    {error ? <p role="status">{translate("msfile.execution.fundingReadFailed")}{error}</p> : null}
    {records.length ? <div className="msfile-table-scroll"><table className="msfile-market__table"><caption>{translate("msfile.execution.sellerPools")}</caption><thead><tr><th>{translate("msfile.quote.seller")}</th><th>{translate("msfile.execution.fundingStatus")}</th><th className="numeric">{translate("msfile.execution.payable")}</th><th className="numeric">{translate("msfile.execution.fees")}</th><th className="numeric">{translate("msfile.execution.poolFunds")}</th><th className="numeric">{translate("msfile.execution.pendingReturn")}</th><th>{translate("msfile.execution.actions")}</th></tr></thead><tbody>{records.map(item => <tr key={item.sessionId}><th><code>{item.sellerPublicKeyHex ? short(item.sellerPublicKeyHex) : "—"}</code></th><td>{({ "not-opened": translate("msfile.execution.poolNotOpen"), open: translate("msfile.execution.poolSettling"), closed: translate("msfile.execution.poolSettled"), unknown: translate("msfile.pools.unverified") })[item.fundingState ?? "unknown"]}</td><td className="numeric">{money(item.paidSatoshis)}</td><td className="numeric">{money(item.minerFeeSatoshis)}</td><td className="numeric">{money(item.lockedSatoshis)}</td><td className="numeric">{money(item.pendingReturnSatoshis)}</td><td><AppLink to={`/bitfs/purchases/${encodeURIComponent(item.sessionId)}`}>{translate("msfile.execution.details")}</AppLink></td></tr>)}</tbody></table></div> : <p role="status">{translate("msfile.execution.loading")}</p>}
    <details><summary>{translate("msfile.execution.amounts")}</summary><p>{translate("msfile.execution.amountHelp")}</p></details>
  </section>;
}
