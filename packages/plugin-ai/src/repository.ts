import type { BsvNetwork, SqliteDomainClient, SqliteRow, SqliteStep, VaultLocalSecretService, VaultSealedSecret } from "@keymaster/contracts";
import { getAiDefaults } from "@keymaster/contracts";
import { assertCursorQuery, decodePluginCursor, encodePluginCursor } from "@keymaster/runtime/storage";
import type { Artifact, Conversation, Message, Selection, Settings } from "./types.js";
import { recoverConversation, recoverSettings } from "./recovery.js";

export function defaultSettings(network: BsvNetwork): Settings {
  const defaults = getAiDefaults(network);
  return { version: 1, configured: defaults.configured, enabled: defaults.enabled, providers: [], defaults: { ...defaults.defaults }, systemPrompt: defaults.systemPrompt, disabledTools: [...defaults.disabledTools] };
}

/** 会话摘要（列表只读摘要行，不读消息正文）。 */
export interface ConversationSummary {
  id: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  title: string;
  selection: Selection;
  systemPrompt: string;
}

const SETTINGS_KEYS = ["configured", "enabled", "providers", "defaults", "systemPrompt", "disabledTools"] as const;
type AiSettingsKey = (typeof SETTINGS_KEYS)[number];
const CONVERSATIONS_QUERY = "ai-conversations-v1";
const DOMAIN = "ai";

interface SettingsRow { key: string; sealed: VaultSealedSecret; revision: number }
interface ConversationRow { sessionId: string; createdAtMs: number; updatedAtMs: number; messageCount: number; revision: number; sealedSummary: VaultSealedSecret }
interface MessageRow { sessionId: string; seq: number; messageId: string; sealed: VaultSealedSecret }
interface ArtifactRow { sessionId: string; artifactId: string; sealed: VaultSealedSecret }
interface SummaryPayload { title: string; selection: Selection; systemPrompt: string }
interface ConversationsCursorPayload { q: string; createdAtMs: number; sessionId: string }
interface ConversationSnapshot { revision: number; summaryJson: string; messages: Map<number, string>; artifacts: Map<string, string> }

function conflictError(): Error {
  return new Error("AI 会话或设置已被其它钱包窗口修改，请重新载入后继续；没有覆盖其它窗口的数据");
}

function validConversationId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) throw new Error("AI 会话标识无效");
  return id;
}

function summaryJsonOf(conversation: Conversation): string {
  return JSON.stringify({ title: conversation.title, selection: conversation.selection, systemPrompt: conversation.systemPrompt, createdAt: conversation.createdAt });
}

function makeSnapshot(revision: number, conversation: Conversation): ConversationSnapshot {
  return {
    revision,
    summaryJson: summaryJsonOf(conversation),
    messages: new Map(conversation.messages.map((item, seq) => [seq, JSON.stringify(item)] as const)),
    artifacts: new Map(conversation.artifacts.map(item => [item.id, JSON.stringify(item)] as const)),
  };
}

function settingsRowFromSql(row: SqliteRow): SettingsRow {
  return { key: String(row.key), sealed: JSON.parse(String(row.sealed_json)) as VaultSealedSecret, revision: Number(row.revision) };
}

function conversationRowFromSql(row: SqliteRow): ConversationRow {
  return {
    sessionId: String(row.session_id),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    messageCount: Number(row.message_count),
    revision: Number(row.revision),
    sealedSummary: JSON.parse(String(row.sealed_summary_json)) as VaultSealedSecret,
  };
}

/**
 * AI 仓储：设置逐字段分行密封，会话摘要/消息/附件分表密封。
 * 连接由钱包装配统一调度（共享、生命周期所有），本仓储 dispose 只清内存
 * 状态并丢弃引用，不关闭连接。密封/解封仍经 Vault 按用途作用域完成。
 */
