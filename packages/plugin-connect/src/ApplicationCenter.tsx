import { commandApprovalText, commandStatusText, operationText } from "./applicationText.js";
import { useConnectApps } from "./AppContext.js";
import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePluginI18n, useResourceView } from "@keymaster/runtime";
import { applicationCommandTerminal, type ApplicationConnection, type ApplicationConnectionsSnapshot, type ProtocolCommandRecord } from "@keymaster/contracts";
import { useConnectResources, useConnectScreenMask } from "./ConnectResourceContext.js";
import { AppIcon } from "@keymaster/ui";
import { ChevronsLeft, ChevronsRight } from "lucide-react";
import { ApplicationRequestDetails, CommandCard } from "./ConnectCommandFeed.js";
import { ApplicationAuthentication } from "./ApplicationApprovals.js";
import "./applicationCenter.css";
import { useApplicationReminders } from "./applicationReminders.js";

const EMPTY: ApplicationConnectionsSnapshot = { applications: [], connections: [], commands: [], events: [], historyAvailable: true };
const terminal = applicationCommandTerminal;
const needsAttention = (command: ProtocolCommandRecord) => command.phase === "confirming" || command.phase === "waiting_unlock_manual";
function useApplications() {
  const { host } = useConnectApps();
  const state = useResourceView<ApplicationConnectionsSnapshot>(useConnectResources(), "connect.applications", []);
  return { host, snapshot: state.data ?? EMPTY };
}
function connectionFor(snapshot: ApplicationConnectionsSnapshot, command: ProtocolCommandRecord): ApplicationConnection | undefined {
  return snapshot.connections.find(connection => !connection.closedAt && connection.service.feedSnapshot().commands.some(value => value.id === command.id));
}
function Command({ connection, command }: { connection: ApplicationConnection; command: ProtocolCommandRecord }) {
  const { t } = usePluginI18n();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const auth = connection.service.connectAuthSnapshot();
  if (auth?.recordId === command.id) {
    return <ApplicationAuthentication key={command.id} service={connection.service} auth={auth} t={t} />;
  }
  return <ul className="application-command"><CommandCard t={t} service={connection.service} command={command} now={now} initiallyExpanded kind="live" showHeader={false} /></ul>;
}

