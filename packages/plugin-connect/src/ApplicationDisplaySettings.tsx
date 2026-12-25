import { useAppsModel } from "./useAppsModel.js";
import { useEffect, useState } from "react";
import { usePluginI18n } from "@keymaster/runtime";
import { type ApplicationOpenMode } from "@keymaster/contracts";
import { useApplicationReminders } from "./applicationReminders.js";
import { Button, PageHeader, Select } from "@keymaster/ui";

/** 钱包统一的打开方式；落盘成功后才更新界面，不迁移已打开应用。 */
export function ApplicationDisplaySettings() {
  const { controller: reminders, sound, notification } = useApplicationReminders();
  const { host, entries, applications } = useAppsModel();
  const { t } = usePluginI18n();

  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>();
  const [error, setError] = useState("");
  const [budgetReady, setBudgetReady] = useState(false);
  const [budgetBusy, setBudgetBusy] = useState(false);
  const [budgetError, setBudgetError] = useState("");
  const [budgetSingle, setBudgetSingle] = useState("");
  const [budgetCumulative, setBudgetCumulative] = useState("");
  const [budgetDirtySingle, setBudgetDirtySingle] = useState(false);
  const [budgetDirtyCumulative, setBudgetDirtyCumulative] = useState(false);
  const [budgetSources, setBudgetSources] = useState<{ single: boolean; cumulative: boolean; dataPublication: boolean }>({ single: false, cumulative: false, dataPublication: false });
  const [budgetDataPublication, setBudgetDataPublication] = useState(false);
  const [budgetDirtyDataPublication, setBudgetDirtyDataPublication] = useState(false);
  const budgetDisabled = !budgetReady || budgetBusy;
  useEffect(() => {
    if (budgetBusy) return;
    let active = true;
    void host.globalBudget().then(value => {
      if (!active) return;
      setBudgetReady(true);
      if (!budgetDirtySingle) setBudgetSingle(value.singleLimitSats);
      if (!budgetDirtyCumulative) setBudgetCumulative(value.cumulativeLimitSats);
      if (!budgetDirtyDataPublication) setBudgetDataPublication(value.autoApproveDataPublication);
      setBudgetSources({ single: value.singleHasOverride, cumulative: value.cumulativeHasOverride, dataPublication: value.dataPublicationHasOverride });
    }, () => { if (active) setBudgetError(t("connect.display.loadFailed")); });
    return () => { active = false; };
    // 开始编辑或保存时废弃在途读取，避免旧结果覆盖刚输入的额度或开关。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, applications, budgetBusy, budgetDirtySingle, budgetDirtyCumulative, budgetDirtyDataPublication]);
  const SATS = /^(0|[1-9][0-9]*)$/u;
  async function saveBudget() {
    if (budgetDisabled) return;
    if ((budgetDirtySingle && !SATS.test(budgetSingle)) || (budgetDirtyCumulative && !SATS.test(budgetCumulative))) {
      setBudgetError(t("connect.details.invalidAmount"));
      return;
    }
    setBudgetBusy(true); setBudgetError("");
    try {
      const saved = await host.updateGlobalBudget({
        ...(budgetDirtySingle ? { singleLimitSats: budgetSingle } : {}),
        ...(budgetDirtyCumulative ? { cumulativeLimitSats: budgetCumulative } : {}),
        ...(budgetDirtyDataPublication ? { autoApproveDataPublication: budgetDataPublication } : {}),
      });
      setBudgetSingle(saved.singleLimitSats);
      setBudgetCumulative(saved.cumulativeLimitSats);
      setBudgetDataPublication(saved.autoApproveDataPublication);
      setBudgetSources({ single: saved.singleHasOverride, cumulative: saved.cumulativeHasOverride, dataPublication: saved.dataPublicationHasOverride });
      setBudgetDirtySingle(false); setBudgetDirtyCumulative(false); setBudgetDirtyDataPublication(false);
    } catch (failure) { setBudgetError(failure instanceof Error ? failure.message : t("connect.display.saveFailed")); }
    finally { setBudgetBusy(false); }
  }
  async function resetBudget() {
    if (budgetDisabled) return;
    setBudgetBusy(true); setBudgetError("");
    try {
      const saved = await host.resetGlobalBudget();
      setBudgetSingle(saved.singleLimitSats);
      setBudgetCumulative(saved.cumulativeLimitSats);
      setBudgetDataPublication(saved.autoApproveDataPublication);
      setBudgetSources({ single: saved.singleHasOverride, cumulative: saved.cumulativeHasOverride, dataPublication: saved.dataPublicationHasOverride });
      setBudgetDirtySingle(false); setBudgetDirtyCumulative(false); setBudgetDirtyDataPublication(false);
    } catch (failure) { setBudgetError(failure instanceof Error ? failure.message : t("connect.display.saveFailed")); }
    finally { setBudgetBusy(false); }
  }
  // useAppsModel 已订阅 host，保存和重置都在落盘后通知它。
  let mode: ApplicationOpenMode | undefined;
  let loadError = "";
  try { mode = host.applicationOpenMode(); }
  catch (failure) { loadError = failure instanceof Error ? failure.message : t("connect.display.loadFailed"); }
  async function save(next: ApplicationOpenMode) {
    if (busy || next === mode) return;
    setBusy(true); setError("");
    try { await host.setApplicationOpenMode(next); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t("connect.display.saveFailed")); }
    finally { setBusy(false); }
  }
  return <div className="application-display-settings">
    <PageHeader title={t("connect.applicationDisplay.title", { defaultValue: "Application settings" })} description={t("connect.applicationDisplay.description", { defaultValue: "Manage application opening, reminder sounds and system notifications." })}/>
    <div className="application-display-settings__groups">
    <section className="application-display-settings__group" aria-labelledby="app-display-opening-title">
      <h2 id="app-display-opening-title">{t("connect.applicationDisplay.opening", { defaultValue: "Application opening" })}</h2>
    <Select label={t("connect.applicationDisplay.mode", { defaultValue: "Open applications in" })} value={mode ?? "iframe"} disabled={busy || mode === undefined} onChange={event => void save(event.currentTarget.value as ApplicationOpenMode)} options={[
      { value: "iframe", label: t("connect.applicationDisplay.iframe", { defaultValue: "Embedded iframe (default)" }) },
      { value: "popup", label: t("connect.applicationDisplay.popup", { defaultValue: "New window" }) },
    ]}/>
    <p>{t("connect.applicationDisplay.note", { defaultValue: "Only applies to applications opened next. Existing applications stay where they are. Apps can still open the wallet directly." })}</p>
    </section>
    <section className="application-display-settings__group" aria-labelledby="app-display-sound-title">
      <h2 id="app-display-sound-title">{t("connect.display.sound")}</h2>
    <Button type="button" variant="secondary" onClick={() => void reminders.enableSound()}>{sound === "off" ? t("connect.display.previewEnable") : sound === "failed" ? t("connect.display.soundRetry") : t("connect.display.preview")}</Button>
    <p role="status">{sound === "off" ? t("connect.display.soundOff") : sound === "failed" ? t("connect.display.soundFailed") : t("connect.display.soundEnabled")}</p>
    </section>
    <section className="application-display-settings__group" aria-labelledby="app-display-notifications-title">
      <h2 id="app-display-notifications-title">{t("connect.display.notifications")}</h2>
    <Button type="button" variant="secondary" onClick={() => void reminders.enableNotifications()}>{t("connect.display.notificationsEnable")}</Button>
    <p role="status">{t("connect.display.notificationStatus", { status: t(`connect.display.notification.${notification}`) })}</p>
    <p>{t("connect.display.browserLimits")}</p>
    </section>
    <section className="application-display-settings__group" aria-labelledby="app-display-budget-title">
      <h2 id="app-display-budget-title">{t("connect.globalBudget.title")}</h2>
      <p>{t("connect.globalBudget.note")}</p>
      <label className="app-details__field">{t("connect.details.singleLimit")}
        <input inputMode="numeric" value={budgetSingle} disabled={budgetDisabled} onChange={event => { setBudgetSingle(event.target.value); setBudgetDirtySingle(true); }} />
        <span className="apps-muted">{budgetSources.single ? t("connect.details.limitSourceOverride") : t("connect.details.limitSourceGlobal")}</span>
      </label>
      <label className="app-details__field">{t("connect.details.cumulativeLimit")}
        <input inputMode="numeric" value={budgetCumulative} disabled={budgetDisabled} onChange={event => { setBudgetCumulative(event.target.value); setBudgetDirtyCumulative(true); }} />
        <span className="apps-muted">{budgetSources.cumulative ? t("connect.details.limitSourceOverride") : t("connect.details.limitSourceGlobal")}</span>
      </label>
      <label className="app-details__field">
        <input type="checkbox" checked={budgetDataPublication} disabled={budgetDisabled} onChange={event => { setBudgetDataPublication(event.target.checked); setBudgetDirtyDataPublication(true); }} />
        {t("connect.globalBudget.dataPublication")}
        <span className="apps-muted">{budgetSources.dataPublication ? t("connect.details.limitSourceOverride") : t("connect.details.limitSourceGlobal")}</span>
      </label>
      <p>{t("connect.globalBudget.dataPublicationNote")}</p>
      {budgetError && <p role="alert">{budgetError}</p>}
      <div className="app-details__row">
        <Button type="button" variant="secondary" disabled={budgetDisabled} onClick={() => void saveBudget()}>{t("connect.details.saveLimits")}</Button>
        <Button type="button" variant="ghost" disabled={budgetDisabled} onClick={() => void resetBudget()}>{t("connect.globalBudget.resetDefaults")}</Button>
      </div>
    </section>
    <section className="application-display-settings__group" aria-labelledby="app-display-manage-title">
      <h2 id="app-display-manage-title">{t("connect.display.manage")}</h2>
    <p>{t("connect.display.removeHelp")}</p>
    {entries.filter(app => app.type !== "builtin" && app.appPublicKeyHex).map(app => <div className="app-details__row" key={app.id}>
      <span>{app.name || t("connect.display.unnamed")}</span>
      {confirmDeleteId === app.id ? <>
        <span role="alert">{t("connect.launcher.deleteConfirm")}</span>
        <Button type="button" variant="secondary" disabled={busy} onClick={async () => {
          setBusy(true); setError("");
          try { await host.deleteApp?.(app.id); setConfirmDeleteId(undefined); }
          catch { setError(t("connect.display.deleteFailed")); }
          finally { setBusy(false); }
        }}>{t("connect.launcher.deleteConfirmAction")}</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirmDeleteId(undefined)}>{t("connect.launcher.deleteCancel")}</Button>
      </> : <Button type="button" variant="secondary" disabled={busy} onClick={() => setConfirmDeleteId(app.id)}>{t("connect.display.delete")}</Button>}
    </div>)}
    {(error || loadError) && <p role="alert">{error || loadError}</p>}
    </section>
    </div>
  </div>;
}