export function createAiRepository(client: SqliteDomainClient, secrets: VaultLocalSecretService, assertActive: () => void, network: () => BsvNetwork) {
  let activeClient: SqliteDomainClient | null = client;
  const db = (): SqliteDomainClient => {
    if (!activeClient) throw new Error("AI repository disposed");
    return activeClient;
  };
  let writes = Promise.resolve();
  const pendingPlaintext = new Set<Uint8Array>();
  let overrides: Partial<Settings> = {};
  const observedSettings = new Map<string, number>();
  const observedSummaries = new Map<string, number>();
  const snapshots = new Map<string, ConversationSnapshot>();

  function enqueue(operation: () => Promise<void>) {
    const result = writes.then(operation);
    writes = result.catch(() => undefined);
    return result;
  }

  async function sealRaw(scope: string, json: string): Promise<VaultSealedSecret> {
    const bytes = new TextEncoder().encode(json);
    pendingPlaintext.add(bytes);
    try {
      const sealed = await secrets.seal(scope, bytes);
      assertActive();
      return sealed;
    } finally { bytes.fill(0); pendingPlaintext.delete(bytes); }
  }
  const sealJson = (scope: string, value: unknown) => sealRaw(scope, JSON.stringify(value));

  async function openJson<T>(scope: string, sealed: VaultSealedSecret): Promise<T> {
    assertActive();
    const bytes = await secrets.open(scope, sealed);
    try {
      assertActive();
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
    } finally { bytes.fill(0); }
  }

  const settingsScope = (key: string) => `keymaster.ai/settings/${key}`;
  const summaryScope = (id: string) => `keymaster.ai/conversations/${id}/summary`;
  const messageScope = (id: string, seq: number) => `keymaster.ai/conversations/${id}/messages/${seq}`;
  const artifactScope = (id: string, artifactId: string) => `keymaster.ai/conversations/${id}/artifacts/${artifactId}`;

  async function readSummaryRows(payload: ConversationsCursorPayload | undefined, fetchCount: number): Promise<ConversationRow[]> {
    assertActive();
    const rows = payload
      ? await db().query(DOMAIN, "ai.listConversationsAfter", [network(), payload.createdAtMs, payload.sessionId, fetchCount])
      : await db().query(DOMAIN, "ai.listConversationsFirst", [network(), fetchCount]);
    assertActive();
    return rows.map(conversationRowFromSql);
  }

  async function summaryFromRow(row: ConversationRow): Promise<ConversationSummary> {
    const payload = await openJson<SummaryPayload>(summaryScope(row.sessionId), row.sealedSummary);
    if (!payload || typeof payload !== "object" || typeof payload.title !== "string" || typeof payload.systemPrompt !== "string" || !payload.selection || typeof payload.selection !== "object") {
      throw new Error("AI 会话摘要无效");
    }
    observedSummaries.set(row.sessionId, row.revision);
    return { id: row.sessionId, createdAt: row.createdAtMs, updatedAt: row.updatedAtMs, messageCount: row.messageCount, title: payload.title, selection: payload.selection, systemPrompt: payload.systemPrompt };
  }

  async function settings(): Promise<Settings> {
    assertActive();
    const rows = (await db().query(DOMAIN, "ai.listSettings")).map(settingsRowFromSql);
    assertActive();
    const defaults = defaultSettings(network());
    const rowByKey = new Map(rows.map(row => [row.key, row] as const));
    const patch: Partial<Settings> = {};
    for (const key of SETTINGS_KEYS) {
      const row = rowByKey.get(key);
      observedSettings.set(key, row?.revision ?? 0);
      if (row) (patch as Record<string, unknown>)[key] = await openJson<unknown>(settingsScope(key), row.sealed);
    }
    assertActive();
    overrides = patch;
    return recoverSettings({ ...defaults, ...patch });
  }

  function saveSettings(previous: Settings, next: Settings): Promise<void> {
    // Snapshot changed fields before enqueue: later caller mutations cannot change this write.
    const changed: { key: AiSettingsKey; json: string }[] = [];
    for (const key of SETTINGS_KEYS) {
      const nextJson = JSON.stringify(next[key]);
      if (JSON.stringify(previous[key]) !== nextJson) changed.push({ key, json: nextJson });
    }
    if (!changed.length) return Promise.resolve();
    return enqueue(async () => {
      assertActive();
      const sealedEntries: { key: AiSettingsKey; sealed: VaultSealedSecret; value: unknown }[] = [];
      for (const entry of changed) {
        const sealed = await sealRaw(settingsScope(entry.key), entry.json);
        sealedEntries.push({ key: entry.key, sealed, value: JSON.parse(entry.json) as unknown });
      }
      assertActive();
      const newRevisions = new Map<string, number>();
      const steps: SqliteStep[] = sealedEntries.map((entry) => {
        const expected = observedSettings.get(entry.key) ?? 0;
        newRevisions.set(entry.key, expected + 1);
        return {
          statementId: "ai.casSetting",
          params: [entry.key, JSON.stringify(entry.sealed), expected + 1, expected],
          expectChanges: 1,
        };
      });
      try {
        await db().transact(DOMAIN, steps);
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflictError();
        throw error;
      }
      assertActive();
      for (const entry of sealedEntries) {
        observedSettings.set(entry.key, newRevisions.get(entry.key)!);
        (overrides as Record<string, unknown>)[entry.key] = entry.value;
      }
    });
  }

  function resetSettings(): Promise<void> {
    return enqueue(async () => {
      assertActive();
      const rows = (await db().query(DOMAIN, "ai.listSettings")).map(settingsRowFromSql);
      const rowByKey = new Map(rows.map(row => [row.key, row] as const));
      for (const key of SETTINGS_KEYS) {
        if ((rowByKey.get(key)?.revision ?? 0) !== (observedSettings.get(key) ?? 0)) throw conflictError();
      }
      for (const row of rows) {
        if (!(SETTINGS_KEYS as readonly string[]).includes(row.key) && row.revision !== (observedSettings.get(row.key) ?? 0)) throw conflictError();
      }
      await db().execute(DOMAIN, "ai.clearSettings");
      assertActive();
      overrides = {};
      for (const key of SETTINGS_KEYS) observedSettings.set(key, 0);
    });
  }

  async function conversationSummariesPage(input: { cursor?: string; limit: number }): Promise<{ items: ConversationSummary[]; nextCursor?: string }> {
    assertActive();
    const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
    if (limit === 0) return { items: [] };
    let payload: ConversationsCursorPayload | undefined;
    if (input.cursor) {
      payload = decodePluginCursor<ConversationsCursorPayload>(input.cursor);
      assertCursorQuery(payload, CONVERSATIONS_QUERY);
      if (typeof payload.createdAtMs !== "number" || !Number.isFinite(payload.createdAtMs) || typeof payload.sessionId !== "string" || !payload.sessionId) {
        throw new Error("Plugin database cursor is invalid");
      }
    }
    // Fetch limit+1 in createdAtMs/sessionId descending keyset order; the
    // extra row only signals a next page and is not consumed into the cursor.
    const rows = await readSummaryRows(payload, limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: ConversationSummary[] = [];
    for (const row of pageRows) items.push(await summaryFromRow(row));
    assertActive();
    const last = pageRows[pageRows.length - 1];
    return {
      items,
      ...(hasMore && last ? { nextCursor: encodePluginCursor({ q: CONVERSATIONS_QUERY, createdAtMs: last.createdAtMs, sessionId: last.sessionId }) } : {}),
    };
  }

  async function findConversationSummaries(query: string, limit: number): Promise<ConversationSummary[]> {
    assertActive();
    const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    if (cap === 0) return [];
    const needle = query.toLowerCase();
    const results: ConversationSummary[] = [];
    let payload: ConversationsCursorPayload | undefined;
    // Title is sealed, so search scans summary rows only (never messages),
    // in byCreated pages, until enough matches are collected or rows run out.
    while (results.length < cap) {
      const rows = await readSummaryRows(payload, 50);
      if (!rows.length) break;
      for (const row of rows) {
        const summary = await summaryFromRow(row);
        if (summary.title.toLowerCase().includes(needle)) {
          results.push(summary);
          if (results.length >= cap) break;
        }
      }
      if (results.length >= cap || rows.length < 50) break;
      const last = rows[rows.length - 1]!;
      payload = { q: CONVERSATIONS_QUERY, createdAtMs: last.createdAtMs, sessionId: last.sessionId };
    }
    assertActive();
    return results;
  }

  async function conversation(id: string): Promise<Conversation | undefined> {
    const sessionId = validConversationId(id);
    assertActive();
    const [summaryResult, messageResult, artifactResult] = await db().transact(DOMAIN, [
      { statementId: "ai.getConversation", params: [sessionId] },
      { statementId: "ai.listMessages", params: [sessionId] },
      { statementId: "ai.listArtifacts", params: [sessionId] },
    ]);
    assertActive();
    const summarySql = summaryResult?.rows[0];
    if (!summarySql) {
      snapshots.delete(sessionId);
      observedSummaries.delete(sessionId);
      return undefined;
    }
    const summary = conversationRowFromSql(summarySql);
    const payload = await openJson<SummaryPayload>(summaryScope(sessionId), summary.sealedSummary);
    if (!payload || typeof payload !== "object" || typeof payload.title !== "string" || typeof payload.systemPrompt !== "string" || !payload.selection || typeof payload.selection !== "object") {
      throw new Error("AI 会话摘要无效");
    }
    const messages: Message[] = [];
    for (const row of messageResult?.rows ?? []) {
      messages.push(await openJson<Message>(messageScope(sessionId, Number(row.seq)), JSON.parse(String(row.sealed_json)) as VaultSealedSecret));
    }
    const artifacts: Artifact[] = [];
    for (const row of artifactResult?.rows ?? []) {
      artifacts.push(await openJson<Artifact>(artifactScope(sessionId, String(row.artifact_id)), JSON.parse(String(row.sealed_json)) as VaultSealedSecret));
    }
    const assembled: Conversation = { version: 1, id: sessionId, title: payload.title, createdAt: summary.createdAtMs, selection: payload.selection, systemPrompt: payload.systemPrompt, messages, artifacts };
    const loaded = recoverConversation(assembled, sessionId);
    assertActive();
    snapshots.set(sessionId, makeSnapshot(summary.revision, loaded));
    observedSummaries.set(sessionId, summary.revision);
    return loaded;
  }

  function saveConversation(input: Conversation, expectedRevision?: number): Promise<void> {
    const sessionId = validConversationId(input.id);
    // Deep snapshot before enqueue: later caller mutations cannot change this write.
    const conversation = JSON.parse(JSON.stringify(input)) as Conversation;
    return enqueue(async () => {
      assertActive();
      const snapshot = snapshots.get(sessionId);
      const observedRevision = expectedRevision ?? snapshot?.revision ?? observedSummaries.get(sessionId);
      const summaryChanged = !snapshot || snapshot.summaryJson !== summaryJsonOf(conversation);
      const changedMessages: { seq: number; message: Message }[] = [];
      conversation.messages.forEach((item, seq) => {
        if (!snapshot || snapshot.messages.get(seq) !== JSON.stringify(item)) changedMessages.push({ seq, message: item });
      });
      const removedSeqs = snapshot ? [...snapshot.messages.keys()].filter(seq => seq >= conversation.messages.length) : [];
      const changedArtifacts: Artifact[] = [];
      for (const item of conversation.artifacts) {
        if (!snapshot || snapshot.artifacts.get(item.id) !== JSON.stringify(item)) changedArtifacts.push(item);
      }
      const liveArtifactIds = new Set(conversation.artifacts.map(item => item.id));
      const removedArtifactIds = snapshot ? [...snapshot.artifacts.keys()].filter(id => !liveArtifactIds.has(id)) : [];
      // Seal every new/changed row before opening the transaction.
      const sealedSummary = summaryChanged
        ? await sealJson(summaryScope(sessionId), { title: conversation.title, selection: conversation.selection, systemPrompt: conversation.systemPrompt })
        : undefined;
      const sealedMessages: { seq: number; message: Message; sealed: VaultSealedSecret }[] = [];
      for (const entry of changedMessages) {
        sealedMessages.push({ ...entry, sealed: await sealJson(messageScope(sessionId, entry.seq), entry.message) });
      }
      const sealedArtifacts: { artifact: Artifact; sealed: VaultSealedSecret }[] = [];
      for (const artifact of changedArtifacts) {
        sealedArtifacts.push({ artifact, sealed: await sealJson(artifactScope(sessionId, artifact.id), artifact) });
      }
      assertActive();
      const currentRows = await db().query(DOMAIN, "ai.getConversation", [sessionId]);
      const current = currentRows[0] ? conversationRowFromSql(currentRows[0]) : undefined;
      let baseRevision: number;
      if (observedRevision !== undefined) {
        baseRevision = observedRevision;
        if ((current?.revision ?? 0) !== baseRevision) throw conflictError();
      } else {
        // Never observed: this must be a new conversation.
        if (current) throw conflictError();
        baseRevision = 0;
      }
      const sealed = sealedSummary ?? current?.sealedSummary;
      if (!sealed) throw conflictError();
      const newRevision = baseRevision + 1;
      const updatedAtMs = Math.max(Date.now(), current?.updatedAtMs ?? 0);
      const steps: SqliteStep[] = [];
      if (current) {
        steps.push({
          statementId: "ai.updateConversationCas",
          params: [conversation.createdAt, updatedAtMs, conversation.messages.length, newRevision, JSON.stringify(sealed), sessionId, baseRevision],
          expectChanges: 1,
        });
      } else {
        steps.push({
          statementId: "ai.insertConversation",
          params: [sessionId, conversation.createdAt, updatedAtMs, conversation.messages.length, newRevision, JSON.stringify(sealed), network()],
        });
      }
      for (const entry of sealedMessages) {
        steps.push({ statementId: "ai.upsertMessage", params: [sessionId, entry.seq, entry.message.id, JSON.stringify(entry.sealed)] });
      }
      for (const seq of removedSeqs) {
        steps.push({ statementId: "ai.deleteMessage", params: [sessionId, seq] });
      }
      if (current && current.messageCount > conversation.messages.length) {
        steps.push({ statementId: "ai.deleteMessagesFrom", params: [sessionId, conversation.messages.length] });
      }
      for (const entry of sealedArtifacts) {
        steps.push({ statementId: "ai.upsertArtifact", params: [sessionId, entry.artifact.id, JSON.stringify(entry.sealed)] });
      }
      for (const artifactId of removedArtifactIds) {
        steps.push({ statementId: "ai.deleteArtifact", params: [sessionId, artifactId] });
      }
      try {
        await db().transact(DOMAIN, steps);
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflictError();
        throw error;
      }
      assertActive();
      snapshots.set(sessionId, makeSnapshot(newRevision, conversation));
      observedSummaries.set(sessionId, newRevision);
    });
  }

  function deleteConversation(id: string): Promise<void> {
    const sessionId = validConversationId(id);
    return enqueue(async () => {
      assertActive();
      await db().transact(DOMAIN, [
        { statementId: "ai.deleteConversation", params: [sessionId] },
        { statementId: "ai.deleteMessagesBySession", params: [sessionId] },
        { statementId: "ai.deleteArtifactsBySession", params: [sessionId] },
      ]);
      assertActive();
      snapshots.delete(sessionId);
      observedSummaries.delete(sessionId);
    });
  }

  return {
    settings,
    saveSettings,
    resetSettings,
    conversationSummariesPage,
    findConversationSummaries,
    conversation,
    saveConversation,
    deleteConversation,
    dispose() {
      // Shared lifecycle-owned connection: drop the reference, never close it.
      activeClient = null;
      for (const bytes of pendingPlaintext) bytes.fill(0);
      pendingPlaintext.clear();
      observedSettings.clear();
      observedSummaries.clear();
      snapshots.clear();
      overrides = {};
    },
  };
}
export type AiRepository = ReturnType<typeof createAiRepository>;
