import { operationText } from "./applicationText.js";
import { AppLink, navigateTo, useCurrentPath, usePluginI18n } from "@keymaster/runtime";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, Select } from "@keymaster/ui";
import { traceDev } from "@keymaster/contracts";
import type { ApplicationActivityOperationRecord, EffectiveApplicationAuthorizationSettings, ApplicationConnections, ApplicationConnectionsSnapshot, GlobalPaymentBudgetSettings, ProtocolMethod } from "@keymaster/contracts";
import { nextFollowGlobal } from "./applicationPermissions.js";
import { pageNumber, useActivityPage } from "./useActivityPage.js";
import { useConnectApps } from "./AppContext.js";
import { focusWithFeedback } from "./messageFeedback.js";

const SATS = /^(0|[1-9][0-9]*)$/u;

/** 设置以应用公钥为主体，离线及无会话时仍可读取和修改。 */
export function AppDetails({ applicationKey, host, snapshot }: { applicationKey: string; host: ApplicationConnections; snapshot: ApplicationConnectionsSnapshot }) {
  const { t: translate, language } = usePluginI18n();
  const { message } = useConnectApps();
  const path = useCurrentPath();
  const params = new URLSearchParams(window.location.search);
  const tab = params.get("tab") === "sessions" ? "sessions" : "settings";
  const sessionId = tab === "sessions" ? params.get("session") : null;
  const page = pageNumber(params.get("page"));
  const authPage = pageNumber(params.get("authPage"));
  const tabs = useRef<HTMLDivElement>(null);
  const lastPage = useRef(page);
  const positions = useRef(new Map<number, number>());
  const activityPath = (number: number, id?: string, auth = 1) => {
    const query = new URLSearchParams({ tab: "sessions", page: String(number) });
    if (id) {
      query.set("session", id);
      if (auth > 1) query.set("authPage", String(auth));
    }
    return path + "?" + query;
  };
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
  // 失败按归属分流：设置读取留设置区分、报文加载留会话区、金额校验
  // 归对应输入框；保存等操作失败走全局消息，不再共用一个 error。
  const [settingsError, setSettingsError] = useState(false);
  const [settingsAttempt, retrySettings] = useState(0);
  const [operationError, setOperationError] = useState<string>();
  const [operationAttempt, retryOperation] = useState(0);
  const [singleError, setSingleError] = useState<string>();
  const [cumulativeError, setCumulativeError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const reportSaveFailure = (error: unknown) => {
    traceDev("connect.apps", "settings.save.failed", () => ({ error }));
    message.show(translate("connect.details.saveFailedTitle"), translate("connect.display.saveFailed"));
  };
  // 会话记录三级钻取：会话列表 → 操作列表（摘要）→ 单操作详情（按需读取完整报文）。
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
    setSettingsError(false);
    void Promise.all([
      host.authorizationSettings(applicationKey),
      host.globalBudget().catch(() => undefined),
    ]).then(([value, global]) => {
      if (!active) return;
      applySettings(value);
      if (global) setGlobalBudget(global);
    }, error => {
      if (!active) return;
      traceDev("connect.apps", "settings.read.failed", () => ({ error }));
      setSettingsError(true);
    });
    return () => { active = false; };
    // snapshot 变化（全局设置订阅推送）时刷新生效值；已编辑字段不覆盖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, applicationKey, snapshot, busy, dirtySingle, dirtyCumulative, dirtyFollowGlobal, dirtyData, settingsAttempt]);
  const connections = snapshot.connections.filter(connection => connection.applicationKey === applicationKey);
  const formatTime = (at: number) => new Date(at).toLocaleString(language());
  const formatClock = (at: number) => new Date(at).toLocaleTimeString(language());
  const revision = snapshot.activityRevisions?.[applicationKey] ?? 0;
  const readSessions = useCallback((cursor?: string) =>
    host.listActivitySessions(applicationKey, cursor, 20), [host, applicationKey]);
  const readOperations = useCallback((cursor?: string) =>
    host.listActivityOperations(applicationKey, sessionId!, cursor, 20), [host, applicationKey, sessionId]);
  const sessions = useActivityPage(readSessions, revision, page, tab === "sessions" && !sessionId);
  const authorizations = useActivityPage(readOperations, revision, authPage, !!sessionId);
  const current = sessionId ? authorizations : sessions;
  const operations = authorizations?.page;
  const number = sessionId ? authPage : page;
  const changePage = (next: number) => navigateTo(sessionId ? activityPath(page, sessionId, next) : activityPath(next));

  useLayoutEffect(() => {
    setExpandedOperationId(undefined);
    const bar = tabs.current;
    if (!bar || tab !== "sessions") return;
    lastPage.current = page;
    if (!current?.page) return;
    let container = bar.parentElement;
    while (container && !/auto|scroll/.test(getComputedStyle(container).overflowY)) container = container.parentElement;
    const scroller = container ?? document.documentElement;
    const target = container ?? window;
    const top = positions.current.get(page);
    if (sessionId || top === undefined) bar.scrollIntoView({ block: "nearest" });
    else scroller.scrollTop = top;
    if (sessionId) return;
    const remember = () => positions.current.set(page, scroller.scrollTop);
    remember();
    target.addEventListener("scroll", remember);
    return () => target.removeEventListener("scroll", remember);
  }, [tab, page, sessionId, authPage, !!current?.page]);

  useEffect(() => {
    setOperationError(undefined);
    if (tab !== "sessions" || !expandedOperationId) return;
    let active = true;
    void host.getActivityOperation(applicationKey, expandedOperationId)
      .then(detail => {
        if (!active) return;
        if (detail) setOperationDetails({ [expandedOperationId]: detail });
        else setOperationError(expandedOperationId);
      })
      .catch(error => {
        if (!active) return;
        traceDev("connect.apps", "operation.read.failed", () => ({ error }));
        setOperationError(expandedOperationId);
      });
    return () => { active = false; };
  }, [tab, applicationKey, host, expandedOperationId, revision, operationAttempt]);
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
      if (dirtySingle && !SATS.test(singleInput)) { setSingleError(translate("connect.details.invalidAmount")); return; }
      if (dirtyCumulative && !SATS.test(cumulativeInput)) { setCumulativeError(translate("connect.details.invalidAmount")); return; }
    }
    setBusy(true); setSingleError(undefined); setCumulativeError(undefined);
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
      message.show(translate("connect.details.limitsSaved"));
    } catch (error) { reportSaveFailure(error); }
    finally { setBusy(false); }
  };
  const saveDataPublication = async () => {
    setBusy(true);
    try {
      const saved = await host.updateAuthorizationSettings(applicationKey, {
        autoApproveDataPublication: dataChoice === "follow" ? null : dataChoice === "on",
      });
      setSettings(saved);
      setDirtyData(false);
      message.show(translate("connect.details.dataPublicationSaved"));
    } catch (error) { reportSaveFailure(error); }
    finally { setBusy(false); }
  };
  const permanentEnabled = settings?.settings.permanentIntentSignEnabled ?? false;
  return <div className="app-details" data-testid="app-details">
    <div ref={tabs} className="app-details__tabs" role="group" aria-label={translate("connect.details.sections")}>
      {(["settings", "sessions"] as const).map((value) => <Button key={value} variant="ghost" aria-pressed={tab === value} onClick={() => {
        if (value !== tab) navigateTo(value === "settings" ? path : activityPath(lastPage.current));
      }}>{translate(`connect.details.tabs.${value}`)}</Button>)}
    </div>
    <div className="app-details__panel">
      {(!snapshot.historyAvailable || snapshot.error) && <p role="alert">{translate("connect.details.historyUnavailable")}</p>}
      {tab === "settings" && <>
        {settingsError && <div role="alert">
          <p>{translate("connect.details.permissionsFailed")}</p>
          <Button size="sm" variant="secondary" onClick={() => retrySettings(n => n + 1)}>{translate("connect.market.retry")}</Button>
        </div>}
        <p className="apps-muted">{translate("connect.details.preferences")}</p>
        <div className="app-details__settings">
          <section className="app-details__budget" aria-label={translate("connect.details.budgetTitle")}>
            <h3>{translate("connect.details.budgetTitle")}</h3>
            {settings === undefined ? settingsError ? null : <p className="apps-muted">{translate("connect.details.loading")}</p> : <>
              <div className="app-details__metrics">
                <div><span>{translate("connect.details.used")}</span><strong>{settings.settings.cumulativeUsedSats} sat</strong></div>
                <div><span>{translate("connect.details.remaining")}</span><strong>{remaining} sat</strong></div>
              </div>
              <label className="app-details__follow">
                <input type="checkbox" checked={followGlobal} disabled={busy} onChange={event => { setFollowGlobal(event.target.checked); setDirtyFollowGlobal(true); setSingleError(undefined); setCumulativeError(undefined); }} />
                {translate("connect.details.followGlobal")}
              </label>
              <label className="app-details__field">{translate("connect.details.singleLimit")}
                <input inputMode="numeric" value={followGlobal ? (globalBudget?.singleLimitSats ?? settings.singleLimitSats) : singleInput} disabled={busy || followGlobal} aria-invalid={singleError !== undefined} aria-describedby={singleError ? "app-details-single-limit-error" : "app-details-single-limit-source"} onChange={event => { setSingleInput(event.target.value); setDirtySingle(true); setSingleError(undefined); }} />
                <span className="apps-muted" id="app-details-single-limit-source">{settings.singleLimitSource === "override" ? translate("connect.details.limitSourceOverride") : translate("connect.details.limitSourceGlobal")}</span>
                {singleError && <span className="app-details__field-error" id="app-details-single-limit-error">{singleError}</span>}
              </label>
              <label className="app-details__field">{translate("connect.details.cumulativeLimit")}
                <input inputMode="numeric" value={followGlobal ? (globalBudget?.cumulativeLimitSats ?? settings.cumulativeLimitSats) : cumulativeInput} disabled={busy || followGlobal} aria-invalid={cumulativeError !== undefined} aria-describedby={cumulativeError ? "app-details-cumulative-limit-error" : "app-details-cumulative-limit-source"} onChange={event => { setCumulativeInput(event.target.value); setDirtyCumulative(true); setCumulativeError(undefined); }} />
                <span className="apps-muted" id="app-details-cumulative-limit-source">{settings.cumulativeLimitSource === "override" ? translate("connect.details.limitSourceOverride") : translate("connect.details.limitSourceGlobal")}</span>
                {cumulativeError && <span className="app-details__field-error" id="app-details-cumulative-limit-error">{cumulativeError}</span>}
              </label>
              <div className="app-details__row">
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void saveLimits()}>{translate("connect.details.saveLimits")}</Button>
                {confirmReset ? <>
                  <span>{translate("connect.details.resetConfirm")}</span>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
                    setBusy(true);
                    try {
                      setSettings(await host.resetAuthorizationCumulative(applicationKey)); setConfirmReset(false);
                      message.show(translate("connect.details.cumulativeReset"));
                    }
                    catch (error) { reportSaveFailure(error); }
                    finally { setBusy(false); }
                  }}>{translate("connect.details.resetCumulative")}</Button>
                </> : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmReset(true)}>{translate("connect.details.resetCumulative")}</Button>}
              </div>
            </>}
          </section>
          <section aria-label={translate("connect.details.dataPublication")}>
            <h3>{translate("connect.details.dataPublication")}</h3>
            <p className="apps-muted">{translate("connect.details.dataPublicationNote")}</p>
            {settings === undefined ? settingsError ? null : <p className="apps-muted">{translate("connect.details.loading")}</p> : <>
              <Select aria-label={translate("connect.details.dataPublication")} value={dataChoice} disabled={busy} onChange={event => { setDataChoice(event.currentTarget.value as "follow" | "on" | "off"); setDirtyData(true); }} options={[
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
            <h3>{translate("connect.details.permanentIntent")}</h3>
            <p className="apps-muted">{translate("connect.details.permanentIntentWarning")}</p>
            <div className="app-details__row">
              <span>{settings === undefined ? settingsError ? null : translate("connect.details.loading") : permanentEnabled ? translate("connect.details.allow") : translate("connect.details.ask")}</span>
              {permanentEnabled && <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
                setBusy(true);
                try {
                  setSettings(await host.updateAuthorizationSettings(applicationKey, { permanentIntentSignEnabled: false }));
                  message.show(translate("connect.details.intentDisabled"));
                }
                catch (error) { reportSaveFailure(error); }
                finally { setBusy(false); }
              }}>{translate("connect.details.turnOff")}</Button>}
              {settings && !permanentEnabled && <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
                setBusy(true);
                try {
                  setSettings(await host.updateAuthorizationSettings(applicationKey, { permanentIntentSignEnabled: true }));
                  message.show(translate("connect.details.intentEnabled"));
                }
                catch (error) { reportSaveFailure(error); }
                finally { setBusy(false); }
              }}>{translate("connect.details.turnOn")}</Button>}
            </div>
          </section>
        </div>
        <p className="apps-muted">{translate("connect.details.permanent")}</p>
      </>}
      {tab === "sessions" && <>
        {current?.failed && <p role="alert">{translate("connect.activity.loadFailed")}</p>}
        {!current && <p role="status" className="apps-muted">{translate("connect.activity.loading")}</p>}
        {!sessionId ? <>
          {connections.some(connection => !connection.closedAt) && <div className="app-details__live">
            {connections.filter(connection => !connection.closedAt).map(connection => <div className="app-details__row" key={connection.id}>
              <div><strong>{translate("connect.details.currentSession")}</strong><p className="apps-muted">{translate("connect.details.sessionStarted", { date: formatTime(connection.createdAt) })}</p></div>
              <Button variant="ghost" onClick={() => void focusWithFeedback(host, message, connection.id, translate)}>{translate("connect.details.focus")}</Button>
            </div>)}
            <Button variant="secondary" disabled={busy} onClick={async () => {
              setBusy(true);
              try {
                await host.disconnect(applicationKey);
                message.show(translate("connect.details.disconnected"));
              } catch (error) {
                traceDev("connect.apps", "disconnect.failed", () => ({ error }));
                message.show(translate("connect.details.disconnectFailed"));
              } finally { setBusy(false); }
            }}>{translate("connect.details.disconnect")}</Button>
          </div>}
          <div className="app-details__records">
            {sessions?.page?.items.map(session => {
              const range = session.endedAt
                ? `${formatTime(session.startedAt)} — ${formatClock(session.endedAt)}`
                : formatTime(session.startedAt);
              return <AppLink className="app-details__session" data-session-id={session.id} key={session.id} to={activityPath(page, session.id)}>
                <span className="app-details__session-info">
                  <strong>{range}</strong>
                  <span className="apps-muted">
                    {translate("connect.activity.operationCount", { count: session.operationCount })}
                    {session.signCount > 0 ? ` · ${translate("connect.activity.signCount", { count: session.signCount })}` : ""}
                    {session.spendSats !== "0" ? ` · ${translate("connect.activity.spend", { amount: session.spendSats })}` : ""}
                    {session.pendingSats && session.pendingSats !== "0" ? ` · ${translate("connect.activity.pendingSpend", { amount: session.pendingSats })}` : ""}
                    {session.endReason ? ` · ${translate(`connect.activity.endReason.${session.endReason}`)}` : ""}
                  </span>
                </span>
                <span className="app-details__status">{translate(`connect.activity.status.${session.status}`)}</span>
                <span aria-hidden="true">›</span>
              </AppLink>;
            })}
            {sessions?.page && !sessions.page.items.length && <p className="apps-muted">{translate("connect.details.noSessions")}</p>}
          </div>
        </> : <div className="app-details__authorizations">
          <nav className="app-details__breadcrumb" aria-label={translate("connect.details.sections")}>
            <AppLink to={activityPath(page)}>{translate("connect.details.tabs.sessions")}</AppLink>
            <span aria-hidden="true">›</span>
            <strong aria-current="page">{translate("connect.activity.authorizations")}</strong>
          </nav>
          {operations?.items.map(operation => {
            const detail = operationDetails[operation.id];
            const duration = operation.finishedAt ? operation.finishedAt - operation.receivedAt : undefined;
            const refs = detail ? [...payloadRefsOf(detail.requestMessage), ...payloadRefsOf(detail.resultMessage), ...payloadRefsOf(detail.eventMessage)] : [];
            const basis = (operation.facts?.authorization as { basis?: string } | undefined)?.basis;
            return <div className="app-details__operation" data-method={operation.method} data-outcome={operation.outcome} key={operation.id}>
              <button type="button" aria-expanded={expandedOperationId === operation.id} onClick={() => setExpandedOperationId(expandedOperationId === operation.id ? undefined : operation.id)}>
                <span>{formatClock(operation.receivedAt)}</span>{" "}
                <span>{operation.method ? operationText(translate, operation.method as ProtocolMethod) : operation.kind}</span>{" "}
                <span>{operationOutcomeText(operation)}</span>
                {typeof operation.facts?.paymentTotalSats === "string" ? ` · -${operation.facts.paymentTotalSats} sat` : ""}
                {typeof operation.facts?.paymentPendingSats === "string" ? ` · ${translate("connect.activity.pendingSpend", { amount: operation.facts.paymentPendingSats })}` : ""}
              </button>
              {expandedOperationId === operation.id && (operationError === operation.id ? <div role="alert">
                <p>{translate("connect.activity.loadFailed")}</p>
                <Button size="sm" variant="secondary" onClick={() => retryOperation(n => n + 1)}>{translate("connect.market.retry")}</Button>
              </div> : detail ? <div className="app-details__operation-detail">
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
        </div>}
        {current?.page && (number > 1 || current.page.nextCursor) && <nav className="app-details__pager" aria-label={translate("connect.activity.pagination")}>
          <Button variant="secondary" disabled={number === 1} onClick={() => changePage(number - 1)}>{translate("connect.activity.previous")}</Button>
          <span aria-live="polite">{translate("connect.activity.page", { number })}</span>
          <Button variant="secondary" disabled={!current.page.nextCursor} onClick={() => changePage(number + 1)}>{translate("connect.activity.next")}</Button>
        </nav>}
      </>}
    </div>
  </div>;
}
