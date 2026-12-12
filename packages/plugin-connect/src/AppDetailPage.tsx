import { usePluginI18n } from "@keymaster/runtime";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader } from "@keymaster/ui";
import { launchTarget } from "./catalog.js";
import { useAppsModel } from "./useAppsModel.js";
import { FavoriteButton } from "./FavoriteButton.js";
import { AppDetails } from "./AppDetails.js";

/** 路由身份稳定绑定当前 App；待验证项使用单独命名空间，不认领应用公钥。 */
export function AppDetailPage({ appId }: { appId: string }) {
  const { t: translate } = usePluginI18n();
  const { directory, host, snapshot, applications, entries, busy, error, report, open } = useAppsModel();
  const detail = entries.find(entry => entry.appPublicKeyHex === appId);
  const back = () => navigateTo("/apps");
  const target = detail ? launchTarget(detail) : null;
  const validId = /^(02|03)[0-9a-f]{64}$/i.test(appId);
  return <div className="apps-page apps-market app-detail-page" data-testid="app-detail-page">
    <PageHeader title={detail?.name || translate("connect.detail.title")} actions={<Button variant="ghost" onClick={back}>{translate("connect.detail.back")}</Button>} />
    {error && <p role="alert">{error}</p>}
    {detail ? <>
      <div className="apps-card__header"><AppIcon icon={detail.icon} url={target?.url ?? applications.applications.find(app => app.key === detail.appPublicKeyHex)?.origin} name={detail.name || translate("connect.home.apps")} size={80} /><p className="apps-muted">{detail.description || translate("connect.detail.description")}</p></div>
      <p className="apps-muted">{translate("connect.detail.version")} {detail.appVersion}</p>
      <div className="apps-card__actions">
        <Button disabled={busy || !target} onClick={() => { if (target) void open(target); }}>{translate("connect.detail.open")}</Button>
        {<FavoriteButton favorite={detail.favorite} testId={`apps-favorite-${detail.appPublicKeyHex}`} onClick={() => void directory.toggleFavorite(detail.appPublicKeyHex).catch(report)} />}
        <Button variant="ghost" data-testid={`apps-delete-${detail.appPublicKeyHex}`} onClick={() => void directory.deleteApp(detail.appPublicKeyHex).then(back).catch(report)}>{translate("connect.detail.delete")}</Button>
      </div>
      <AppDetails key={detail.appPublicKeyHex} applicationKey={detail.appPublicKeyHex} host={host} snapshot={applications} />
    </> : <p className="apps-muted" role="status">{!validId ? translate("connect.detail.missing") : snapshot.loading ? translate("connect.detail.loading") : translate("connect.detail.missing")}</p>}
  </div>;
}
