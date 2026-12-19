import { operationText } from "./applicationText.js";
import { usePluginI18n } from "@keymaster/runtime";
import { useEffect, useState } from "react";
import { Button, Select } from "@keymaster/ui";
import type { ActivityPage, ApplicationActivityOperationRecord, ApplicationActivitySessionSummary, EffectiveApplicationAuthorizationSettings, ApplicationConnections, ApplicationConnectionsSnapshot, GlobalPaymentBudgetSettings, ProtocolMethod } from "@keymaster/contracts";
import { nextFollowGlobal } from "./applicationPermissions.js";

const SATS = /^(0|[1-9][0-9]*)$/u;

// 单次仓储查询最多 100 条。刷新时沿游标读回用户已经展开的范围。
async function readActivityRange<T>(count: number, read: (cursor: string | undefined, limit: number) => Promise<ActivityPage<T>>, active: () => boolean) {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read(cursor, Math.min(100, count - items.length));
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (active() && cursor && items.length < count);
  return { items, ...(cursor ? { nextCursor: cursor } : {}) };
}

/** 设置以应用公钥为主体，离线及无会话时仍可读取和修改。 */
export function AppDetails({ applicationKey, host, snapshot }: { applicationKey: string; host: ApplicationConnections; snapshot: ApplicationConnectionsSnapshot }) {
  const { t: translate, language } = usePluginI18n();
  const [tab, setTab] = useState<"settings" | "sessions">("settings");
  const [settings, setSettings] = useState<EffectiveApplicationAuthorizationSettings>();
  const [singleInput, setSingleInput] = useState("");
  const [cumulativeInput, setCumulativeInput] = useState("");
  const [dirtySingle, setDirtySingle] = useState(false);
  const [dirtyCumulative, setDirtyCumulative] = useState(false);
  const [followGlobal, setFollowGlobal] = useState(true);
  const [dirtyFollowGlobal, setDirtyFollowGlobal] = useState(false);
  const [dataChoice, setDataChoice] = useState<"follow" | "on" | "off">("follow");
  const [dirtyData, setDirtyData] = useState(false);
  const [globalBudget, setGlobalBudget] = useState<GlobalPaymentBudgetSettings>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  // 会话记录三级钻取：会话列表 → 操作列表（摘要）→ 单操作详情（按需读取完整报文）。
  const [sessionPage, setSessionPage] = useState<ActivityPage<ApplicationActivitySessionSummary>>({ items: [] });
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [expandedSessionId, setExpandedSessionId] = useState<string>();
  const [operationsBySession, setOperationsBySession] = useState<Record<string, ActivityPage<ApplicationActivityOperationRecord>>>({});
  const [expandedOperationId, setExpandedOperationId] = useState<string>();
  const [operationDetails, setOperationDetails] = useState<Record<string, ApplicationActivityOperationRecord>>({});
  const applySettings = (value: EffectiveApplicationAuthorizationSettings) => {
    setSettings(value);
    if (!dirtySingle) setSingleInput(value.singleLimitSats);
    if (!dirtyCumulative) setCumulativeInput(value.cumulativeLimitSats);
    setFollowGlobal(current => nextFollowGlobal(
      value.settings.singleLimitOverrideSats === null && value.settings.cumulativeLimitOverrideSats === null,
      dirtyFollowGlobal,
      current,
    ));
    if (!dirtyData) setDataChoice(value.settings.autoApproveDataPublicationOverride === null ? "follow" : value.settings.autoApproveDataPublicationOverride ? "on" : "off");
  };
  useEffect(() => {
    if (busy) return;
    let active = true;
    void Promise.all([
      host.authorizationSettings(applicationKey),
      host.globalBudget().catch(() => undefined),
    ]).then(([value, global]) => {
      if (!active) return;
      applySettings(value);
      if (global) setGlobalBudget(global);
    }, () => { if (active) setError(translate("connect.details.permissionsFailed")); });
    return () => { active = false; };
    // snapshot 变化（全局设置订阅推送）时刷新生效值；已编辑字段不覆盖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, applicationKey, snapshot, busy, dirtySingle, dirtyCumulative, dirtyFollowGlobal, dirtyData]);
  const connections = snapshot.connections.filter(connection => connection.applicationKey === applicationKey);
  const formatTime = (at: number) => new Date(at).toLocaleString(language());
  const formatClock = (at: number) => new Date(at).toLocaleTimeString(language());
  const [sessionLimit, setSessionLimit] = useState(20);
  const [operationLimits, setOperationLimits] = useState<Record<string, number>>({});
  const revision = snapshot.activityRevisions?.[applicationKey] ?? 0;
  const operationLimit = expandedSessionId ? operationLimits[expandedSessionId] ?? 50 : 50;
  // 只有标量修订号变化才触发刷新。每次展开、翻页或刷新都使上一次查询失效。
  useEffect(() => {
    if (tab !== "sessions") return;
    let active = true;
    setSessionsLoading(true);
    void readActivityRange(sessionLimit, (cursor, limit) =>
      host.listActivitySessions(applicationKey, cursor, limit), () => active)
      .then(page => { if (active) setSessionPage(page); })
      .catch(() => { if (active) setError(translate("connect.activity.loadFailed")); })
      .finally(() => { if (active) setSessionsLoading(false); });
    return () => { active = false; };
  }, [tab, applicationKey, host, sessionLimit, revision]);

  useEffect(() => {
    if (tab !== "sessions" || !expandedSessionId) return;
    let active = true;
    void readActivityRange(operationLimit, (cursor, limit) =>
      host.listActivityOperations(applicationKey, expandedSessionId, cursor, limit), () => active)
      .then(page => { if (active) setOperationsBySession({ [expandedSessionId]: page }); })
      .catch(() => { if (active) setError(translate("connect.activity.loadFailed")); });
    return () => { active = false; };
  }, [tab, applicationKey, host, expandedSessionId, operationLimit, revision]);

  useEffect(() => {
    if (tab !== "sessions" || !expandedOperationId) return;
    let active = true;
    void host.getActivityOperation(applicationKey, expandedOperationId)
      .then(detail => { if (active && detail) setOperationDetails({ [expandedOperationId]: detail }); })
      .catch(() => { if (active) setError(translate("connect.activity.loadFailed")); });
    return () => { active = false; };
  }, [tab, applicationKey, host, expandedOperationId, revision]);
  const sessionStatusText = (session: ApplicationActivitySessionSummary) =>
    session.status === "connected" || session.status === "establishing"
      ? translate("connect.details.currentSession")
      : translate(`connect.activity.status.${session.status}`);
  const operationOutcomeText = (operation: ApplicationActivityOperationRecord) => {
    if (!operation.outcome) return translate("connect.activity.outcome.pending");
    return translate(`connect.activity.outcome.${operation.outcome}`);
  };
  const payloadRefsOf = (value: unknown, found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
    if (Array.isArray(value)) { value.forEach(item => payloadRefsOf(item, found)); return found; }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.$payload === "number") { found.push(record); return found; }
      Object.values(record).forEach(item => payloadRefsOf(item, found));
    }
    return found;
  };
  const remaining = settings && SATS.test(settings.cumulativeLimitSats) && SATS.test(settings.settings.cumulativeUsedSats)
    ? (BigInt(settings.cumulativeLimitSats) > BigInt(settings.settings.cumulativeUsedSats)
      ? (BigInt(settings.cumulativeLimitSats) - BigInt(settings.settings.cumulativeUsedSats)).toString()
      : "0")
    : "0";
  const saveLimits = async () => {
    if (!followGlobal) {
      if (dirtySingle && !SATS.test(singleInput)) { setError(translate("connect.details.invalidAmount")); return; }
      if (dirtyCumulative && !SATS.test(cumulativeInput)) { setError(translate("connect.details.invalidAmount")); return; }
    }
    setBusy(true); setError(undefined);
    try {
      const patch = followGlobal
        ? { singleLimitSats: null, cumulativeLimitSats: null }
        : {
            ...(dirtySingle ? { singleLimitSats: singleInput } : {}),
            ...(dirtyCumulative ? { cumulativeLimitSats: cumulativeInput } : {}),
          };
      const saved = await host.updateAuthorizationSettings(applicationKey, patch);
      setDirtySingle(false); setDirtyCumulative(false); setDirtyFollowGlobal(false);
      setSettings(saved);
      setSingleInput(saved.singleLimitSats);
      setCumulativeInput(saved.cumulativeLimitSats);
      setFollowGlobal(saved.settings.singleLimitOverrideSats === null && saved.settings.cumulativeLimitOverrideSats === null);
    } catch { setError(translate("connect.display.saveFailed")); }
    finally { setBusy(false); }
  };
  const saveDataPublication = async () => {
    setBusy(true); setError(undefined);
    try {
      const saved = await host.updateAuthorizationSettings(applicationKey, {
        autoApproveDataPublication: dataChoice === "follow" ? null : dataChoice === "on",
      });
      setSettings(saved);
      setDirtyData(false);
    } catch { setError(translate("connect.display.saveFailed")); }
    finally { setBusy(false); }
  };
  const permanentEnabled = settings?.settings.permanentIntentSignEnabled ?? false;
  return <div className="app-details" data-testid="app-details">
    <div className="app-details__tabs" role="group" aria-label={translate("connect.details.sections")}>
      {(["settings", "sessions"] as const).map((value) => <Button key={value} variant="ghost" aria-pressed={tab === value} onClick={() => setTab(value)}>{translate(`connect.details.tabs.${value}`)}</Button>)}
    </div>
    {(!snapshot.historyAvailable || snapshot.error) && <p role="alert">{translate("connect.details.historyUnavailable")}</p>}
    {error && <p role="alert">{error}</p>}
    {tab === "settings" && <>
      <p className="apps-muted">{translate("connect.details.preferences")}</p>
      <section aria-label={translate("connect.details.budgetTitle")}>
        <h3>{translate("connect.details.budgetTitle")}</h3>
        {settings === undefined ? <p className="apps-muted">{translate("connect.details.loading")}</p> : <>
          <div className="app-details__row"><span>{translate("connect.details.used")}</span><strong>{settings.settings.cumulativeUsedSats} sat</strong></div>
          <div className="app-details__row"><span>{translate("connect.details.remaining")}</span><strong>{remaining} sat</strong></div>
          <label className="app-details__field">
            <input type="checkbox" checked={followGlobal} disabled={busy} onChange={event => { setFollowGlobal(event.target.checked); setDirtyFollowGlobal(true); }} />
            {translate("connect.details.followGlobal")}
          </label>
          <label className="app-details__field">{translate("connect.details.singleLimit")}
            <input inputMode="numeric" value={followGlobal ? (globalBudget?.singleLimitSats ?? settings.singleLimitSats) : singleInput} disabled={busy || followGlobal} onChange={event => { setSingleInput(event.target.value); setDirtySingle(true); }} />
            <span className="apps-muted">{settings.singleLimitSource === "override" ? translate("connect.details.limitSourceOverride") : translate("connect.details.limitSourceGlobal")}</span>
          </label>
          <label className="app-details__field">{translate("connect.details.cumulativeLimit")}
            <input inputMode="numeric" value={followGlobal ? (globalBudget?.cumulativeLimitSats ?? settings.cumulativeLimitSats) : cumulativeInput} disabled={busy || followGlobal} onChange={event => { setCumulativeInput(event.target.value); setDirtyCumulative(true); }} />
            <span className="apps-muted">{settings.cumulativeLimitSource === "override" ? translate("connect.details.limitSourceOverride") : translate("connect.details.limitSourceGlobal")}</span>
          </label>
          <div className="app-details__row">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveLimits()}>{translate("connect.details.saveLimits")}</Button>
            {confirmReset ? <>
              <span>{translate("connect.details.resetConfirm")}</span>
              <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
                setBusy(true); setError(undefined);
                try { setSettings(await host.resetAuthorizationCumulative(applicationKey)); setConfirmReset(false); }
                catch { setError(translate("connect.display.saveFailed")); }
                finally { setBusy(false); }
              }}>{translate("connect.details.resetCumulative")}</Button>
            </> : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmReset(true)}>{translate("connect.details.resetCumulative")}</Button>}
          </div>
        </>}
      </section>
      <section aria-label={translate("connect.details.dataPublication")}>
        <h3>{translate("connect.details.dataPublication")}</h3>
        <p className="apps-muted">{translate("connect.details.dataPublicationNote")}</p>
        {settings === undefined ? <p className="apps-muted">{translate("connect.details.loading")}</p> : <>
          <Select label={translate("connect.details.dataPublication")} value={dataChoice} disabled={busy} onChange={event => { setDataChoice(event.currentTarget.value as "follow" | "on" | "off"); setDirtyData(true); }} options={[
            { value: "follow", label: translate("connect.details.dataFollowGlobal") },
            { value: "on", label: translate("connect.details.dataOn") },
            { value: "off", label: translate("connect.details.dataOff") },
          ]} />
          <div className="app-details__row">
            <span>{settings.autoApproveDataPublication ? translate("connect.details.dataEffectiveOn") : translate("connect.details.dataEffectiveOff")}</span>
            <span className="apps-muted">{settings.autoApproveDataPublicationSource === "override" ? translate("connect.details.limitSourceOverride") : translate("connect.details.limitSourceGlobal")}</span>
            <Button size="sm" variant="secondary" disabled={busy || !dirtyData} onClick={() => void saveDataPublication()}>{translate("connect.details.saveDataPublication")}</Button>
          </div>
        </>}
      </section>
      <section aria-label={translate("connect.details.permanentIntent")}>
        <div className="app-details__row">
          <div><strong>{translate("connect.details.permanentIntent")}</strong><p className="apps-muted">{translate("connect.details.permanentIntentWarning")}</p></div>
          <span>{settings === undefined ? translate("connect.details.loading") : permanentEnabled ? translate("connect.details.allow") : translate("connect.details.ask")}</span>
          {permanentEnabled && <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
            setBusy(true); setError(undefined);
            try { setSettings(await host.updateAuthorizationSettings(applicationKey, { permanentIntentSignEnabled: false })); }
            catch { setError(translate("connect.display.saveFailed")); }
            finally { setBusy(false); }
          }}>{translate("connect.details.turnOff")}</Button>}
          {settings && !permanentEnabled && <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
            setBusy(true); setError(undefined);
            try { setSettings(await host.updateAuthorizationSettings(applicationKey, { permanentIntentSignEnabled: true })); }
            catch { setError(translate("connect.display.saveFailed")); }
            finally { setBusy(false); }
          }}>{translate("connect.details.turnOn")}</Button>}
        </div>
      </section>
      <p className="apps-muted">{translate("connect.details.permanent")}</p>
    </>}
    {tab === "sessions" && <>
      {connections.some(connection => !connection.closedAt) && <Button variant="secondary" disabled={busy} onClick={async () => {
        setBusy(true); setError(undefined);
        try { await host.disconnect(applicationKey); } catch { setError(translate("connect.details.disconnectFailed")); } finally { setBusy(false); }
      }}>{translate("connect.details.disconnect")}</Button>}
      {connections.filter(connection => !connection.closedAt).map(connection => <div className="app-details__row" key={connection.id}>
        <div><strong>{translate("connect.details.currentSession")}</strong><p className="apps-muted">{translate("connect.details.sessionStarted", { date: formatTime(connection.createdAt) })}</p></div>
        <Button variant="ghost" onClick={() => { try { host.focus(connection.id); } catch { setError(translate("connect.details.appClosed")); } }}>{translate("connect.details.focus")}</Button>
      </div>)}
      {sessionsLoading && !sessionPage.items.length && <p className="apps-muted">{translate("connect.activity.loading")}</p>}
      {sessionPage.items.map(session => {
        const expanded = expandedSessionId === session.id;
        const operations = operationsBySession[session.id];
        const range = session.endedAt
          ? `${formatTime(session.startedAt)} — ${formatClock(session.endedAt)}`
          : `${formatTime(session.startedAt)} — ${translate("connect.activity.status.connected")}`;
        return <div className="app-details__session" data-session-id={session.id} key={session.id}>
          <div className="app-details__row">
            <div>
              <strong>{sessionStatusText(session)}</strong>
              <p className="apps-muted">{range}
                {` · ${translate("connect.activity.operationCount", { count: session.operationCount })}`}
                {session.signCount > 0 ? ` · ${translate("connect.activity.signCount", { count: session.signCount })}` : ""}
                {session.spendSats !== "0" ? ` · ${translate("connect.activity.spend", { amount: session.spendSats })}` : ""}
                {session.pendingSats && session.pendingSats !== "0" ? ` · ${translate("connect.activity.pendingSpend", { amount: session.pendingSats })}` : ""}
                {session.endReason ? ` · ${translate(`connect.activity.endReason.${session.endReason}`)}` : ""}
              </p>
            </div>
            <Button variant="ghost" aria-expanded={expanded} onClick={() => {
              setExpandedOperationId(undefined);
              setExpandedSessionId(expanded ? undefined : session.id);
            }}>{translate(expanded ? "connect.activity.collapse" : "connect.activity.expand")}</Button>
          </div>
          {expanded && <>
            {!operations && <p className="apps-muted">{translate("connect.activity.loading")}</p>}
            {operations?.items.map(operation => {
              const detail = operationDetails[operation.id];
              const duration = operation.finishedAt ? operation.finishedAt - operation.receivedAt : undefined;
              const refs = detail ? [...payloadRefsOf(detail.requestMessage), ...payloadRefsOf(detail.resultMessage), ...payloadRefsOf(detail.eventMessage)] : [];
              const basis = (operation.facts?.authorization as { basis?: string } | undefined)?.basis;
              return <div className="app-details__operation" data-method={operation.method} data-outcome={operation.outcome} key={operation.id}>
                <Button variant="ghost" aria-expanded={expandedOperationId === operation.id} onClick={() => setExpandedOperationId(expandedOperationId === operation.id ? undefined : operation.id)}>
                  <span>{formatClock(operation.receivedAt)}</span>{" "}
                  <span>{operation.method ? operationText(translate, operation.method as ProtocolMethod) : operation.kind}</span>{" "}
                  <span>{operationOutcomeText(operation)}</span>
                  {typeof operation.facts?.paymentTotalSats === "string" ? ` · -${operation.facts.paymentTotalSats} sat` : ""}
                  {typeof operation.facts?.paymentPendingSats === "string" ? ` · ${translate("connect.activity.pendingSpend", { amount: operation.facts.paymentPendingSats })}` : ""}
                </Button>
                {expandedOperationId === operation.id && (detail ? <div className="app-details__operation-detail">
                  <dl>
                    <dt>{translate("connect.activity.detailOutcome")}</dt><dd>{operationOutcomeText(detail)}</dd>
                    {basis && <><dt>{translate("connect.activity.detailAuthorization")}</dt><dd>{basis}</dd></>}
                    {typeof detail.facts?.paymentTotalSats === "string" && <><dt>{translate("connect.activity.detailSpend")}</dt><dd>{detail.facts.paymentTotalSats} sat</dd></>}
                    {duration !== undefined && <><dt>{translate("connect.activity.detailDuration")}</dt><dd>{translate("connect.activity.duration", { ms: duration })}</dd></>}
                  </dl>
                  {detail.facts && <details><summary>{translate("connect.activity.detailFacts")}</summary><pre>{JSON.stringify(detail.facts, null, 2)}</pre></details>}
                  {detail.requestMessage && <details><summary>{translate("connect.activity.detailRequest")}</summary><pre>{JSON.stringify(detail.requestMessage, null, 2)}</pre></details>}
                  {detail.resultMessage && <details><summary>{translate("connect.activity.detailResult")}</summary><pre>{JSON.stringify(detail.resultMessage, null, 2)}</pre></details>}
                  {detail.eventMessage && <details><summary>{translate("connect.activity.detailEvent")}</summary><pre>{JSON.stringify(detail.eventMessage, null, 2)}</pre></details>}
                  {refs.length > 0 && <details><summary>{translate("connect.activity.detailPayloads")}</summary><pre>{JSON.stringify(refs, null, 2)}</pre></details>}
                </div> : <p className="apps-muted">{translate("connect.activity.loading")}</p>)}
              </div>;
            })}
            {operations && !operations.items.length && <p className="apps-muted">{translate("connect.activity.noOperations")}</p>}
            {operations?.nextCursor && <Button variant="ghost" disabled={busy} onClick={() => setOperationLimits(current => ({ ...current, [session.id]: operationLimit + 50 }))}>{translate("connect.activity.more")}</Button>}
          </>}
        </div>;
      })}
      {!sessionsLoading && !sessionPage.items.length && !connections.length && <p className="apps-muted">{translate("connect.details.noSessions")}</p>}
      {sessionPage.nextCursor && <Button variant="ghost" disabled={sessionsLoading} onClick={() => setSessionLimit(current => current + 20)}>{translate("connect.activity.more")}</Button>}
    </>}
  </div>;
}
