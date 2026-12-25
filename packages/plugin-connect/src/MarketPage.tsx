import { usePluginI18n } from "@keymaster/runtime";
import { useState } from "react";
import { navigateTo } from "@keymaster/runtime";
import { AppIcon, Button, PageHeader, TextInput } from "@keymaster/ui";
import type { LaunchRecordView } from "@keymaster/contracts";
import { useAppsModel } from "./useAppsModel.js";

/** 启动器：只展示钱包本地 App 表（内置行未绑定也可打开），不浏览市场目录。 */
export function MarketPage() {
  const { t: translate } = usePluginI18n();
  const { applications, entries, busyKey, openFiles, openManifestBytes, openRecord } = useAppsModel();
  const [query, setQuery] = useState("");
  const [seedInput, setSeedInput] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const visibleEntries = entries.filter((entry) => (entry.name || translate("connect.home.unnamed")).toLocaleLowerCase().includes(needle));

  const appCard = (record: LaunchRecordView) => {
    const key = record.id;
    const name = record.name || translate("connect.home.unnamed");
    const busy = busyKey === key;
    const channelLabel = record.type === "builtin" && !record.channel
      ? translate("connect.launcher.channelBuiltin")
      : record.channel === "files" ? translate("connect.launcher.channelFiles") : translate("connect.launcher.channelUrl");
    return <article className="apps-card" key={key} data-testid={`apps-card-${key}`} data-record-id={key}>
      <div className="apps-card__header">
        <AppIcon icon={record.icon} url={record.url} name={name} size={64} />
        <div className="apps-card__info">
          <h3 className="apps-card__title">{name}</h3>
          <span className="apps-muted">{channelLabel}</span>
        </div>
      </div>
      {record.appVersion && <p className="apps-muted">{translate("connect.market.version")} {record.appVersion}</p>}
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
    <section className="apps-market__section" aria-labelledby="apps-files-title">
      <h2 id="apps-files-title">{translate("connect.launcher.channelFiles")}</h2>
      <div className="apps-market__toolbar">
        <label>{translate("connect.launcher.manifestFile")}<input type="file" accept=".kapp,application/cbor" data-testid="apps-manifest-file" aria-label={translate("connect.launcher.manifestFile")} onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void file.arrayBuffer().then((buffer) => openManifestBytes(new Uint8Array(buffer))); event.currentTarget.value = ""; }} /></label>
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
