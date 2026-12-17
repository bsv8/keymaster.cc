import type { I18nText } from "@keymaster/contracts";
import { aiErrorText } from "./displayError.js";
import { AppLink, usePluginI18n } from "@keymaster/runtime";
import { Children, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowDown, ArrowRight, Check, ChevronRight, Copy, Cpu, Lightbulb, LoaderCircle, Plus, Search, Square, Wrench, X } from "lucide-react";
import { router } from "@keymaster/runtime";
import type { AiRuntime, ConversationSummary } from "./runtime.js";
import { listModels } from "./providers.js";
import type { Conversation, Message, Model } from "./types.js";

function useAi(runtime: AiRuntime) { useSyncExternalStore(runtime.subscribe, runtime.snapshot, runtime.snapshot); }
function run(runtime: AiRuntime, operation: Promise<unknown>) { void operation.catch(error => runtime.report(error)); }
function time(locale: string, at?: number) {
  if (at === undefined || !Number.isFinite(new Date(at).getTime())) return null;
  return <time dateTime={new Date(at).toISOString()} title={new Date(at).toLocaleString(locale)}>{new Date(at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })}</time>;
}
function CopyButton({ value, label, onError }: { value: string; label?: string; onError(error: unknown): void }) {
  const { t: translate } = usePluginI18n();
  const copyLabel = label ?? translate("ai.chat.copy");
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return <button type="button" className="ai-copy" aria-label={copied ? translate("ai.chat.copied") : copyLabel} title={copied ? translate("ai.chat.copied") : copyLabel} onClick={() => {
    void (async () => {
      if (!navigator.clipboard) throw new Error(translate("ai.chat.copyUnsupported"));
      await navigator.clipboard.writeText(value); setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1800);
    })().catch(onError);
  }}>{copied ? <Check size={12}/> : <Copy size={12}/>}<span>{copied ? translate("ai.chat.copied") : copyLabel}</span></button>;
}
function Markdown({ text, runtime }: { text: string; runtime: AiRuntime }) {
  const { t } = usePluginI18n();
  return <div className="ai-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
    a: ({ href, children }) => href ? <AppLink to={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{children}</AppLink> : <span>{children}</span>,
    // Model output must not silently load third-party images/tracking URLs.
    img: ({ alt }) => <span className="ai-image-description">[{t("ai.chat.image")}{alt ? `：${alt}` : ""}]</span>,
    table: ({ children }) => <div className="ai-table-wrap"><table>{children}</table></div>,
    pre: ({ children }) => {
      const code = Children.toArray(children).find(isValidElement) as ReactElement<{ children?: ReactNode; className?: string }> | undefined;
      const value = String(code?.props.children ?? "").replace(/\n$/, "");
      const language = code?.props.className?.replace(/^language-/, "") ?? t("ai.chat.code");
      return <div className="ai-code-block"><header><span>{language}</span><CopyButton value={value} onError={error => runtime.report(error)}/></header><pre>{children}</pre></div>;
    },
  }}>{text}</ReactMarkdown></div>;
}
interface Turn { id: string; user?: Message; items: Message[] }
function turns(messages: Message[]): Turn[] {
  const result: Turn[] = [];
  for (const message of messages) {
    if (message.role === "user" || !result.length) result.push({ id: message.id, ...(message.role === "user" ? { user: message } : {}), items: [] });
    if (message.role !== "user") result[result.length - 1]!.items.push(message);
  }
  return result;
}
function TurnUsage({ items }: { items: Message[] }) {
  const assistants = items.filter(item => item.role === "assistant");
  const parts: string[] = [];
  for (const [key, label] of [["inputTokens", "in"], ["outputTokens", "out"], ["cacheReadTokens", "cache R"], ["cacheWriteTokens", "cache W"], ["costUsd", "USD"]] as const) {
    // Aggregate only when every response reports this field. Unknown is not zero.
    if (!assistants.length || !assistants.every(item => item.usage?.[key] !== undefined)) continue;
    const value = assistants.reduce((sum, item) => sum + item.usage![key]!, 0);
    parts.push(key === "costUsd" ? `$${value.toLocaleString("en-US", { maximumFractionDigits: 6 })}` : `${value.toLocaleString("en-US")} ${label}`);
  }
  return parts.length ? <span className="ai-usage">{parts.join(" · ")}</span> : null;
}
function ResultShow({ item, calls, runtime, conversationId }: { item: Message; calls: NonNullable<Message["calls"]>; runtime: AiRuntime; conversationId: string }) {
  const { t: translate } = usePluginI18n();
  const call = calls.find(call => call.id === item.callId);
  const output = JSON.parse(item.content);
  if (output?.status !== "shown" || !call) return <div className="ai-result-status" role="status">result_show · {output?.error ?? translate("ai.chat.resultUnavailable")}</div>;
  // The call arguments are the immutable snapshot, not the artifact's latest revision.
  const args = JSON.parse(call.arguments);
  return <button type="button" className="ai-result-reshow" onClick={() => {
    try { runtime.openArtifact(conversationId, { id: output.tabId, title: args.title, html: args.html }); }
    catch (error) { runtime.report(error); }
  }}><Wrench size={12}/><span>{translate("ai.chat.showAgain")} · {args.title}</span></button>;
}
function Process({ items, durationMs, runtime, defaultExpanded = false }: { items: Message[]; durationMs?: number; runtime: AiRuntime; defaultExpanded?: boolean }) {
  const { t: translate } = usePluginI18n();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const calls = items.flatMap(item => item.calls ?? []);
  const answered = new Set(items.filter(item => item.role === "tool").map(item => item.callId));
  const messages = items.filter(item => item.role === "assistant").length;
  const summary = [messages ? translate("ai.chat.messageCount", { count: messages }) : null, calls.length ? translate("ai.chat.toolCallCount", { value1: calls.length }) : null, durationMs !== undefined ? `耗时 ${durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1).replace(/\.0$/, "")}s`}` : null].filter(Boolean).join(" · ");
  return <details className="ai-process" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary aria-label={[translate("ai.chat.processDetails"), summary].filter(Boolean).join(" · ")}><ChevronRight size={12}/><span>{summary || translate("ai.chat.processCount", { count: items.length })}</span></summary><div className="ai-process-body">
    {items.map(item => item.role === "tool" && item.name === "result_show" ? null : item.role === "tool" ? <details className="ai-tool-result" key={item.id}><summary><ChevronRight size={12}/><Wrench size={12}/><span>{item.name}</span></summary><div>{calls.find(call => call.id === item.callId) && <><small>{translate("ai.chat.arguments")}</small><pre>{calls.find(call => call.id === item.callId)!.arguments}</pre></>}<small>{translate("ai.chat.result")}</small><pre>{item.content}</pre></div></details> : item.content ? <div className="ai-process-message" key={item.id}><small>{item.model ?? "AI"}</small><Markdown text={item.content} runtime={runtime}/></div> : null)}
    {calls.filter(call => !answered.has(call.id)).map(call => call.name === "result_show" ? <div className="ai-result-status" role="status" key={call.id}>result_show · {translate("ai.chat.waitResult")}</div> : <details className="ai-tool-result" key={call.id}><summary><ChevronRight size={12}/><Wrench size={12}/><span>{call.name} · {translate("ai.chat.waitResult")}</span></summary><pre>{call.arguments}</pre></details>)}
  </div></details>;
}
const MessageTurn = memo(function MessageTurn({ turn, runtime, running, conversationId }: { turn: Turn; runtime: AiRuntime; running: boolean; conversationId: string }) {
  const { t, language } = usePluginI18n();
  const last = turn.items[turn.items.length - 1];
  const answer = last?.role === "assistant" && !last.calls?.length ? last : undefined;
  const process = turn.items.filter(item => item !== answer);
  const calls = turn.items.flatMap(item => item.calls ?? []);
  const results = turn.items.filter(item => item.role === "tool" && item.name === "result_show");
  return <section className="ai-turn">
    {turn.user && <div className="ai-user-message"><div className="ai-user-bubble">{turn.user.content}</div><div className="ai-user-actions"><CopyButton value={turn.user.content} onError={error => runtime.report(error)}/>{time(language(), turn.user.createdAt)}</div></div>}
    {process.length > 0 && <Process key={answer ? "answered" : "unanswered"} items={process} durationMs={answer?.durationMs} runtime={runtime} defaultExpanded={!answer}/>}
    {results.map(item => <ResultShow key={item.id} item={item} calls={calls} runtime={runtime} conversationId={conversationId}/>)}
    {answer && <article className="ai-answer">{answer.model && <div className="ai-model-label">{answer.model}</div>}<Markdown text={answer.content} runtime={runtime}/><footer><TurnUsage items={turn.items}/><div className="ai-answer-actions"><CopyButton value={answer.content} onError={error => runtime.report(error)}/>{time(language(), answer.createdAt)}</div></footer></article>}
    {running && <div className="ai-running" role="status"><LoaderCircle size={13} className="ai-spin"/><span>{t("ai.chat.processing")}</span></div>}
  </section>;
});

function ModelControls({ runtime, conversation }: { runtime: AiRuntime; conversation: Conversation }) {
  const { t: translate, text } = usePluginI18n();
  const [menu, setMenu] = useState<"model" | "tools" | null>(null);
  const [draftProviderId, setDraftProviderId] = useState(conversation.selection.providerId);
  const [draftModel, setDraftModel] = useState(conversation.selection.model);
  const [catalogs, setCatalogs] = useState<Record<string, Model[]>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<I18nText>("");
  const [reload, setReload] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const modelTrigger = useRef<HTMLButtonElement>(null);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const busy = runtime.busy(conversation.id);
  const running = runtime.isRunning(conversation.id);
  const selection = conversation.selection;
  useEffect(() => { if (running) setMenu(null); }, [running]);
  const provider = runtime.settings.providers.find(item => item.id === draftProviderId);
  const activeProvider = runtime.settings.providers.find(item => item.id === selection.providerId);
  useEffect(() => { setDraftProviderId(selection.providerId); setDraftModel(selection.model); }, [selection.providerId, selection.model]);
  useLayoutEffect(() => {
    if (!menu) return;
    const update = () => {
      const element = (menu === "model" ? modelTrigger : toolsTrigger).current;
      if (!element) return;
      const rect = element.getBoundingClientRect();
      const width = Math.min(menu === "model" ? 360 : 340, window.innerWidth - 16);
      const left = Math.max(8, Math.min(menu === "model" ? rect.left : rect.right - width, window.innerWidth - width - 8));
      const above = rect.top >= 150 || rect.top > window.innerHeight - rect.bottom;
      setMenuStyle({ position: "fixed", width, left, maxHeight: Math.max(80, Math.min(340, (above ? rect.top : window.innerHeight - rect.bottom) - 16)), ...(above ? { bottom: window.innerHeight - rect.top + 8, top: "auto" } : { top: rect.bottom + 8, bottom: "auto" }) });
    };
    update(); window.addEventListener("resize", update); window.addEventListener("scroll", update, true);
    const observer = new ResizeObserver(update); if (root.current) observer.observe(root.current);
    return () => { observer.disconnect(); window.removeEventListener("resize", update); window.removeEventListener("scroll", update, true); };
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const click = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !popover.current?.contains(event.target as Node)) setMenu(null); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); setMenu(null); (menu === "model" ? modelTrigger : toolsTrigger).current?.focus(); } };
    document.addEventListener("pointerdown", click); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", click); document.removeEventListener("keydown", key); };
  }, [menu]);
  useEffect(() => {
    if (menu !== "model" || !provider) return;
    const controller = new AbortController(); setLoading(true); setLoadError("");
    void listModels(provider, controller.signal).then(models => {
      runtime.assertActive(); if (!controller.signal.aborted) setCatalogs(current => ({ ...current, [provider.id]: models }));
    }).catch(error => { if (!controller.signal.aborted) setLoadError(aiErrorText(error, { key: "ai.chat.modelLoadFailed", fallback: "Could not load models" })); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [menu, provider, reload, runtime]);
  async function choose(model: string) {
    if (!provider || !model.trim()) return;
    try {
      await runtime.setSelection(conversation.id, { providerId: provider.id, model: model.trim(), reasoning: provider.id === selection.providerId && model.trim() === selection.model ? selection.reasoning : "" });
      setMenu(null); modelTrigger.current?.focus();
    } catch (error) { runtime.report(error); }
  }
  const models = catalogs[draftProviderId] ?? [];
  const matched = models.filter(model => model.id.toLowerCase().includes(draftModel.toLowerCase()));
  const reasoning = catalogs[selection.providerId]?.find(model => model.id === selection.model)?.reasoning ?? [];
  const toolList = runtime.tools.all();
  const enabled = runtime.tools.enabled().length;
  return <div className="ai-toolbar" ref={root}>
    <button ref={modelTrigger} type="button" className="ai-toolbar-model" title={activeProvider ? `${activeProvider.name} · ${selection.model || translate("ai.chat.selectModel")}` : translate("ai.chat.configureProvider")} aria-label={translate("ai.chat.selectAiModel")} aria-expanded={menu === "model"} disabled={busy} onClick={() => { setDraftProviderId(activeProvider?.id || runtime.settings.providers[0]?.id || ""); setDraftModel(activeProvider ? selection.model : ""); setMenu(menu === "model" ? null : "model"); }}><Cpu size={13}/><span>{selection.model || translate("ai.chat.selectModel")}</span></button>
    <div className="ai-toolbar-spacer"/>
    {!running && <><label className={`ai-reasoning${!reasoning.length && !selection.reasoning ? " is-unavailable" : ""}`} title={reasoning.length ? translate("ai.chat.reasoning") : translate("ai.chat.reasoningUnavailable")}><Lightbulb size={13}/><select aria-label={translate("ai.chat.reasoning")} disabled={busy || (!reasoning.length && !selection.reasoning)} value={selection.reasoning} onChange={event => run(runtime, runtime.setSelection(conversation.id, { ...selection, reasoning: event.target.value }))}><option value="">{translate("ai.chat.defaultReasoning")}</option>{[...new Set([...reasoning, ...(selection.reasoning ? [selection.reasoning] : [])])].map(value => <option key={value} value={value}>{value}</option>)}</select></label>
    <button ref={toolsTrigger} type="button" title={translate("ai.chat.toolsToggle")} aria-label={translate("ai.chat.toolsToggle")} aria-expanded={menu === "tools"} onClick={() => setMenu(menu === "tools" ? null : "tools")}><Wrench size={13}/><span>{translate("ai.chat.tools")} {enabled}/{toolList.length}</span></button></>}
    {running && <button type="button" className="ai-toolbar-stop" onClick={() => runtime.stop(conversation.id)}><Square size={10} fill="currentColor"/><span>{translate("ai.chat.stop")}</span></button>}
    {menu === "model" && createPortal(<div ref={popover} style={menuStyle} className="ai-toolbar-popover ai-model-popover" role="dialog" aria-label={translate("ai.chat.selectModel")}>
      <header><strong>{translate("ai.chat.selectModel")}</strong><button type="button" aria-label={translate("ai.chat.closeModel")} onClick={() => setMenu(null)}><X size={14}/></button></header>
      {runtime.settings.providers.length ? <>
        <select aria-label={translate("ai.chat.provider")} value={draftProviderId} disabled={busy} onChange={event => { setDraftProviderId(event.target.value); setDraftModel(""); }}>{runtime.settings.providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
        <div className="ai-model-search"><Search size={14}/><input aria-label={translate("ai.chat.model")} placeholder={translate("ai.chat.modelSearch")} value={draftModel} maxLength={500} disabled={busy} onChange={event => setDraftModel(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void choose(draftModel); } }}/></div>
        {loading && <small role="status">{translate("ai.chat.loadingModels")}</small>}{loadError && <small className="ai-menu-error">{text(loadError)}</small>}
        <div className="ai-model-options" role="listbox" aria-label={translate("ai.chat.modelList")}>{matched.map(model => <button type="button" role="option" aria-selected={model.id === selection.model && draftProviderId === selection.providerId} disabled={busy} key={model.id} onClick={() => void choose(model.id)}><span>{model.id}</span>{model.id === selection.model && draftProviderId === selection.providerId && <Check size={13}/>}</button>)}</div>
        <div className="ai-model-menu-actions"><button type="button" disabled={busy || loading} onClick={() => setReload(value => value + 1)}>{translate("ai.chat.refreshModels")}</button><button type="button" disabled={busy || !draftModel.trim()} onClick={() => void choose(draftModel)}>{translate("ai.chat.useModel")}</button></div>
      </> : <p>{translate("ai.chat.noProvider")}</p>}
      <button type="button" className="ai-menu-settings" onClick={() => { setMenu(null); router.push("/settings/ai"); }}>{translate("ai.chat.providerSettings")}</button>
    </div>, root.current?.closest(".workspace-shell") ?? document.body)}
    {menu === "tools" && createPortal(<div ref={popover} style={menuStyle} className="ai-toolbar-popover ai-tools-popover" role="dialog" aria-label={translate("ai.chat.toolSettings")}><header><strong>{translate("ai.chat.aiTools")}</strong><button type="button" aria-label={translate("ai.chat.closeTools")} onClick={() => setMenu(null)}><X size={14}/></button></header><div className="ai-tool-options">{toolList.map(tool => <label key={tool.id} title={tool.description}><input type="checkbox" checked={!runtime.settings.disabledTools.includes(tool.id)} disabled={runtime.settingsWrites > 0 || tool.id === "tools_refresh"} onChange={event => { const checked = event.target.checked; run(runtime, runtime.updateSettings(settings => ({ ...settings, disabledTools: checked ? settings.disabledTools.filter(id => id !== tool.id) : [...new Set([...settings.disabledTools, tool.id])] }))); }}/><span>{tool.id}<small>{tool.source} · {tool.available() ? translate("ai.chat.available") : translate("ai.chat.offline")}</small></span></label>)}</div>{runtime.settingsWrites > 0 && <small role="status">{translate("ai.chat.saving")}</small>}<button type="button" className="ai-menu-settings" onClick={() => { setMenu(null); router.push("/settings/ai"); }}>{translate("ai.chat.moreSettings")}</button></div>, root.current?.closest(".workspace-shell") ?? document.body)}
  </div>;
}

export function SessionList({ runtime }: { runtime: AiRuntime }) {
  const { t: translate, language } = usePluginI18n();
  useAi(runtime);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ConversationSummary[] | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    const term = query.trim();
    if (!term) { setSearchResults(null); return; }
    let cancelled = false;
    const timer = setTimeout(() => {
      void runtime.searchSummaries(term, 50).then(items => { if (!cancelled) setSearchResults(items); }).catch(error => { if (!cancelled) runtime.report(error); });
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, runtime]);
  const title = (item: ConversationSummary) => item.messageCount === 0 && item.title === "新会话"
    ? translate("ai.chat.newSession") : item.title;
  const items = searchResults ?? runtime.summaries;
  return <div className="ai-session-list"><label className="ai-session-search"><Search size={13}/><input aria-label={translate("ai.chat.searchSessions")} placeholder={translate("ai.chat.searchSessions")} value={query} onChange={event => setQuery(event.target.value)}/></label>{items.map(item => <div className={`ai-session-row${runtime.selectedId === item.id ? " is-active" : ""}`} key={item.id}><button className="ai-session-select" onClick={() => run(runtime, runtime.select(item.id))} title={title(item)}><span>{runtime.isRunning(item.id) && <LoaderCircle size={11} className="ai-spin"/>}{title(item)}</span><small>{time(language(), item.updatedAt)}<span>{translate("ai.chat.messageCount", { count: item.messageCount })}</span></small></button><button className="ai-session-delete" disabled={runtime.busy(item.id)} aria-label={translate("ai.chat.deleteNamed", { value1: title(item) })} onClick={() => { if (window.confirm(translate("ai.chat.deleteConfirm"))) run(runtime, runtime.remove(item.id)); }}><X size={13}/></button></div>)}{searchResults === null && runtime.hasMoreSummaries && <button type="button" className="ai-session-load-more" disabled={loadingMore} onClick={() => { setLoadingMore(true); void runtime.listSummariesPage().catch(error => runtime.report(error)).finally(() => setLoadingMore(false)); }}>{translate("ai.chat.loadMoreSessions")}</button>}</div>;
}
export function Conversations({ runtime }: { runtime: AiRuntime }) {
  const { t: translate, text } = usePluginI18n();
  useAi(runtime); const conversation = runtime.selected();
  const selectedId = runtime.selectedId;
  useEffect(() => {
    if (selectedId && !runtime.selected()) run(runtime, runtime.loadConversation(selectedId));
  }, [runtime, selectedId]);
  return <div className="ai-chat">{runtime.error && <p className="ai-chat-error" role="alert">{text(runtime.error)}</p>}{conversation ? <ConversationBody key={conversation.id} runtime={runtime} conversation={conversation}/> : selectedId ? <div className="ai-empty"><p>{translate("ai.chat.loadingConversation")}</p></div> : <div className="ai-empty"><Cpu size={24}/><p>{translate("ai.chat.start")}</p><button type="button" onClick={() => run(runtime, runtime.create())}><Plus size={14}/>{translate("ai.chat.newSession")}</button></div>}</div>;
}
function ConversationBody({ runtime, conversation }: { runtime: AiRuntime; conversation: Conversation }) {
  const { t: translate } = usePluginI18n();
  const [text, setText] = useState("");
  const [jump, setJump] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const composing = useRef(false);
  const compositionEndedAt = useRef(0);
  const available = runtime.settings.providers.some(item => item.id === conversation.selection.providerId);
  const busy = runtime.busy(conversation.id);
  const running = runtime.isRunning(conversation.id);
  useLayoutEffect(() => { if (pinned.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [conversation.messages.length, busy]);
  useLayoutEffect(() => { if (input.current) { input.current.style.height = "0px"; input.current.style.height = `${Math.min(200, Math.max(24, input.current.scrollHeight))}px`; } }, [text]);
  function send() { if (!busy && available && conversation.selection.model && text.trim()) run(runtime, runtime.send(conversation.id, text, () => setText(""))); }
  const grouped = useMemo(() => turns(conversation.messages), [conversation.messages]);
  return <><div className="ai-transcript-wrap"><div className="ai-messages" ref={scroll} role="log" aria-label={translate("ai.chat.messages")} onScroll={() => { const element = scroll.current!; pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60; setJump(!pinned.current); }}>
    {!grouped.length && <div className="ai-start-hint">{translate("ai.chat.greeting")}</div>}
    {grouped.map((turn, index) => <MessageTurn key={turn.id} turn={turn} runtime={runtime} conversationId={conversation.id} running={running && index === grouped.length - 1}/>)}
  </div>{jump && <button type="button" className="ai-scroll-bottom" aria-label={translate("ai.chat.latest")} onClick={() => { pinned.current = true; scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" }); setJump(false); }}><ArrowDown size={15}/></button>}</div>
  <div className="ai-input-shell">
    {!available && <p className="ai-unavailable">{translate("ai.chat.sessionProviderMissing")}<button type="button" onClick={() => router.push("/settings/ai")}>{translate("ai.chat.configure")}</button></p>}
    <form className="ai-composer" onSubmit={event => { event.preventDefault(); send(); }}><textarea ref={input} aria-label={translate("ai.chat.sendToAi")} rows={1} maxLength={2000000} placeholder={running ? translate("ai.chat.processing") : translate("ai.chat.message")} value={text} onChange={event => setText(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; compositionEndedAt.current = Date.now(); }} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing && event.keyCode !== 229 && Date.now() - compositionEndedAt.current >= 100) { event.preventDefault(); send(); } }} disabled={!available || busy}/>{!running && <button className="ai-send" type="submit" disabled={busy || !available || !conversation.selection.model || !text.trim()}><ArrowRight size={15}/><span>{translate("ai.chat.send")}</span></button>}</form>
    <ModelControls runtime={runtime} conversation={conversation}/>
  </div></>;
}
