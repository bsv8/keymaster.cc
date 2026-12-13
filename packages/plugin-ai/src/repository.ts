import type { BorrowedModuleFileStore, BsvNetwork, VaultLocalSecretService, VaultSealedSecret } from "@keymaster/contracts";
import { getAiDefaults } from "@keymaster/contracts";
import type { Conversation, Settings } from "./types.js";
import { recoverConversation, recoverSettings } from "./recovery.js";

export function defaultSettings(network: BsvNetwork): Settings {
  const defaults = getAiDefaults(network);
  return { version: 1, configured: defaults.configured, enabled: defaults.enabled, providers: [], defaults: { ...defaults.defaults }, systemPrompt: defaults.systemPrompt, disabledTools: [...defaults.disabledTools] };
}
/** 设置及会话各占一个加密 JSON 文件；文件名不包含内容、标题或密钥。 */
export function createAiRepository(store: BorrowedModuleFileStore, secrets: VaultLocalSecretService, assertActive: () => void, network: () => BsvNetwork) {
  const observed = new Map<string, string | null>();
  let writes = Promise.resolve();
  const pendingPlaintext = new Set<Uint8Array>();
  const conversationKey = (id: string) => {
    if (!/^[A-Za-z0-9_-]+$/u.test(id)) throw new Error("AI 会话标识无效");
    return `conversations/${id}`;
  };
  const pathFor = (key: string) => `${key}.json`;
  async function read<T>(key: string, recover: (value: unknown) => T): Promise<T | undefined> {
    assertActive();
    const record = await store.get(pathFor(key));
    assertActive();
    if (!record) { observed.set(key, null); return undefined; }
    const sealed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record.bytes)) as VaultSealedSecret;
    const bytes = await secrets.open(`keymaster.ai/${key}`, sealed);
    try {
      assertActive();
      const value = recover(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
      observed.set(key, record.revision);
      return value;
    } finally { bytes.fill(0); }
  }
  /** 每文件 CAS：无关会话互不争用；同记录的旧快照必须明确报冲突。 */
  async function commit(key: string, sealed: VaultSealedSecret | null) {
    assertActive();
    const path = pathFor(key);
    const revision = observed.get(key) ?? null;
    try {
      if (sealed) {
        const stored = await store.put(path, new TextEncoder().encode(JSON.stringify(sealed)), {
          ...(revision === null ? { ifNoneMatch: true as const } : { ifRevision: revision }),
          contentType: "application/json",
        });
        assertActive(); observed.set(key, stored.revision);
      } else {
        // 缺失文件也带“不存在”条件，避免未观察过的并发创建被删除。
        await store.batch({
          operations: [{ type: "delete", path }],
          conditions: [{ path, ...(revision === null ? { ifNoneMatch: true as const } : { ifRevision: revision }) }],
        });
        assertActive(); observed.set(key, null);
      }
    } catch (error) {
      if ((error as { code?: string }).code === "storage_conflict") {
        throw new Error("AI 会话或设置已被其它钱包窗口修改，请重新载入后继续；没有覆盖其它窗口的数据", { cause: error });
      }
      throw error;
    }
  }
  function enqueue(operation: () => Promise<void>) {
    const result = writes.then(operation);
    writes = result.catch(() => undefined);
    return result;
  }
  function write(key: string, value: Partial<Settings> | Conversation) {
    // Snapshot before enqueue: later caller mutations cannot change this write.
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    pendingPlaintext.add(bytes);
    return enqueue(async () => {
      try {
        assertActive();
        const sealed = await secrets.seal(`keymaster.ai/${key}`, bytes);
        assertActive(); await commit(key, sealed);
      } finally { bytes.fill(0); pendingPlaintext.delete(bytes); }
    });
  }
  const settingsKey = "user-settings";
  let overrides: Partial<Settings> = {};
  return {
    async settings() {
      const defaults = defaultSettings(network());
      const stored = await read(settingsKey, value => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AI 用户设置无效");
        const patch = value as Partial<Settings>;
        recoverSettings({ ...defaults, ...patch });
        return patch;
      });
      overrides = stored ?? {};
      return { ...defaults, ...overrides };
    },
    async saveSettings(previous: Settings, settings: Settings) {
      const next = { ...overrides };
      let changed = false;
      for (const key of Object.keys(settings) as (keyof Settings)[]) {
        if (JSON.stringify(previous[key]) === JSON.stringify(settings[key])) continue;
        Object.assign(next, { [key]: settings[key] });
        changed = true;
      }
      if (!changed) return;
      await write(settingsKey, next);
      overrides = next;
    },
    async resetSettings() {
      await enqueue(() => commit(settingsKey, null));
      overrides = {};
    },
    saveConversation: (conversation: Conversation) => write(conversationKey(conversation.id), conversation),
    async conversations() {
      const result: Conversation[] = [];
      let cursor: string | undefined;
      do {
        assertActive();
        const page = await store.list({ prefix: "conversations/", cursor, limit: 100 });
        for (const entry of page.files) {
          if (!/^conversations\/[^/]+\.json$/u.test(entry.path)) continue;
          const id = entry.path.slice("conversations/".length, -".json".length);
          const conversation = await read<Conversation>(conversationKey(id), value => recoverConversation(value, id));
          if (conversation) result.push(conversation);
        }
        cursor = page.nextCursor;
      } while (cursor);
      return result.sort((a, b) => b.createdAt - a.createdAt);
    },
    deleteConversation: (id: string) => enqueue(() => commit(conversationKey(id), null)),
    dispose() { for (const bytes of pendingPlaintext) bytes.fill(0); pendingPlaintext.clear(); observed.clear(); },
  };
}
export type AiRepository = ReturnType<typeof createAiRepository>;
