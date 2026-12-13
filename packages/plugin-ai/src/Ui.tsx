import { usePluginI18n } from "@keymaster/runtime";
import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
export { Conversations, SessionList } from "./Chat.js";
import { Button, Modal, PageHeader } from "@keymaster/ui";
import type { AiRuntime } from "./runtime.js";
import { PROVIDER_PRESETS } from "./providers.js";
import type { ApiFormat, Provider } from "./types.js";

function useAi(runtime: AiRuntime) { useSyncExternalStore(runtime.subscribe, runtime.snapshot, runtime.snapshot); return runtime; }
function failure(runtime: AiRuntime, operation: Promise<unknown>) { void operation.catch(error => runtime.report(error)); }
function presetFor(provider: Provider) {
  return PROVIDER_PRESETS.find(preset => preset.name === provider.name && preset.format === provider.format && preset.baseUrl === provider.baseUrl.replace(/\/$/, ""));
}
export function AiSettings({ runtime, onboarding = false }: { runtime: AiRuntime; onboarding?: boolean }) {
  const { t: translate } = usePluginI18n();
  useAi(runtime);
  const enabled = runtime.settings.enabled;
  const [error, setError] = useState("");
  return <div className="ai-settings-page">
    {!onboarding && <>
      <PageHeader title="AI" description={translate("ai.settings.global")} />
      <div className="ai-settings">
        <section className="ai-settings__section" aria-labelledby="ai-enable-title">
          <h2 id="ai-enable-title">{translate("ai.settings.enable")}</h2>
          <label><input type="checkbox" role="switch" checked={enabled} disabled={runtime.settingsWrites > 0} onChange={event => {
            const checked = event.target.checked;
            setError("");
            void runtime.updateSettings(settings => ({ ...settings, enabled: checked })).catch(() => setError(translate("ai.settings.toggleFailed")));
          }} /> {translate("ai.settings.enable")}</label>
          {error && <p role="alert">{error}</p>}
        </section>
      </div>
    </>}
    {enabled && <EnabledAiSettings runtime={runtime} onboarding={onboarding} />}
  </div>;
}
function EnabledAiSettings({ runtime, onboarding = false }: { runtime: AiRuntime; onboarding?: boolean }) {
  const { t: translate, text } = usePluginI18n();
  useAi(runtime);
  const [provider, setProvider] = useState<Provider>(() => ({ id: crypto.randomUUID(), apiKey: "", ...PROVIDER_PRESETS[0]! }));
  const [providerChoice, setProviderChoice] = useState(PROVIDER_PRESETS[0]!.name);
  const editingProviderId = useRef(provider.id);
  editingProviderId.current = provider.id;
  const [prompt, setPrompt] = useState(runtime.settings.systemPrompt);
  const [busy, setBusy] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const isEditing = runtime.settings.providers.some(item => item.id === provider.id);
  function openAdd() {
    setProvider({ id: crypto.randomUUID(), apiKey: "", ...PROVIDER_PRESETS[0]! });
    setProviderChoice(PROVIDER_PRESETS[0]!.name);
    setEditorOpen(true);
  }
  function openEdit(item: Provider) {
    setProvider({ ...item });
    setProviderChoice(presetFor(item)?.name ?? "custom");
    setEditorOpen(true);
  }
  function closeEditor() {
    setEditorOpen(false);
    setProvider({ id: crypto.randomUUID(), apiKey: "", ...PROVIDER_PRESETS[0]! });
    setProviderChoice(PROVIDER_PRESETS[0]!.name);
  }
  async function save() {
    setBusy(true);
    try {
      const preset = PROVIDER_PRESETS.find(item => item.name === providerChoice);
      const configured = preset ? { ...provider, ...preset } : provider;
      const url = new URL(configured.baseUrl);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error(translate("ai.settings.https"));
      if (url.username || url.password || url.search || url.hash) throw new Error(translate("ai.settings.urlCredentials"));
      if (!configured.name.trim() || !configured.apiKey.trim()) throw new Error(translate("ai.settings.required"));
      await runtime.updateSettings(settings => ({ ...settings, providers: [...settings.providers.filter(item => item.id !== configured.id), { ...configured, name: configured.name.trim(), apiKey: configured.apiKey.trim(), baseUrl: configured.baseUrl.trim().replace(/\/$/, "") }], defaults: settings.defaults.providerId ? settings.defaults : { providerId: configured.id, model: "", reasoning: "" } }));
      setProvider({ id: crypto.randomUUID(), apiKey: "", ...PROVIDER_PRESETS[0]! });
      setProviderChoice(PROVIDER_PRESETS[0]!.name);
      setEditorOpen(false);
    } catch (error) { runtime.report(error); } finally { setBusy(false); }
  }
  async function removeProvider(id: string) {
    await runtime.updateSettings(settings => ({ ...settings, providers: settings.providers.filter(item => item.id !== id), defaults: settings.defaults.providerId === id ? { providerId: "", model: "", reasoning: "" } : settings.defaults }));
    if (editingProviderId.current === id) {
      setEditorOpen(false);
      setProvider({ id: crypto.randomUUID(), apiKey: "", ...PROVIDER_PRESETS[0]! });
      setProviderChoice(PROVIDER_PRESETS[0]!.name);
    }
  }
  const savePrompt = (text: string) => failure(runtime, runtime.updateSettings(settings => ({ ...settings, systemPrompt: text })));
  return <div className="ai-settings-page">
    {onboarding && <PageHeader
      title={translate("ai.settings.onboarding")}
      description={translate("ai.settings.description")}
    />}
    <div className="ai-settings">
      {runtime.error && <p className="ai-settings__feedback is-error" role="alert">{text(runtime.error)}</p>}
      {runtime.settingsWrites > 0 && <p className="ai-settings__feedback" role="status">{translate("ai.settings.saving")}</p>}
      <div className="ai-settings__callout">
        <p>{translate("ai.settings.privacy")}</p>
        <p>{translate("ai.settings.switchNotice")}</p>
      </div>
      <section className="ai-settings__section" aria-labelledby="ai-supplier-title">
        <header className="ai-settings__section-header">
          <div>
            <h2 id="ai-supplier-title">{translate("ai.settings.provider")}</h2>
            <p>{translate("ai.settings.providerHelp")}</p>
          </div>
          <div className="ai-settings__section-header-actions">
            <span className="ai-settings__count">{runtime.settings.providers.length}</span>
            <Button size="sm" onClick={openAdd}>{translate("ai.settings.add")}</Button>
          </div>
        </header>
        {runtime.settings.providers.length === 0 ? (
          <p className="ai-settings__empty">{translate("ai.settings.noProviders")}</p>
        ) : (
          <ul className="ai-settings__providers">
            {runtime.settings.providers.map(item => (
              <li key={item.id} className="ai-settings__provider-card">
                <div className="ai-settings__provider-header">
                  <div className="ai-settings__provider-identity">
                    <strong>{item.name}</strong>
                    {!presetFor(item) && <span className="ai-settings__badge">{item.format}</span>}
                  </div>
                  <div className="ai-settings__section-actions">
                    <Button variant="secondary" size="sm" onClick={() => openEdit(item)}>{translate("ai.settings.edit")}</Button>
                    <Button variant="danger" size="sm" disabled={busy} onClick={() => failure(runtime, removeProvider(item.id))}>{translate("ai.settings.delete")}</Button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <Modal
          open={editorOpen}
          title={isEditing ? translate("ai.settings.editProvider") : translate("ai.settings.addProvider")}
          onClose={closeEditor}
          closeButtonLabel={translate("ai.settings.close")}
          data-testid="ai-supplier-editor"
        >
          <form className="ai-settings__form ai-settings__supplier-editor" onSubmit={event => { event.preventDefault(); void save(); }}>
            <p className="ai-settings__hint">{translate("ai.settings.providerFields")}</p>
            <div className="ai-settings__form-grid">
              <div className="ai-settings__field">
                <label htmlFor="ai-provider-choice">{translate("ai.settings.provider")}</label>
                <select id="ai-provider-choice" aria-label={translate("ai.settings.provider")} className="ai-settings__control" value={providerChoice} disabled={busy} onChange={event => {
                  const choice = event.target.value;
                  setProviderChoice(choice);
                  const preset = PROVIDER_PRESETS.find(item => item.name === choice);
                  setProvider(current => ({ ...current, ...(preset ?? { name: "", format: "completions" as const, baseUrl: "" }) }));
                }}>{PROVIDER_PRESETS.map(preset => <option key={preset.name} value={preset.name}>{preset.name}</option>)}<option value="custom">{translate("ai.settings.customProvider")}</option></select>
              </div>
              {providerChoice === "custom" && <>
                <div className="ai-settings__field">
                  <label htmlFor="ai-provider-name">{translate("ai.settings.name")}</label>
                  <input id="ai-provider-name" className="ai-settings__control" maxLength={200} value={provider.name} onChange={event => setProvider({ ...provider, name: event.target.value })} required />
                </div>
                <div className="ai-settings__field">
                  <label htmlFor="ai-provider-format">{translate("ai.settings.apiFormat")}</label>
                  <select id="ai-provider-format" aria-label={translate("ai.settings.apiFormat")} className="ai-settings__control" value={provider.format} onChange={event => setProvider({ ...provider, format: event.target.value as ApiFormat })}><option value="completions">OpenAI Chat Completions</option><option value="responses">OpenAI Responses</option><option value="messages">Anthropic Messages</option><option value="gemini">Gemini</option></select>
                </div>
                <div className="ai-settings__field is-wide">
                  <label htmlFor="ai-provider-baseurl">{translate("ai.settings.baseUrl")}</label>
                  <input id="ai-provider-baseurl" className="ai-settings__control" type="url" maxLength={2000} value={provider.baseUrl} onChange={event => setProvider({ ...provider, baseUrl: event.target.value })} required />
                </div>
              </>}
              <div className="ai-settings__field">
                <label htmlFor="ai-provider-key">API Key</label>
                <input id="ai-provider-key" className="ai-settings__control" type="password" maxLength={10000} autoComplete="off" value={provider.apiKey} onChange={event => setProvider({ ...provider, apiKey: event.target.value })} required />
              </div>
            </div>
            <div className="ai-settings__section-actions">
              <Button type="submit" disabled={busy}>{isEditing ? translate("ai.settings.saveChanges") : translate("ai.settings.addProvider")}</Button>
            </div>
          </form>
        </Modal>
      </section>
      {!onboarding && <>
        <section className="ai-settings__section" aria-labelledby="ai-prompt-title">
          <header className="ai-settings__section-header">
            <div>
              <h2 id="ai-prompt-title">{translate("ai.settings.systemPrompt")}</h2>
              <p>{translate("ai.settings.promptHint")}</p>
            </div>
          </header>
          <div className="ai-settings__field is-wide">
            <label htmlFor="ai-system-prompt">{translate("ai.settings.systemPrompt")}</label>
            <textarea id="ai-system-prompt" className="ai-settings__control" rows={12} maxLength={2000000} value={prompt} onChange={event => setPrompt(event.target.value)} />
          </div>
          <div className="ai-settings__section-actions">
            <Button onClick={() => savePrompt(prompt)}>{translate("ai.settings.savePrompt")}</Button>
          </div>
        </section>
        <section className="ai-settings__section" aria-labelledby="ai-tools-title">
          <header className="ai-settings__section-header">
            <div>
              <h2 id="ai-tools-title">{translate("ai.settings.tools")}</h2>
              <p>{translate("ai.settings.toolsHelp")}</p>
            </div>
            <span className="ai-settings__count">{runtime.tools.all().length}</span>
          </header>
          <ul className="ai-settings__providers">
            {runtime.tools.all().map(tool => (
              <li key={tool.id} className="ai-settings__provider-card">
                <label className="ai-settings__checkbox">
                  <input type="checkbox" disabled={tool.id === "tools_refresh" || runtime.settingsWrites > 0} checked={!runtime.settings.disabledTools.includes(tool.id)} onChange={event => { const enabled = event.target.checked; failure(runtime, runtime.updateSettings(settings => ({ ...settings, disabledTools: enabled ? settings.disabledTools.filter(id => id !== tool.id) : [...new Set([...settings.disabledTools, tool.id])] }))); }} />
                  <span>{tool.id} · {tool.source} · {tool.available() ? translate("ai.settings.available") : translate("ai.settings.offline")}<small>{tool.description}</small></span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      </>}
      {onboarding && <div className="ai-settings__section-actions"><Button onClick={() => failure(runtime, runtime.updateSettings(settings => ({ ...settings, configured: true })))}>{runtime.settings.providers.length ? translate("ai.settings.finish") : translate("ai.settings.skip")}</Button></div>}
    </div>
  </div>;
}
export function AiGate({ runtime, children }: { runtime: AiRuntime; children?: ReactNode }) {
  useAi(runtime);
  return !runtime.settings.enabled || runtime.settings.configured ? <>{children}</> : <AiSettings runtime={runtime} onboarding/>;
}
export function SessionActions({ runtime }: { runtime: AiRuntime }) {
  const { t: translate } = usePluginI18n(); useAi(runtime); return <button disabled={!runtime.ready} onClick={() => failure(runtime, runtime.create())}>{translate("ai.settings.newSession")}</button>; }
