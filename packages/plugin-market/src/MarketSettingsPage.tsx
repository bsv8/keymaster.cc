import { usePluginI18n } from "@keymaster/runtime";
import { useState, useSyncExternalStore } from "react";
import { Button, PageHeader, TextInput } from "@keymaster/ui";
import type { WindowMarketClient } from "./windowMarket.js";
import type { MarketRecordSnapshot } from "./marketWorkerContract.js";
function useMarketSnapshot(client: WindowMarketClient) {
  return useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
}
function formatTime(value: number, locale: string): string {
  try { return new Date(value).toLocaleString(locale); } catch { return String(value); }
}
function MarketCard({ market, refreshing, removing, onRefresh, onDiscard }: {
  market: MarketRecordSnapshot;
  refreshing: boolean;
  removing: boolean;
  onRefresh: (id: string) => void;
  onDiscard: (id: string) => void;
}) {
  const { t: translate, language } = usePluginI18n();
  return <div data-testid={`market-card-${market.id}`}>
    <p><strong>{market.name}</strong>{market.builtIn ? translate("market.source.builtin") : ""}</p>
    <p className="apps-muted" data-testid={`market-url-${market.id}`}>{market.directoryUrl}</p>
    <p className="apps-muted" data-testid={`market-last-${market.id}`}>{translate("market.source.lastSuccess", { time: market.lastSuccessAt == null ? translate("market.source.neverSynced") : formatTime(market.lastSuccessAt, language()) })}</p>
    {market.lastError && <p role="alert" data-testid={`market-error-${market.id}`}>{translate("market.source.lastError", { error: market.lastError })}</p>}
    {!!market.lastRejected.length && <div data-testid={`market-rejected-${market.id}`}>
      <p className="apps-muted">{translate("market.source.rejected")}</p>
      <ul>{market.lastRejected.map((item, index) => <li key={`${item.sourceId}:${item.appPublicKeyHex}:${index}`}>{item.appPublicKeyHex}（{item.sourceId}）：{item.status}{item.reason ? `：${item.reason}` : ""}</li>)}</ul>
    </div>}
    <div style={{ display: "flex", gap: "0.5rem" }}>
      {/* 指定市场刷新使用独立状态：挂起只禁用该市场按钮，手工操作与其他市场不受影响。 */}
      <Button variant="ghost" disabled={refreshing || removing} data-testid={`market-refresh-${market.id}`} onClick={() => onRefresh(market.id)}>{translate("market.source.refresh")}</Button>
      {!market.builtIn && <Button variant="secondary" disabled={removing} data-testid={`market-discard-${market.id}`} onClick={() => onDiscard(market.id)}>{translate("market.source.removeMarket")}</Button>}
    </div>
  </div>;
}
/** `/settings/market`：多市场配置与同步、手工来源与待验证项管理。 */
export function MarketSettingsPage({ market }: { market: WindowMarketClient }) {
  const { t: translate } = usePluginI18n();
  const snapshot = useMarketSnapshot(market);
  const [url, setUrl] = useState("");
  const [marketName, setMarketName] = useState("");
  const [marketURL, setMarketURL] = useState("");
  const [busy, setBusy] = useState(false);
  const [removingMarket, setRemovingMarket] = useState<string>();
  const [syncing, setSyncing] = useState(false);
  const [marketBusy, setMarketBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string>();
  const run = async (work: () => Promise<unknown>, failure: string) => {
    if (busy) return; setBusy(true); setError(undefined);
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : failure); } finally { setBusy(false); }
  };
  // 全部同步使用独立状态：任一市场请求挂起时只禁用全部按钮，手工操作不受影响。
  const runSyncAll = async () => {
    if (syncing) return; setSyncing(true); setError(undefined);
    try { await market.syncNow(); } catch (cause) { setError(cause instanceof Error ? cause.message : translate("market.source.syncFailed")); } finally { setSyncing(false); }
  };
  const runSyncOne = async (marketId: string) => {
    if (marketBusy.has(marketId)) return;
    setMarketBusy(current => new Set(current).add(marketId)); setError(undefined);
    try { await market.syncNow(marketId); } catch (cause) { setError(cause instanceof Error ? cause.message : translate("market.source.syncFailed")); } finally {
      setMarketBusy(current => {
        const next = new Set(current);
        next.delete(marketId);
        return next;
      });
    }
  };
  const runDiscard = async (marketId: string) => {
    if (removingMarket !== undefined) return;
    setRemovingMarket(marketId); setError(undefined);
    try { await market.discardMarket(marketId); }
    catch (cause) { setError(cause instanceof Error ? cause.message : translate("market.source.removeFailed")); }
    finally { setRemovingMarket(undefined); }
  };
  return <div className="apps-page apps-market" data-testid="market-settings-page">
    <PageHeader title={translate("market.source.title")} description={translate("market.source.description")} />
    {market.unavailableReason && <p role="alert">{market.unavailableReason}</p>}
    {error && <p role="alert">{error}</p>}
    <section aria-labelledby="market-sync-title">
      <h2 id="market-sync-title">{translate("market.source.directory")}</h2>
      <p className="apps-muted" data-testid="market-sync-count">{translate("market.source.applied")}: {snapshot.appliedMarketCount}</p>
      <Button data-testid="market-sync-now" disabled={syncing || marketBusy.size > 0} onClick={() => void runSyncAll()}>{syncing ? translate("market.source.syncing") : translate("market.source.syncAll")}</Button>
      <div style={{ display: "grid", gap: "1rem" }}>{snapshot.markets.map(item =>
        <MarketCard key={item.id} market={item} refreshing={marketBusy.has(item.id)} removing={removingMarket !== undefined} onRefresh={id => void runSyncOne(id)} onDiscard={id => void runDiscard(id)} />)}</div>
    </section>
    <section aria-labelledby="market-configure-title">
      <h2 id="market-configure-title">{translate("market.source.addMarket")}</h2>
      <form onSubmit={event => {
        event.preventDefault();
        void run(() => market.configureMarket({ name: marketName.trim(), directoryUrl: marketURL.trim() }).then(() => { setMarketName(""); setMarketURL(""); }), translate("market.source.registerFailed"));
      }}>
        <label>{translate("market.source.marketName")}<TextInput value={marketName} onChange={event => setMarketName(event.currentTarget.value)} data-testid="market-configure-name" /></label>
        <label>{translate("market.source.catalogUrl")}<TextInput value={marketURL} onChange={event => setMarketURL(event.currentTarget.value)} placeholder={translate("market.source.catalogHint")} data-testid="market-configure-url" /></label>
        <p className="apps-muted">{translate("market.source.catalogRule")}</p>
        <Button type="submit" disabled={busy || !marketName.trim() || !marketURL.trim()} data-testid="market-configure-add">{translate("market.source.register")}</Button>
      </form>
    </section>
    <section aria-labelledby="market-manual-title">
      <h2 id="market-manual-title">{translate("market.source.manual")}</h2>
      <form onSubmit={event => {
        event.preventDefault();
        void run(() => market.addManual({ url: url.trim() }).then(() => { setUrl(""); }), translate("market.source.addFailed"));
      }}>
        <label>{translate("market.source.appUrl")}<TextInput value={url} onChange={event => setUrl(event.currentTarget.value)} placeholder="https://" data-testid="market-manual-url" /></label>
        <p className="apps-muted">{translate("market.source.manualRule")}</p>
        <Button type="submit" disabled={busy || !url.trim()} data-testid="market-manual-add">{translate("market.source.addPending")}</Button>
      </form>
      {!snapshot.manual.length && !snapshot.pending.length && <p className="apps-muted">{translate("market.source.noManual")}</p>}
      {!!snapshot.manual.length && <>
        <h3>{translate("market.source.verified")}</h3>
        <ul>{snapshot.manual.map(item => <li key={item.pendingId} data-testid={`market-manual-${item.pendingId}`}>
          <p>{item.verifiedPublication?.name ?? translate("market.source.verifiedApp")}（{item.verifiedPublication?.appPublicKeyHex}，版本 {item.verifiedPublication?.appVersion}）</p>
          <p className="apps-muted">同步：{item.syncStatus === "synced" ? translate("market.source.synced") : item.syncStatus === "lower-version" ? translate("market.source.older") : item.syncStatus === "sync-failed" ? translate("market.source.syncError", { value1: item.syncError ?? "" }) : translate("market.source.pendingSync")}</p>
          {item.syncError && item.syncStatus !== "lower-version" && <p role="alert">{item.syncError}</p>}
          <Button variant="ghost" disabled={busy} onClick={() => void run(() => market.retry(item.pendingId), translate("market.source.retryFailed"))}>{translate("market.source.retrySync")}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => market.remove(item.pendingId), translate("market.source.discardFailed"))}>{translate("market.source.remove")}</Button>
        </li>)}</ul>
      </>}
      {!!snapshot.pending.length && <>
        <h3>{translate("market.source.pendingVerification")}</h3>
        <ul>{snapshot.pending.map(item => <li key={item.pendingId} data-testid={`market-pending-${item.pendingId}`}>
          <p>{item.url ?? ""}（{item.validation === "failed" ? translate("market.source.verifyFailed") : translate("market.source.verifying")}）</p>
          {item.validationError && <p role="alert">{item.validationError}</p>}
          <Button variant="ghost" disabled={busy} onClick={() => void run(() => market.retry(item.pendingId), translate("market.source.retryFailed"))}>{translate("market.source.retryVerification")}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => market.remove(item.pendingId), translate("market.source.discardFailed"))}>{translate("market.source.remove")}</Button>
        </li>)}</ul>
      </>}
    </section>
  </div>;
}
