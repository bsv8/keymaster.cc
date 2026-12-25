import { useState } from "react";
import { usePluginI18n } from "@keymaster/runtime";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader } from "@keymaster/ui";
import { useAppsModel } from "./useAppsModel.js";
import { AppDetails } from "./AppDetails.js";

/** 路由身份为 App 表本地标识；授权/会话/活动按已验证 App 公钥管理（未绑定时禁用）。 */
export function AppDetailPage({ appId }: { appId: string }) {
  const { t: translate } = usePluginI18n();
  const { host, applications, entries, busyKey, openUrl, openFiles, deleteApp } = useAppsModel();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const record = entries.find((entry) => entry.id === appId || entry.appPublicKeyHex === appId);
  const pubkey = record?.appPublicKeyHex;
  const connected = applications.applications.find((app) => app.key === (pubkey ?? appId));
  const back = () => navigateTo("/apps");
  const name = record?.name || connected?.display?.name || connected?.name || translate("connect.home.apps");
  const description = record?.description || connected?.display?.description || translate("connect.detail.description");
  const icon = record?.icon || connected?.display?.icon;
  const busy = busyKey === appId || (record ? busyKey === record.id : false);
  return <div className="apps-page apps-market app-detail-page" data-testid="app-detail-page">
    <PageHeader title={translate("connect.detail.title")} actions={<Button variant="ghost" onClick={back}>{translate("connect.detail.back")}</Button>} />
    {record || connected ? <>
      <div className="app-profile">
        <AppIcon icon={icon} url={record?.url ?? connected?.verifiedUrl ?? connected?.origin} name={name} size={64} />
        <div className="app-profile__info">
          <h2>{name}</h2>
          <p className="apps-muted">{description}</p>
          {record?.appVersion && <span className="apps-muted">{translate("connect.detail.version")} {record.appVersion}</span>}
        </div>
        <div className="apps-card__actions">
          {record?.url && <Button disabled={busy} data-testid={`apps-detail-open-url-${appId}`} onClick={() => void openUrl(record.url!, record.appPublicKeyHex, record.id, record.builtinId)}>{translate("connect.launcher.openUrl")}</Button>}
          {record?.manifestSeedHashHex && <Button disabled={busy} data-testid={`apps-detail-open-files-${appId}`} onClick={() => void openFiles(record.manifestSeedHashHex!, record.appPublicKeyHex, record.id)}>{translate("connect.launcher.openFiles")}</Button>}
          {!record?.url && !record?.manifestSeedHashHex && connected?.verifiedUrl && pubkey && <Button disabled={busy} onClick={() => void openUrl(connected.verifiedUrl!, pubkey)}>{translate("connect.detail.open")}</Button>}
          {record?.type === "builtin" && <span className="apps-muted">{translate("connect.detail.builtinNoDelete")}</span>}
          {record && record.type !== "builtin" && pubkey && !confirmDelete && <Button variant="ghost" data-testid={`apps-remove-${appId}`} onClick={() => setConfirmDelete(true)}>{translate("connect.launcher.remove")}</Button>}
          {record && record.type !== "builtin" && pubkey && confirmDelete && <>
            <span role="alert">{translate("connect.launcher.deleteConfirm")}</span>
            <Button data-testid={`apps-remove-confirm-${appId}`} disabled={busy} onClick={() => void deleteApp(record.id).then(back, () => setConfirmDelete(false))}>{translate("connect.launcher.deleteConfirmAction")}</Button>
            <Button variant="ghost" data-testid={`apps-remove-cancel-${appId}`} disabled={busy} onClick={() => setConfirmDelete(false)}>{translate("connect.launcher.deleteCancel")}</Button>
          </>}
        </div>
      </div>
      {pubkey ? <AppDetails key={pubkey} applicationKey={pubkey} host={host} snapshot={applications} /> : <p className="apps-muted" role="status">{translate("connect.detail.unboundHint")}</p>}
    </> : <p className="apps-muted" role="status">{translate("connect.detail.missing")}</p>}
  </div>;
}
