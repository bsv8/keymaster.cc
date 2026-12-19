import { usePluginI18n } from "@keymaster/runtime";
import { useEffect, useState } from "react";
import { Button, PageHeader, TextInput } from "@keymaster/ui";
import type { DomainService, DomainServiceInput } from "./domain.js";

interface DomainSettingsClient {
  list(): Promise<DomainService[]>;
  save(service: DomainServiceInput, editing: boolean): Promise<DomainService[]>;
  remove(id: string): Promise<DomainService[]>;
}

const blank: DomainServiceInput = { id: "", name: "", baseUrl: "", publisherPublicKeyHex: "" };

export function DomainServicesPage({ services }: { services: DomainSettingsClient }) {
  const { t: translate } = usePluginI18n();
  const [rows, setRows] = useState<DomainService[]>([]);
  const [draft, setDraft] = useState<DomainServiceInput>(blank);
  const [editing, setEditing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void services.list().then(next => {
      if (active) { setRows(next); setLoaded(true); }
    }, failure => {
      if (active) setError(failure instanceof Error ? failure.message : translate("connect.domain.readFailed"));
    });
    return () => { active = false; };
  }, [services]);
  function reset() { setDraft(blank); setEditing(false); }
  async function run(action: () => Promise<DomainService[]>) {
    setBusy(true);
    setError("");
    try { setRows(await action()); reset(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : translate("connect.domain.saveFailed")); }
    finally { setBusy(false); }
  }
  return <div className="apps-page domain-services-page">
    <PageHeader
      title={translate("connect.domain.title")}
      description={translate("connect.domain.description", { defaultValue: "Manage built-in and third-party domain services." })}
    />
    <section className="domain-services-page__group" aria-label={translate("connect.domain.builtin")}>
      <h2>{translate("connect.domain.default")}</h2>
      <p>.bsv8</p>
    </section>
    <section className="domain-services-page__group" aria-label={translate("connect.domain.thirdParty")}>
      <h2>{translate("connect.domain.thirdParty")}</h2>
      {rows.map(service => <div key={service.id} className="app-details__row">
        <div>
          <strong>{service.name}</strong> <span>{service.id}</span>
          <p>{service.baseUrl}</p>
          <p>{service.suffixes.map(value => "." + value).join("、")}</p>
          {service.publisherPublicKeyHex ? <p>{translate("connect.domain.publisherPublicKey")}: {service.publisherPublicKeyHex.slice(0, 10)}…</p> : null}
        </div>
        <Button type="button" variant="secondary" disabled={busy} onClick={() => { setDraft(service); setEditing(true); }}>{translate("connect.domain.edit")}</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(() => services.remove(service.id))}>{translate("connect.domain.remove")}</Button>
      </div>)}
      <form onSubmit={event => {
        event.preventDefault();
        const publisherPublicKeyHex = draft.publisherPublicKeyHex?.trim();
        void run(() => services.save(publisherPublicKeyHex ? { ...draft, publisherPublicKeyHex } : { id: draft.id, name: draft.name, baseUrl: draft.baseUrl }, editing));
      }}>
        <TextInput label={translate("connect.domain.serviceId")} required value={draft.id} disabled={editing || busy} onChange={event => setDraft({ ...draft, id: event.currentTarget.value })} />
        <TextInput label={translate("connect.domain.name")} required value={draft.name} onChange={event => setDraft({ ...draft, name: event.currentTarget.value })} />
        <TextInput label={translate("connect.domain.baseUrl")} type="url" placeholder="https://" required value={draft.baseUrl} onChange={event => setDraft({ ...draft, baseUrl: event.currentTarget.value })} />
        <TextInput label={translate("connect.domain.publisherPublicKey")} value={draft.publisherPublicKeyHex ?? ""} onChange={event => setDraft({ ...draft, publisherPublicKeyHex: event.currentTarget.value })} />
        <p>{translate("connect.domain.publisherPublicKeyHint")}</p>
        <Button type="submit" disabled={!loaded || busy}>{editing ? translate("connect.domain.save") : translate("connect.domain.add")}</Button>
        {editing && <Button type="button" variant="ghost" disabled={busy} onClick={reset}>{translate("connect.domain.cancel")}</Button>}
      </form>
    </section>
    {error && <p role="alert">{error}</p>}
  </div>;
}
