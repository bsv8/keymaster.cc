import { commandApprovalText, commandStatusText, operationText, paymentNeedsVerification } from "./applicationText.js";
import { usePluginI18n } from "@keymaster/runtime";
import { useEffect, useState } from "react";
import { Button } from "@keymaster/ui";
import { applicationCommandTerminal, type ApplicationConnections, type ApplicationConnectionsSnapshot, type ProtocolMethod } from "@keymaster/contracts";
import { ApplicationRequestDetails } from "./ConnectCommandFeed.js";
import { APPROVAL_METHODS, requiresApplicationApproval } from "./applicationPermissions.js";

/** 设置以应用公钥为主体，离线及无会话时仍可读取和撤销。 */
export function AppDetails({ applicationKey, host, snapshot }: { applicationKey: string; host: ApplicationConnections; snapshot: ApplicationConnectionsSnapshot }) {
  const { t: translate, language } = usePluginI18n();
  const [tab, setTab] = useState<"settings" | "sessions" | "history">("settings");
  const [permissions, setPermissions] = useState<ProtocolMethod[]>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const permissionRevision = snapshot.events.filter(event => event.applicationKey === applicationKey && event.kind.startsWith("permission-")).map(event => event.id).join("|");
  useEffect(() => {
    let active = true;
    setPermissions(undefined); setError(undefined);
    void host.permissions(applicationKey).then(value => { if (active) setPermissions(value); }, () => { if (active) setError(translate("connect.details.permissionsFailed")); });
    return () => { active = false; };
  }, [host, applicationKey, permissionRevision]);
  const connections = snapshot.connections.filter(connection => connection.applicationKey === applicationKey);
  const events = snapshot.events.filter(event => event.applicationKey === applicationKey);
  const archived = events.filter(event => event.kind === "connected" && !connections.some(connection => connection.id === event.connectionId));
  const timeline = [
    ...snapshot.commands.filter(command => command.applicationKey === applicationKey).map(command => ({
      id: `command:${command.id}`, at: command.updatedAt, title: operationText(translate, command.method),
      status: commandStatusText(translate, command), detail: commandApprovalText(translate, command), command,
    })),
    ...events.map(event => {
      const permission = event.method && requiresApplicationApproval(event.method) ? translate(`connect.permission.${event.method}`) : undefined;
      return {
        id: `event:${event.id}`, at: event.at, title: translate(`connect.activity.${event.kind}`),
        status: event.method ? operationText(translate, event.method) : "",
        detail: event.kind === "permission-revoked" && permission ? translate("connect.activity.revokedDetail", { permission }) : permission,
        command: undefined,
      };
    }),
  ].sort((a, b) => b.at - a.at).filter(item => `${item.title} ${item.status} ${item.detail ?? ""} ${new Date(item.at).toLocaleString(language())}`.includes(filter));
  return <div className="app-details" data-testid="app-details">
    <div className="app-details__tabs" role="group" aria-label={translate("connect.details.sections")}>
      {(["settings", "sessions", "history"] as const).map((value) => <Button key={value} variant="ghost" aria-pressed={tab === value} onClick={() => setTab(value)}>{translate(`connect.details.tabs.${value}`)}</Button>)}
    </div>
    {(!snapshot.historyAvailable || snapshot.error) && <p role="alert">{translate("connect.details.historyUnavailable")}</p>}
    {error && <p role="alert">{error}</p>}
    {tab === "settings" && <>
      <p className="apps-muted">{translate("connect.details.preferences")}</p>
      {APPROVAL_METHODS.map(method => <div className="app-details__row" key={method}>
        <div><strong>{operationText(translate, method)}</strong>{method === "payment.pay" && permissions?.includes(method) && <p className="apps-muted">{translate("connect.details.unlimited")}</p>}</div>
        <span>{permissions === undefined ? translate("connect.details.loading") : permissions.includes(method) ? translate("connect.details.allow") : translate("connect.details.ask")}</span>
        {permissions?.includes(method) && <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
          setBusy(true); setError(undefined);
          try { await host.revokePermission(applicationKey, method); setPermissions(await host.permissions(applicationKey)); }
          catch { setError(translate("connect.details.revokeFailed")); }
          finally { setBusy(false); }
        }}>{translate("connect.details.revoke")}</Button>}
      </div>)}
      <p className="apps-muted">{translate("connect.details.permanent")}</p>
    </>}
    {tab === "sessions" && <>
      {connections.some(connection => !connection.closedAt) && <Button variant="secondary" disabled={busy} onClick={async () => {
        setBusy(true); setError(undefined);
        try { await host.disconnect(applicationKey); } catch { setError(translate("connect.details.disconnectFailed")); } finally { setBusy(false); }
      }}>{translate("connect.details.disconnect")}</Button>}
      {connections.map(connection => <div className="app-details__row" key={connection.id}>
        <div><strong>{connection.closedAt ? translate("connect.details.disconnected") : translate("connect.details.currentSession")}</strong><p className="apps-muted">{translate("connect.details.sessionStarted", { date: new Date(connection.createdAt).toLocaleString(language()) })}{connection.closedAt ? ` · ${translate("connect.details.sessionClosed", { date: new Date(connection.closedAt).toLocaleString(language()) })}` : ""}</p></div>
        {!connection.closedAt && <Button variant="ghost" onClick={() => { try { host.focus(connection.id); } catch { setError(translate("connect.details.appClosed")); } }}>{translate("connect.details.focus")}</Button>}
      </div>)}
      {archived.map(event => <div className="app-details__row" key={event.id}><div><strong>{translate("connect.details.pastSession")}</strong><p className="apps-muted">{translate("connect.details.sessionStarted", { date: new Date(event.at).toLocaleString(language()) })}</p></div><span>{translate("connect.details.ended")}</span></div>)}
      {!connections.length && !archived.length && <p className="apps-muted">{translate("connect.details.noSessions")}</p>}
    </>}
    {tab === "history" && <>
      <label className="app-details__filter">{translate("connect.details.filter")}<input value={filter} onChange={event => setFilter(event.target.value)} placeholder={translate("connect.details.filterHint")} /></label>
      {timeline.map(item => <details className="app-details__history" key={item.id}>
        <summary><span>{item.title}</span><span>{item.status}</span><time>{new Date(item.at).toLocaleString(language())}</time></summary>
        {item.detail && <p className="apps-muted">{item.detail}</p>}
        {item.command && <>
          {paymentNeedsVerification(item.command) && <p className="apps-muted">{translate("connect.details.unknownPayment")}</p>}
          {!applicationCommandTerminal(item.command) && <p className="apps-muted">{translate("connect.details.review")}</p>}
          <ApplicationRequestDetails command={item.command} />
        </>}
      </details>)}
      {!timeline.length && <p className="apps-muted">{translate("connect.details.noResults")}</p>}
    </>}
  </div>;
}
