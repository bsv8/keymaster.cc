import { usePluginI18n } from "@keymaster/runtime";
import { useRef, useState } from "react";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader, TextInput } from "@keymaster/ui";
import { launchTarget, type AppDirectoryEntry } from "./catalog.js";
import { FavoriteButton } from "./FavoriteButton.js";
import { useAppsModel } from "./useAppsModel.js";

/** 应用目录与已连接应用在市场合并展示，权限仍由协议宿主按应用身份管理。 */
export function MarketPage() {
  const { t: translate } = usePluginI18n();
  const { directory, snapshot, reload, loading, loadFailed, applications, entries, busy, setBusy, error, setError, open } = useAppsModel();
  const [query, setQuery] = useState("");
  const [savingFavorite, setSavingFavorite] = useState<string>();
  const favoriteMutation = useRef(false);
  const needle = query.trim().toLocaleLowerCase();
  const matchesName = (name: string | undefined) => (name || translate("connect.home.unnamed")).toLocaleLowerCase().includes(needle);
  const favorites = entries.filter(entry => entry.favorite);
  const visibleEntries = entries.filter(entry => matchesName(entry.name));
  async function toggleFavorite(key: string) {
    if (favoriteMutation.current) return;
    favoriteMutation.current = true; setSavingFavorite(key); setError(undefined);
    try { await directory.toggleFavorite(key); }
    catch { setError(translate("connect.market.favoriteFailed")); }
    finally { favoriteMutation.current = false; setSavingFavorite(undefined); }
  }
  const appCard = (entry: AppDirectoryEntry, favoriteView = false) => {
    const key = entry.appPublicKeyHex, target = launchTarget(entry), name = entry.name || translate("connect.home.unnamed");
    return <article className="apps-card" key={key} data-testid={`${favoriteView ? "apps-favorite-card" : "apps-card"}-${key}`}>
      <div className="apps-card__header"><AppIcon icon={entry.icon} url={target?.url ?? applications.applications.find(app => app.key === key)?.origin} name={name} size={64} /><div className="apps-card__info"><h3 className="apps-card__title">{name}</h3><span className="apps-muted">{entry.favorite ? translate("connect.market.favoriteStatus") : translate("connect.market.listed")}</span></div></div>
      <p className="apps-muted">{translate("connect.market.version")} {entry.appVersion}</p>
      <p className="apps-card__summary">{entry.description || translate("connect.market.openHint")}</p>
      <div className="apps-card__actions">
        <Button disabled={!target || busy} data-entry-url={target?.url} data-testid={`${favoriteView ? "apps-favorite-open" : "apps-open"}-${key}`} onClick={() => { if (target) void open(target); }}>{target ? translate("connect.market.open") : entry.files.length ? translate("connect.market.cliOnly") : translate("connect.market.cannotOpen")}</Button>
        <Button variant="ghost" data-testid={`${favoriteView ? "apps-favorite-details" : "apps-details"}-${key}`} onClick={() => { setError(undefined); navigateTo(`/app/${key}`); }}>{translate("connect.market.details")}</Button>
        {<FavoriteButton favorite={entry.favorite} label={savingFavorite === key ? translate("connect.market.saving") : favoriteView ? translate("connect.market.unfavorite") : entry.favorite ? translate("connect.market.favoriteStatus") : translate("connect.market.favorite")} disabled={savingFavorite !== undefined || (!favoriteView && entry.favorite)} testId={`${favoriteView ? "apps-unfavorite" : "apps-collect"}-${key}`} onClick={() => void toggleFavorite(key)} />}
      </div>
    </article>;
  };
  return <div className="apps-page apps-market">
    <PageHeader title={translate("connect.market.title")} description={translate("connect.market.description")} actions={<Button variant="secondary" data-testid="apps-add-toggle" onClick={() => navigateTo("/settings/market")}>{translate("connect.market.add")}</Button>} />
    {error && <p role="alert">{error}</p>}
    {loadFailed && <div role="alert"><p>{translate("connect.market.unavailable")}</p><Button size="sm" variant="secondary" onClick={() => void reload()}>{translate("connect.market.retry")}</Button></div>}
    {(loading || snapshot.loading) && <p className="apps-muted" role="status">{translate("connect.market.loading")}</p>}
    {snapshot.persistError && <p role="alert" data-testid="apps-persist-error">{translate("connect.market.saveFailed")}</p>}
    {!applications.historyAvailable && <p role="alert">{translate("connect.market.historyUnavailable")}</p>}
    <section className="apps-market__section apps-market__favorites" aria-labelledby="apps-favorites-title">
      <h2 id="apps-favorites-title">{translate("connect.market.favorites")}</h2>
      <div className="apps-list" data-testid="apps-favorites">{favorites.map(entry => appCard(entry, true))}</div>
      {!favorites.length && <p className="apps-muted">{translate("connect.market.noFavorites")}</p>}
    </section>
    <section className="apps-market__section" aria-labelledby="apps-all-title">
      <div className="apps-market__toolbar"><h2 id="apps-all-title">{translate("connect.market.all")}</h2><TextInput type="search" aria-label={translate("connect.market.searchLabel")} placeholder={translate("connect.market.searchHint")} value={query} onChange={event => setQuery(event.currentTarget.value)} /></div>
      <div className="apps-list" data-testid="apps-list">
      {visibleEntries.map(entry => appCard(entry))}
      </div>
      {!loading && !loadFailed && !snapshot.loading && !visibleEntries.length && <p className="apps-muted" role="status">{needle ? translate("connect.market.noMatch") : translate("connect.market.empty")}</p>}
    </section>
  </div>;
}
