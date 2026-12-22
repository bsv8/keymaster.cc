import { usePluginI18n } from "@keymaster/runtime";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button } from "@keymaster/ui";
import { useAppsModel } from "./useAppsModel.js";

/** 首页启动器入口：只展示本地成功使用记录，点击按默认渠道启动。 */
export function AppsHomeWidget() {
  const { t: translate } = usePluginI18n();
  const { entries, busyKey, openRecord } = useAppsModel();
  return <section className="apps-home-widget" aria-label={translate("connect.home.apps")}>
    <header className="apps-home-widget__header">
      <h3>{translate("connect.home.apps")}</h3>
      <Button variant="secondary" onClick={() => navigateTo("/apps")}>{translate("connect.launcher.title")}</Button>
    </header>
    {!entries.length && <p className="apps-home-widget__empty">{translate("connect.home.empty")}</p>}
    <div className="apps-home-widget__grid" aria-busy={busyKey !== undefined}>
      {entries.map((record) => {
        const name = record.name || translate("connect.home.unnamed");
        const id = record.appPublicKeyHex;
        const openable = Boolean(record.url || record.manifestSeedHashHex);
        return <button type="button" className="apps-home-widget__item" key={id} disabled={!openable || busyKey === id} data-entry-url={record.url} data-testid={`apps-home-open-${id}`} onClick={() => void openRecord(record)}>
          <AppIcon size={76} icon={record.icon} url={record.url} name={name} />
          <span className="apps-home-widget__item-name">{name}</span>
          {busyKey === id && <span className="apps-home-widget__item-status">{translate("connect.home.opening")}</span>}
        </button>;
      })}
    </div>
  </section>;
}
