import { usePluginI18n } from "@keymaster/runtime";
import { useState } from "react";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader, TextInput } from "@keymaster/ui";
import type { LaunchRecordView } from "@keymaster/contracts";
import { useAppsModel } from "./useAppsModel.js";

/** 启动器：只展示钱包本地已验证成功使用过的应用（一公钥一卡），不浏览市场目录。 */
export function MarketPage() {
  const { t: translate } = usePluginI18n();
  const { applications, entries, busyKey, openUrl, openFiles, openManifestBytes, openRecord } = useAppsModel();
  const [query, setQuery] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const [seedInput, setSeedInput] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const visibleEntries = entries.filter((entry) => (entry.name || translate("connect.home.unnamed")).toLocaleLowerCase().includes(needle));

  const appCard = (record: LaunchRecordView) => {
    const key = record.appPublicKeyHex;
    const name = record.name || translate("connect.home.unnamed");
    const busy = busyKey === key;
    return <article className="apps-card" key={key} data-testid={`apps-card-${key}`}>
      <div className="apps-card__header">
        <AppIcon icon={record.icon} url={record.url} name={name} size={64} />
        <div className="apps-card__info">
          <h3 className="apps-card__title">{name}</h3>
          <span className="apps-muted">{record.channel === "files" ? translate("connect.launcher.channelFiles") : translate("connect.launcher.channelUrl")}</span>
        </div>
      </div>
      <p className="apps-muted">{translate("connect.market.version")} {record.appVersion}</p>
      <p className="apps-card__summary">{record.description || translate("connect.market.openHint")}</p>
      <div className="apps-card__actions">
        <Button disabled={busy || (!record.url && !record.manifestSeedHashHex)} data-entry-url={record.url} data-testid={`apps-open-${key}`} onClick={() => void openRecord(record)}>
          {busy ? translate("connect.market.loading") : record.channel === "files" ? translate("connect.launcher.openFiles") : translate("connect.market.open")}
        </Button>
        <Button variant="ghost" data-testid={`apps-details-${key}`} onClick={() => navigateTo(`/app/${key}`)}>{translate("connect.market.details")}</Button>
      </div>
    </article>;
  };

  return <div className="apps-page apps-market">
    <PageHeader title={translate("connect.launcher.title")} description={translate("connect.launcher.description")} />
    {!applications.historyAvailable && <p role="alert">{translate("connect.market.historyUnavailable")}</p>}
    <section className="apps-market__section" aria-labelledby="apps-url-title">
      <form onSubmit={(event) => { event.preventDefault(); if (urlInput.trim()) void openUrl(urlInput.trim()); }}>
        <label id="apps-url-title" htmlFor="apps-url-input">{translate("connect.launcher.urlLabel")}</label>
        <div className="apps-market__toolbar">
          <TextInput id="apps-url-input" type="url" data-testid="apps-url-input" aria-label={translate("connect.launcher.urlLabel")} placeholder={translate("connect.launcher.urlPlaceholder")} value={urlInput} onChange={(event) => setUrlInput(event.currentTarget.value)} />
          <Button type="submit" data-testid="apps-url-open" disabled={!urlInput.trim()}>{translate("connect.launcher.urlOpen")}</Button>
        </div>
      </form>
    </section>
    <section className="apps-market__section" aria-labelledby="apps-files-title">
      <h2 id="apps-files-title">{translate("connect.launcher.channelFiles")}</h2>
      <div className="apps-market__toolbar">
        <label>{translate("connect.launcher.manifestFile")}<input type="file" accept=".cbor,application/cbor" data-testid="apps-manifest-file" aria-label={translate("connect.launcher.manifestFile")} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void file.arrayBuffer().then((buffer) => openManifestBytes(new Uint8Array(buffer))); event.currentTarget.value = ""; }} /></label>
      </div>
      <form onSubmit={(event) => { event.preventDefault(); const value = seedInput.trim().toLowerCase(); if (/^[0-9a-f]{64}$/.test(value)) void openFiles(value); }}>
        <label htmlFor="apps-seed-input">{translate("connect.launcher.manifestSeed")}</label>
        <div className="apps-market__toolbar">
          <TextInput id="apps-seed-input" type="text" inputMode="text" data-testid="apps-seed-input" aria-label={translate("connect.launcher.manifestSeed")} placeholder="64 hex" value={seedInput} onChange={(event) => setSeedInput(event.currentTarget.value)} />
          <Button type="submit" data-testid="apps-seed-open" disabled={!/^[0-9a-f]{64}$/.test(seedInput.trim().toLowerCase())}>{translate("connect.launcher.openFiles")}</Button>
        </div>
      </form>
    </section>
    <section className="apps-market__section" aria-labelledby="apps-all-title">
      <div className="apps-market__toolbar">
        <h2 id="apps-all-title">{translate("connect.market.all")}</h2>
        <TextInput type="search" aria-label={translate("connect.market.searchLabel")} placeholder={translate("connect.market.searchHint")} value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
      </div>
      <div className="apps-list" data-testid="apps-list">
        {visibleEntries.map((record) => appCard(record))}
      </div>
      {!visibleEntries.length && <p className="apps-muted" role="status">{needle ? translate("connect.market.noMatch") : translate("connect.market.empty")}</p>}
    </section>
  </div>;
}