export function ApplicationConnectionControls() {
  const { t: translate, language } = usePluginI18n();
  const { host, snapshot } = useApplications();
  const { masked, isMasked } = useConnectScreenMask();
  // 完整钱包壳层装配后才接纳 App 主动拉起钱包的真实 opener。
  useEffect(() => { host.acceptOpener(window.opener); }, [host]);
  const pending = snapshot.commands.filter(needsAttention).filter(command => connectionFor(snapshot, command));
  const [open, setOpen] = useState(false);
  const { controller: reminders, sound } = useApplicationReminders();
  const [closing, setClosing] = useState(false);
  const [reminder, setReminder] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  const notified = useRef(new Set<string>());
  const automatic = useRef(new Set<string>());
  const notifications = useRef<Notification[]>([]);
  const originalTitle = useRef(document.title);
  const originalIcon = useRef<string | null>(null);
  const attention = pending.map(value => ({ id: value.id }));
  const count = attention.length;
  const pendingKey = attention.map(value => value.id).join("|");
  function review() {
    setClosing(false);
    if (!isMasked()) setOpen(true);
  }
  useEffect(() => {
    const newPending = attention.filter(value => !notified.current.has(value.id));
    for (const command of newPending) notified.current.add(command.id);
    if (!newPending.length) return;
    void reminders.play(true);
    if (document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
      try {
        const notice = new Notification(translate("connect.center.notificationTitle"), { body: translate("connect.center.notificationBody", { value1: count }), tag: "keymaster-application-approval" });
        notifications.current.push(notice);
        notice.onclick = () => { window.focus(); review(); notice.close(); };
      } catch { reminders.notificationFailed(); }
    }
  }, [pendingKey]);
  useEffect(() => {
    const ids = snapshot.commands.filter(command => command.autoApproved && command.applicationKey && terminal(command) && !automatic.current.has(command.id));
    for (const command of ids) automatic.current.add(command.id);
    if (ids.length) { setReminder(ids.length); void reminders.play(false); }
  }, [snapshot.commands]);
  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (originalIcon.current === null && icon) originalIcon.current = icon.href;
    document.title = count ? translate("connect.center.pageTitle", { value1: count }) : originalTitle.current;
    if (icon) icon.href = count ? 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#126451"/><text x="7" y="24" fill="white" font-size="23">K</text><circle cx="26" cy="6" r="6" fill="#eba53b"/></svg>') : originalIcon.current ?? icon.href;
    return () => { document.title = originalTitle.current; if (icon && originalIcon.current) icon.href = originalIcon.current; };
  }, [count, language()]);
  const visible = open && !masked;
  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (!visible) {
      if (panel.open) panel.close();
      return;
    }
    if (!panel.open) panel.showModal();
    if (!closing) return;
    // 等滑出完成再卸载审批内容。减少动态效果时没有过渡，直接关闭。
    let active = true;
    void Promise.allSettled(panel.getAnimations().map(animation => animation.finished)).then(() => {
      if (active) setOpen(false);
    });
    return () => { active = false; };
  }, [visible, closing]);
  useEffect(() => () => { reminders.dispose(); notifications.current.forEach(value => value.close()); }, []);
  const label = translate("connect.center.pendingButton", { value1: count });
  const heading = <>{translate("connect.center.pending")}<span className="application-controls__badge">{count}</span></>;
  return <>
    <span className="application-controls" hidden={masked}>
      <button type="button" aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={visible}
        aria-controls="application-activity-dialog" data-pending={count > 0} onClick={review}>
        <ChevronsLeft size={16} aria-hidden="true" />
        <span className="application-controls__label" aria-hidden="true"><span>{heading}</span></span>
      </button>
    </span>
    {createPortal(<>
      {reminder > 0 && !masked ? <aside className="application-automatic" role="status">{translate("connect.center.automatic", { value1: reminder })}<button type="button" onClick={() => setReminder(0)}>{translate("connect.center.dismiss")}</button></aside> : null}
      <dialog ref={dialog} id="application-activity-dialog" data-application-approval className="application-drawer"
        data-closing={closing} data-pending={count > 0} aria-labelledby="application-approval-title"
        onPointerDownCapture={event => {
          // 原生遮罩的事件目标也是 dialog，按下和点击都须在面板左侧。
          pressedBackdrop.current = event.isPrimary && event.button === 0 &&
            event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left;
        }}
        onPointerCancel={() => { pressedBackdrop.current = false; }}
        onClick={event => {
          if (pressedBackdrop.current && event.target === event.currentTarget &&
              event.clientX < event.currentTarget.getBoundingClientRect().left) setClosing(true);
          pressedBackdrop.current = false;
        }}
        onCancel={event => { event.preventDefault(); setClosing(true); }}
        onClose={() => { if (!dialog.current?.open) setOpen(false); }}>
        <header>
          <h2 id="application-approval-title" aria-label={`${translate("connect.center.activity")} ${translate("connect.center.openCount", { count })}`}>
            {heading}
          </h2>
          <button type="button" aria-label={translate("connect.center.closeReview")} onClick={() => setClosing(true)}>
            <ChevronsRight size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="application-drawer-body">
          {count > 0 && sound === "failed" && <p role="status">{translate("connect.center.soundFailed")}</p>}
          {(!snapshot.historyAvailable || snapshot.error) && <p role="alert">{translate("connect.center.historyUnavailable")}</p>}
          {visible && <ApplicationActivityGroups snapshot={snapshot} />}
        </div>
      </dialog>
    </>, document.body)}
  </>;
}
/** 按真实 App 身份分组；未验证的连接请求单独归组，不借用同来源 App 的身份。 */
function ApplicationActivityGroups({ snapshot }: { snapshot: ApplicationConnectionsSnapshot }) {
  const { t } = usePluginI18n();
  type Group = { id: string; name: string; icon?: string; url?: string; commands: ProtocolCommandRecord[] };
  const groups = new Map<string, Group>();
  const connectedApps = new Set(snapshot.connections.filter(connection => !connection.closedAt && connection.applicationKey).map(connection => connection.applicationKey));
  for (const command of snapshot.commands) {
    const id = command.applicationKey ?? `unverified:${command.origin}`;
    const app = snapshot.applications.find(app => app.key === command.applicationKey);
    const group = groups.get(id) ?? { id, name: app?.display?.name ?? app?.name ?? t("connect.center.connectionRequest"), icon: app?.display?.icon, url: app?.verifiedUrl ?? command.origin, commands: [] };
    group.commands.push(command); groups.set(id, group);
  }
  const latest = (group: Group) => Math.max(0, ...group.commands.map(command => command.updatedAt));
  const waiting = (group: Group) => group.commands.some(command => needsAttention(command) && connectionFor(snapshot, command));
  const ordered = [...groups.values()].sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || latest(b) - latest(a));
  return <div className="application-activity-groups">
    {!ordered.length && <p className="application-note">{t("connect.center.noHistory")}</p>}
    {ordered.map(group => {
      const connected = connectedApps.has(group.id);
      const status = connected ? t("connect.center.connected") : t("connect.center.disconnected");
      return <section className="application-activity-group" key={group.id}>
        <header>
          <AppIcon icon={group.icon} url={group.url} name={group.name} size={36} />
          <h3>{group.name}</h3>
          <span className="application-connection-light" data-connected={connected} role="img" aria-label={status} title={status} />
        </header>
        <ul>
          {[...group.commands].sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || b.updatedAt - a.updatedAt).map(command => {
            const connection = connectionFor(snapshot, command);
            const title = operationText(t, command.method);
            const ended = !connection && !terminal(command);
            const status = ended ? t("connect.center.ended") : commandStatusText(t, command);
            const approvalDetail = commandApprovalText(t, command);
            return <ActivityRow key={command.id} id={command.id} title={title} status={status} origin={command.origin}
              updatedAt={command.updatedAt} pending={Boolean(connection && needsAttention(command))}>
              {connection && !terminal(command)
                ? <Command command={command} connection={connection} />
                : <>
                  {approvalDetail && <p>{approvalDetail}</p>}
                  {ended && <p>{t("connect.center.expired")}</p>}
                  {command.paymentStatus && <p>{t("connect.center.paymentResult", { status })}</p>}
                  <ApplicationRequestDetails command={command} />
                </>}
            </ActivityRow>;
          })}
        </ul>
      </section>;
    })}
  </div>;
}

