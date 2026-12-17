import { AiDisplayError, aiErrorText } from "./displayError.js";
import type { BsvNetwork, I18nText } from "@keymaster/contracts";
import { defaultSystemPrompt } from "./prompt.js";
import type { AiRepository, ConversationSummary } from "./repository.js";
import { defaultSettings } from "./repository.js";
import { complete } from "./providers.js";
import { object, string, ToolRegistry } from "./tools.js";
import { message, type Artifact, type Conversation, type Json, type Selection, type Settings } from "./types.js";

export type { ConversationSummary } from "./repository.js";

export class AiRuntime {
  // 缺省设置按显式网络查询；构造时不解析，initialize() 从仓库生效值填入。
  settings!: Settings;
  /** 已加载页的会话摘要（按 createdAt 倒序）；全文按需点读，不常驻全量。 */
  summaries: ConversationSummary[] = [];
  summariesNextCursor: string | undefined = undefined;
  selectedId: string | null = null;
  error: I18nText = "";
  readonly failures = new Map<string, I18nText>();
  ready = false;
  readonly tools = new ToolRegistry(() => this.settings.disabledTools, () => this.assertActive(), () => this.assertEnabled());
  private revision = 0;
  private listeners = new Set<() => void>();
  private running = new Map<string, AbortController>();
  private editing = new Set<string>();
  private disposed = false;
  private settingsQueue = Promise.resolve();
  private readonly loaded = new Map<string, Conversation>();
  private readonly loading = new Map<string, Promise<Conversation>>();
  private readonly knownSummaries = new Set<string>();
  settingsWrites = 0;
  constructor(private repo: AiRepository, private checkActive: () => void, private show: (conversationId: string, artifact: Artifact) => void, private closeResults: (conversationId?: string) => void, private network: () => BsvNetwork) {
    this.tools.register({ id: "tools_refresh", source: "系统", description: "刷新当前动态工具清单，开始新会话或工具不可用时先调用。", parameters: object(), available: () => true, execute: async () => this.tools.enabled().map(tool => ({ name: tool.id, description: tool.description, source: tool.source, parameters: tool.parameters })) });
    this.tools.register({ id: "result_show", source: "系统", description: "展示单文件 HTML，整个钱包只复用一个结果 Tab，替换当前展示，可手工关闭；会话中的重新展示按钮可回看每次调用的 HTML。CSS/JS 必须内嵌，不允许外部资源、钱包 API 或加载时自动提交。桥：await window.keymasterAI.ready; await window.keymasterAI.submit({action:'选择',values:{...}})。反馈以 kind=ai_tab_feedback 用户消息回到本会话。提供 tabId 更新，省略则创建。", parameters: object({ title: string(120), html: string(1_000_000), tabId: string(100) }, ["title", "html"]), available: () => true, execute: async (args, context) => {
      const conversation = this.get(context.conversationId);
      const existing = args.tabId ? conversation.artifacts.find(item => item.id === args.tabId) : undefined;
      if (args.tabId && !existing) throw new AiDisplayError("tabMissing", "该 Tab 不属于本会话或不存在");
      const artifact: Artifact = { id: existing?.id ?? crypto.randomUUID(), title: args.title as string, html: args.html as string };
      const artifacts = existing ? conversation.artifacts.map(item => item.id === existing.id ? artifact : item) : [...conversation.artifacts, artifact];
      const next = { ...conversation, artifacts };
      await this.persist(next); context.signal.throwIfAborted(); this.show(conversation.id, artifact);
      return { tabId: artifact.id, status: "shown" };
    } });
  }
  assertActive() { if (this.disposed) throw new AiDisplayError("inactive", "AI 会话已失效"); this.checkActive(); }
  assertEnabled() { this.assertActive(); if (!this.settings.enabled) throw new AiDisplayError("disabled", "AI 已关闭"); }
  disable() {
    for (const controller of this.running.values()) controller.abort();
    this.closeResults();
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.revision;
  changed = () => { this.revision++; for (const listener of this.listeners) listener(); };
  report(error: unknown) { if (this.disposed) return; this.error = aiErrorText(error, { key: "ai.error.operation", fallback: "AI operation failed." }); this.changed(); }
  get hasMoreSummaries() { return this.summariesNextCursor !== undefined; }
  private summaryOf(conversation: Conversation, updatedAt: number): ConversationSummary {
    return { id: conversation.id, createdAt: conversation.createdAt, updatedAt, messageCount: conversation.messages.length, title: conversation.title, selection: { ...conversation.selection }, systemPrompt: conversation.systemPrompt };
  }
  private upsertSummary(summary: ConversationSummary, prepend = false) {
    this.knownSummaries.add(summary.id);
    if (prepend) {
      this.summaries = [summary, ...this.summaries.filter(item => item.id !== summary.id)];
    } else if (this.summaries.some(item => item.id === summary.id)) {
      this.summaries = this.summaries.map(item => item.id === summary.id ? summary : item);
    } else {
      this.summaries = [...this.summaries, summary].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    }
  }
  async initialize() {
    const [settings, page] = await Promise.all([this.repo.settings(), this.repo.conversationSummariesPage({ limit: 50 })]);
    this.assertActive();
    this.settings = settings;
    this.summaries = page.items;
    this.summariesNextCursor = page.nextCursor;
    for (const item of this.summaries) this.knownSummaries.add(item.id);
    const url = new URL(window.location.href);
    const ai = url.searchParams.get("ai");
    if (ai === "true" || ai === "false") {
      await this.updateSettings(current => ({ ...current, enabled: ai === "true" }));
      url.searchParams.delete("ai");
      window.history.replaceState(window.history.state, "", url);
    }
    this.selectedId = this.summaries[0]?.id ?? null;
    this.ready = true; this.changed();
  }
  private repair(conversation: Conversation) {
    const answered = new Set(conversation.messages.filter(m => m.role === "tool").map(m => m.callId));
    const missing = conversation.messages.flatMap(m => m.calls ?? []).filter(call => !answered.has(call.id));
    return missing.length ? { ...conversation, messages: [...conversation.messages, ...missing.map(call => ({ ...message("tool", JSON.stringify({ error: "执行被中断，结果未知；没有自动重试。请重新查询业务状态。" })), callId: call.id, name: call.name }))] } : conversation;
  }
  /** 已点读的全文会话（未加载时为 undefined，聊天视图据此触发 loadConversation）。 */
  selected() { return this.selectedId ? this.loaded.get(this.selectedId) : undefined; }
  get(id: string) { const item = this.loaded.get(id); if (!item) throw new AiDisplayError("conversationMissing", "AI 会话不存在"); return item; }
  /** 点读全文并在载入时修复悬空工具调用（有修复则回写）。已加载的会话直接复用。 */
  async loadConversation(id: string): Promise<Conversation> {
    this.assertActive();
    const cached = this.loaded.get(id);
    if (cached) return cached;
    const pending = this.loading.get(id);
    if (pending) return pending;
    const promise = this.loadConversationUncached(id);
    this.loading.set(id, promise);
    try { return await promise; } finally { if (this.loading.get(id) === promise) this.loading.delete(id); }
  }
  private async loadConversationUncached(id: string): Promise<Conversation> {
    this.assertActive();
    const raw = await this.repo.conversation(id);
    this.assertActive();
    if (!raw) throw new AiDisplayError("conversationMissing", "AI 会话不存在");
    // Repair at load time only; other conversations are not decrypted here.
    const repaired = this.repair(raw);
    if (repaired !== raw) await this.repo.saveConversation(repaired);
    this.assertActive();
    this.loaded.set(id, repaired);
    const existing = this.summaries.find(item => item.id === id);
    this.upsertSummary(this.summaryOf(repaired, repaired !== raw ? Date.now() : existing?.updatedAt ?? repaired.createdAt));
    this.changed();
    return repaired;
  }
  async select(id: string) {
    this.assertActive();
    if (!this.loaded.has(id) && !this.knownSummaries.has(id)) throw new AiDisplayError("conversationMissing", "AI 会话不存在");
    this.selectedId = id; this.error = ""; this.changed();
    if (!this.loaded.has(id)) await this.loadConversation(id);
  }
  /** 取下一页摘要并合并进列表状态；无游标时返回空页。 */
  async listSummariesPage(): Promise<ConversationSummary[]> {
    this.assertActive();
    const cursor = this.summariesNextCursor;
    if (!cursor) return [];
    const page = await this.repo.conversationSummariesPage({ cursor, limit: 50 });
    this.assertActive();
    this.summariesNextCursor = page.nextCursor;
    for (const item of page.items) this.upsertSummary(item);
    this.changed();
    return page.items;
  }
  /** 按标题搜索摘要（仓储只扫描摘要行，不解密消息）。 */
  async searchSummaries(query: string, limit = 50): Promise<ConversationSummary[]> {
    this.assertActive();
    const items = await this.repo.findConversationSummaries(query, limit);
    this.assertActive();
    for (const item of items) this.knownSummaries.add(item.id);
    return items;
  }
  busy(id: string) { return this.running.has(id) || this.editing.has(id); }
  isRunning(id: string) { return this.running.has(id); }
  updateSettings(update: (settings: Settings) => Settings) {
    this.assertActive(); this.settingsWrites++; this.changed();
    const result = this.settingsQueue.then(async () => {
      this.assertActive();
      const next = update(this.settings);
      await this.repo.saveSettings(this.settings, next); this.assertActive();
      this.settings = next;
      if (!next.enabled) this.disable();
      for (const [id, controller] of this.running) {
        const selection = this.loaded.get(id)?.selection ?? this.summaries.find(item => item.id === id)?.selection;
        if (selection && !next.providers.some(provider => provider.id === selection.providerId)) controller.abort();
      }
      this.changed(); this.tools.changed();
    });
    const tracked = result.finally(() => { this.settingsWrites--; if (!this.disposed) this.changed(); });
    this.settingsQueue = tracked.catch(() => undefined);
    return tracked;
  }
  resetSettings() {
    this.assertActive(); this.settingsWrites++; this.changed();
    const result = this.settingsQueue.then(async () => {
      this.assertActive();
      await this.repo.resetSettings();
      this.assertActive();
      this.settings = defaultSettings(this.network());
      this.disable();
      this.changed(); this.tools.changed();
    });
    const tracked = result.finally(() => { this.settingsWrites--; if (!this.disposed) this.changed(); });
    this.settingsQueue = tracked.catch(() => undefined);
    return tracked;
  }
  async create() {
    this.assertActive();
    const conversation: Conversation = { version: 1, id: crypto.randomUUID(), title: "新会话", createdAt: Date.now(), selection: { ...this.settings.defaults }, systemPrompt: this.settings.systemPrompt, messages: [], artifacts: [] };
    await this.repo.saveConversation(conversation); this.assertActive();
    this.loaded.set(conversation.id, conversation);
    this.upsertSummary(this.summaryOf(conversation, conversation.createdAt), true);
    this.selectedId = conversation.id; this.changed();
    return conversation;
  }
  async setSelection(id: string, selection: Selection) {
    this.assertActive();
    if (this.busy(id)) throw new AiDisplayError("stopBeforeSwitch", "请先停止当前回复再切换模型");
    if (!this.loaded.has(id) && !this.knownSummaries.has(id)) throw new AiDisplayError("conversationMissing", "AI 会话不存在");
    this.editing.add(id); this.changed();
    try {
      await this.updateSettings(settings => ({ ...settings, defaults: { ...selection } }));
      const conversation = this.loaded.has(id) ? this.get(id) : await this.loadConversation(id);
      await this.persist({ ...conversation, selection: { ...selection } });
    } finally { this.editing.delete(id); if (!this.disposed) this.changed(); }
  }
  private async persist(conversation: Conversation) {
    this.assertActive(); await this.repo.saveConversation(conversation); this.assertActive();
    this.loaded.set(conversation.id, conversation);
    this.upsertSummary(this.summaryOf(conversation, Date.now()));
    this.changed();
  }
  async remove(id: string) {
    if (this.busy(id)) throw new AiDisplayError("stopBeforeRemove", "请先停止该会话");
    this.assertActive(); await this.repo.deleteConversation(id); this.assertActive();
    this.closeResults(id); this.loaded.delete(id); this.knownSummaries.delete(id);
    this.summaries = this.summaries.filter(item => item.id !== id);
    if (this.selectedId === id) this.selectedId = this.summaries[0]?.id ?? this.loaded.keys().next().value ?? null;
    this.changed();
  }
  openArtifact(id: string, artifact: Artifact) { this.assertEnabled(); this.show(id, artifact); }
  stop(id: string) { this.running.get(id)?.abort(); }
  async send(id: string, text: string, onAccepted?: () => void): Promise<void> {
    this.assertEnabled();
    if (!this.loaded.has(id)) await this.loadConversation(id);
    const initial = this.get(id);
    const provider = this.settings.providers.find(item => item.id === initial.selection.providerId);
    if (!provider || !initial.selection.model) throw new AiDisplayError("setup", "请配置供应商并选择模型");
    if (this.busy(id)) throw new AiDisplayError("busy", "该会话正在处理，请稍后再提交");
    if (!text.trim()) return;
    const startedAt = performance.now();
    const controller = new AbortController(); this.running.set(id, controller); this.failures.delete(id); this.error = ""; this.changed();
    try {
      await this.persist({ ...initial, title: initial.messages.length ? initial.title : text.slice(0, 36), messages: [...initial.messages, message("user", text)] });
      onAccepted?.();
      for (let round = 0; round < 24; round++) {
        this.assertActive(); controller.signal.throwIfAborted();
        const answer = await complete(provider, this.get(id), this.tools.enabled(), controller.signal);
        this.assertActive(); controller.signal.throwIfAborted();
        const assistant = { ...message("assistant", answer.content), model: this.get(id).selection.model, durationMs: Math.round(performance.now() - startedAt), ...(answer.usage ? { usage: answer.usage } : {}), ...(answer.calls.length ? { calls: answer.calls } : {}), ...(answer.continuation ? { continuation: answer.continuation } : {}) };
        await this.persist({ ...this.get(id), messages: [...this.get(id).messages, assistant] });
        if (!answer.calls.length) return;
        for (const call of answer.calls) {
          let output: unknown;
          try { output = await this.tools.execute(call.name, call.arguments, { conversationId: id, signal: controller.signal }); }
          catch (error) { output = { error: error instanceof Error ? error.message : "工具执行失败" }; }
          this.assertActive();
          let content = JSON.stringify(output ?? null, (_key, value) => typeof value === "bigint" ? value.toString() : value);
          if (content.length > 200_000) content = JSON.stringify({ executed: true, resultOmitted: true, error: "工具已返回，但结果过大，未向模型完整发送。不要重试有副作用的操作；请查询状态，或缩小只读查询范围/使用分页。" });
          await this.persist({ ...this.get(id), messages: [...this.get(id).messages, { ...message("tool", content), callId: call.id, name: call.name }] });
        }
      }
      throw new AiDisplayError("toolLimit", "本轮工具调用较多，已暂停；请检查结果后再继续");
    } catch (error) {
      if (!this.disposed) {
        this.assertActive();
        const current = this.loaded.get(id);
        if (current) {
          const repaired = this.repair(current);
          if (repaired !== current) await this.persist(repaired);
        }
      }
      const failure = controller.signal.aborted ? new AiDisplayError("aborted", "AI 执行已停止；已提交的业务操作不因此回滚") : error;
      if (!this.disposed) this.failures.set(id, aiErrorText(failure, { key: "ai.error.run", fallback: "AI processing failed." }));
      throw failure;
    } finally { this.running.delete(id); if (!this.disposed) this.changed(); }
  }
  async feedback(id: string, tabId: string, payload: { action: string; values: Record<string, Json> }) {
    this.assertActive();
    const conversation = this.loaded.has(id) ? this.get(id) : await this.loadConversation(id);
    if (!conversation.artifacts.some(item => item.id === tabId)) throw new AiDisplayError("tabExpired", "结果 Tab 已失效");
    await new Promise<void>((resolve, reject) => {
      void this.send(id, JSON.stringify({ kind: "ai_tab_feedback", tabId, ...payload }), resolve).catch(error => { this.report(error); reject(error); });
    });
  }
  dispose() {
    if (this.disposed) return; this.disposed = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear(); this.editing.clear(); this.failures.clear(); this.closeResults(); this.tools.dispose(); this.repo.dispose();
    // 释放供应商密钥；缺省重建需要显式网络（此时身份可能已失效），留给下一次 initialize。
    if (this.settings) this.settings = { ...this.settings, providers: [] };
    this.summaries = []; this.summariesNextCursor = undefined; this.loaded.clear(); this.loading.clear(); this.knownSummaries.clear();
    this.selectedId = null; this.listeners.clear();
  }
  /** 当前钱包网络的缺省系统提示；恢复提示词时使用，不猜测网络。 */
  systemPromptDefault(): string {
    return defaultSystemPrompt(this.network());
  }
}
