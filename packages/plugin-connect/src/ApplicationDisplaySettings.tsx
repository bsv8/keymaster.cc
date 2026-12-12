import { useAppsModel } from "./useAppsModel.js";
import { useConnectApps } from "./AppContext.js";
import { useEffect, useState } from "react";
import { usePluginI18n } from "@keymaster/runtime";
import { type ApplicationOpenMode } from "@keymaster/contracts";
import { useApplicationReminders } from "./applicationReminders.js";
import { PageHeader, Select } from "@keymaster/ui";

/** 钱包统一的打开方式；落盘成功后才更新界面，不迁移已打开应用。 */
export function ApplicationDisplaySettings() {
  const { controller: reminders, sound, notification } = useApplicationReminders();
  const { host } = useConnectApps();
  const { directory, entries } = useAppsModel();
  const { t } = usePluginI18n();
  const [mode, setMode] = useState<ApplicationOpenMode>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const read = () => { try { setMode(host.applicationOpenMode()); } catch (failure) { setError(failure instanceof Error ? failure.message : t("connect.display.loadFailed")); } };
    read();
    return host.subscribe(read);
  }, [host]);
  async function save(next: ApplicationOpenMode) {
    if (busy || next === mode) return;
    setBusy(true); setError("");
    try { await host.setApplicationOpenMode(next); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t("connect.display.saveFailed")); }
    finally { setBusy(false); }
  }
  return <section className="application-display-settings">
    <PageHeader title={t("connect.applicationDisplay.title", { defaultValue: "Application settings" })} description={t("connect.applicationDisplay.description", { defaultValue: "Manage application opening, reminder sounds and system notifications." })}/>
    <h2>{t("connect.applicationDisplay.opening", { defaultValue: "Application opening" })}</h2>
    <Select label={t("connect.applicationDisplay.mode", { defaultValue: "Open applications in" })} value={mode ?? "iframe"} disabled={busy || mode === undefined} onChange={event => void save(event.currentTarget.value as ApplicationOpenMode)} options={[
      { value: "iframe", label: t("connect.applicationDisplay.iframe", { defaultValue: "Embedded iframe (default)" }) },
      { value: "popup", label: t("connect.applicationDisplay.popup", { defaultValue: "New window" }) },
    ]}/>
    <p>{t("connect.applicationDisplay.note", { defaultValue: "Only applies to applications opened next. Existing applications stay where they are. Apps can still open the wallet directly." })}</p>
    <h2>{t("connect.display.sound")}</h2>
    <button type="button" onClick={() => void reminders.enableSound()}>{sound === "off" ? t("connect.display.previewEnable") : sound === "failed" ? t("connect.display.soundRetry") : t("connect.display.preview")}</button>
    <p role="status">{sound === "off" ? t("connect.display.soundOff") : sound === "failed" ? t("connect.display.soundFailed") : t("connect.display.soundEnabled")}</p>
    <h2>{t("connect.display.notifications")}</h2>
    <button type="button" onClick={() => void reminders.enableNotifications()}>{t("connect.display.notificationsEnable")}</button>
    <p role="status">{t("connect.display.notificationStatus", { status: t(`connect.display.notification.${notification}`) })}</p>
    <p>{t("connect.display.browserLimits")}</p>
    <h2>{t("connect.display.manage")}</h2>
    <p>{t("connect.display.removeHelp")}</p>
    {entries.map(app => <div className="app-details__row" key={app.appPublicKeyHex}>
      <span>{app.name || t("connect.display.unnamed")}</span>
      <button type="button" disabled={busy} onClick={async () => {
        setBusy(true); setError("");
        try { await directory.deleteApp(app.appPublicKeyHex); }
        catch { setError(t("connect.display.deleteFailed")); }
        finally { setBusy(false); }
      }}>{t("connect.display.delete")}</button>
    </div>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}
