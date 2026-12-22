import { usePluginI18n } from "@keymaster/runtime";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader } from "@keymaster/ui";
import { useAppsModel } from "./useAppsModel.js";
import { AppDetails } from "./AppDetails.js";

/** 路由身份稳定绑定当前 App；授权/会话/活动按已验证 App 公钥管理。 */
export function AppDetailPage({ appId }: { appId: string }) {
  const { t: translate } = usePluginI18n();
  const { host, applications, entries, busyKey, openUrl, openFiles, removeCard } = useAppsModel();
  const record = entries.find((entry) => entry.appPublicKeyHex === appId);
  const connected = applications.applications.find((app) => app.key === appId);
  const back = () => navigateTo("/apps");
  const validId = /^(02|03)[0-9a-f]{64}$/i.test(appId);
  const name = record?.name || connected?.display?.name || connected?.name || translate("connect.home.apps");
  const description = record?.description || connected?.display?.description || translate("connect.detail.description");
  const icon = record?.icon || connected?.display?.icon;
  const busy = busyKey === appId;
  return <div className="apps-page apps-market app-detail-page" data-testid="app-detail-page">
    <PageHeader title={translate("connect.detail.title")} actions={<Button variant="ghost" onClick={back}>{translate("connect.detail.back")}</Button>} />
    {validId && (record || connected) ? <>
      <div className="app-profile">
        <AppIcon icon={icon} url={record?.url ?? connected?.verifiedUrl ?? connected?.origin} name={name} size={64} />
        <div className="app-profile__info">
          <h2>{name}</h2>
          <p className="apps-muted">{description}</p>
          {(record?.appVersion || connected?.publication?.appVersion) && <span className="apps-muted">{translate("connect.detail.version")} {record?.appVersion ?? connected?.publication?.appVersion}</span>}
        </div>
        <div className="apps-card__actions">
          {record?.url && <Button disabled={busy} data-testid={`apps-detail-open-url-${appId}`} onClick={() => void openUrl(record.url!, appId)}>{translate("connect.launcher.openUrl")}</Button>}
          {record?.manifestSeedHashHex && <Button disabled={busy} data-testid={`apps-detail-open-files-${appId}`} onClick={() => void openFiles(record.manifestSeedHashHex!, appId)}>{translate("connect.launcher.openFiles")}</Button>}
          {!record?.url && !record?.manifestSeedHashHex && connected?.verifiedUrl && <Button disabled={busy} onClick={() => void openUrl(connected.verifiedUrl!, appId)}>{translate("connect.detail.open")}</Button>}
          {record && <Button variant="ghost" data-testid={`apps-remove-${appId}`} onClick={() => void removeCard(appId).then(back)}>{translate("connect.launcher.remove")}</Button>}
        </div>
      </div>
      <AppDetails key={appId} applicationKey={appId} host={host} snapshot={applications} />
    </> : <p className="apps-muted" role="status">{translate("connect.detail.missing")}</p>}
  </div>;
}
