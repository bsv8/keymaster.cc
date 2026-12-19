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
  const { directory, host, message, snapshot, loading, loadFailed, reload, applications, entries, busy, open } = useAppsModel();
  const reportFavoriteFailure = () => message.show(translate("connect.market.favoriteFailedTitle"), translate("connect.market.favoriteFailed"));
  const reportDeleteFailure = () => message.show(translate("connect.display.deleteFailed"));
  const detail = entries.find(entry => entry.appPublicKeyHex === appId);
  const back = () => navigateTo("/apps");
  const target = detail ? launchTarget(detail) : null;
  const validId = /^(02|03)[0-9a-f]{64}$/i.test(appId);
  return <div className="apps-page apps-market app-detail-page" data-testid="app-detail-page">
    <PageHeader title={translate("connect.detail.title")} actions={<Button variant="ghost" onClick={back}>{translate("connect.detail.back")}</Button>} />
    {validId && loadFailed && <div role="alert"><p>{translate("connect.market.unavailable")}</p><Button size="sm" variant="secondary" onClick={() => void reload()}>{translate("connect.market.retry")}</Button></div>}
    {detail ? <>
      <div className="app-profile">
        <AppIcon icon={detail.icon} url={target?.url ?? applications.applications.find(app => app.key === detail.appPublicKeyHex)?.origin} name={detail.name || translate("connect.home.apps")} size={64} />
        <div className="app-profile__info">
          <h2>{detail.name || translate("connect.home.apps")}</h2>
          <p className="apps-muted">{detail.description || translate("connect.detail.description")}</p>
          <span className="apps-muted">{translate("connect.detail.version")} {detail.appVersion}</span>
        </div>
        <div className="apps-card__actions">
          <Button disabled={busy || !target} onClick={() => { if (target) void open(target); }}>{translate("connect.detail.open")}</Button>
          <FavoriteButton favorite={detail.favorite} testId={`apps-favorite-${detail.appPublicKeyHex}`} onClick={() => void directory.toggleFavorite(detail.appPublicKeyHex).catch(reportFavoriteFailure)} />
          <Button variant="ghost" data-testid={`apps-delete-${detail.appPublicKeyHex}`} onClick={() => void directory.deleteApp(detail.appPublicKeyHex).then(back).catch(reportDeleteFailure)}>{translate("connect.detail.delete")}</Button>
        </div>
      </div>
      <AppDetails key={detail.appPublicKeyHex} applicationKey={detail.appPublicKeyHex} host={host} snapshot={applications} />
    </> : validId && loadFailed ? null : <p className="apps-muted" role="status">{validId && (loading || snapshot.loading) ? translate("connect.detail.loading") : translate("connect.detail.missing")}</p>}
  </div>;
}