function ActivityRow({ id, title, status, origin, updatedAt, pending, children }: {
  id?: string;
  title: string;
  status: string;
  origin?: string;
  updatedAt?: number;
  pending: boolean;
  children: ReactNode;
}) {
  const { language } = usePluginI18n();
  const detailId = useId();
  const [expandedOverride, setExpandedOverride] = useState<boolean>();
  const expanded = expandedOverride ?? pending;
  return <li className="application-activity-row">
    <button type="button" className="application-activity-toggle" data-activity-id={id} aria-expanded={expanded} aria-controls={detailId} onClick={() => {
      setExpandedOverride(!expanded);
    }}>
      <span className="application-activity-title">{title}</span><span className="application-activity-status">{status}</span>
      {origin && <span className="application-activity-origin">{origin}</span>}
      {updatedAt !== undefined && <time>{new Date(updatedAt).toLocaleString(language())}</time>}
    </button>
    <div id={detailId} className="application-review" hidden={!expanded}>{expanded && children}</div>
  </li>;
}

/** Read-only contribution inside the privacy mask; no application details or actions. */
export function ApplicationMaskStatus() {
  const { t, language } = usePluginI18n();
  const { snapshot } = useApplications();
  const count = snapshot.commands.filter(needsAttention).filter(command => connectionFor(snapshot, command)).length;
  return <p className="wallet-screen-mask__pending" role="status" data-testid="mask-pending-count">{language() === "zh-CN" ? <>{t("connect.center.pending")} <strong>{count}</strong> {t("connect.center.items")}</> : <>{t("connect.center.pending")}: <strong>{count}</strong></>}</p>;
}
