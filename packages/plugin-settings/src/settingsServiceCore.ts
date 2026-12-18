import {
  computeSettingsEvent,
  filterEffectiveSettingChanges,
  getSettingsDefault,
  validateSettingsValue,
  type BsvNetwork,
  type SettingsEvent,
  type SettingsInspect,
  type SettingsKey,
  type SettingsService,
  type SettingsSource,
  type SettingsSubscribeHandler,
  type SettingsValueMap,
} from "@keymaster/contracts";
import type { SettingsRepository } from "./settingsRepository.js";
import type { SettingsWorkerSnapshot } from "./settingsWorkerContract.js";

export interface SettingsServiceCoreDeps {
  repository: SettingsRepository;
  network: () => BsvNetwork;
  /** 订阅首帧推送前复核调用方仍然有效；Worker 传入 Scope 断言。 */
  assertActive: () => void;
  /** 覆盖变化后推送私有快照流；Worker 传入流对端唤醒。 */
  emitStream: () => void;
}

function toKeyArray<K extends SettingsKey>(keys: K | readonly K[]): K[] {
  const list = (Array.isArray(keys) ? keys : [keys]) as K[];
  return [...new Set(list)];
}

function revisionConflict(expected: number, actual: number): never {
  const conflict = new Error(`Settings revision conflict: expected ${expected}, actual ${actual}`);
  (conflict as { code?: string }).code = "storage_conflict";
  throw conflict;
}

/**
 * Settings 服务核心：唯一写入者 + Service 层串行队列。
 *
 * 串行化覆盖完整修改过程：读取旧状态 → 校验版本及过滤重复提交 → 持久化 →
 * 更新内存缓存 → 计算变化字段。`set/patch/setMany/resetAll` 共用同一队列，
 * 并发提交按入队顺序依次生效，后提交者基于前者结果重新判定。
 *
 * 订阅通知紧随本操作完成（挂在本次操作之后、不进入队列）：调用方按操作完成
 * 顺序收到事件，后续修改不受订阅者处理阻塞；订阅者异常只记日志，不影响
 * 其他订阅者，不回滚已保存设置。
 */
export function createSettingsServiceCore(deps: SettingsServiceCoreDeps) {
  const { repository, network } = deps;
  let revision = 0;
  let user: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }> = {};
  let loading: Promise<void> | undefined;

  interface Subscriber<K extends SettingsKey = SettingsKey> {
    keys: K[];
    handler: SettingsSubscribeHandler<K>;
  }
  const subscribers = new Map<string, Subscriber<SettingsKey>>();

  let tail: Promise<void> = Promise.resolve();
  const budgetLeases = new Map<string, () => void>();
  let budgetLeaseSeq = 0;
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const op = tail.then(fn);
    tail = op.then(() => undefined, () => undefined);
    return op;
  }

  function ensureLoaded() {
    deps.assertActive();
    return loading ??= repository.read().then(record => {
      revision = record?.revision ?? 0;
      user = record?.user ?? {};
    });
  }

  async function commit(next: typeof user, source: "user" | "reset") {
    const prevUser = user;
    const prevRevision = revision;
    await repository.write({ version: 1, revision: revision + 1, user: next });
    revision++;
    user = next;
    return { prevUser, postUser: user, prevRevision, postRevision: revision, source };
  }

  function effective<K extends SettingsKey>(key: K, net: BsvNetwork): SettingsValueMap[K] {
    if ((key as string) in user) return structuredClone(user[key]) as SettingsValueMap[K];
    return getSettingsDefault(key, net);
  }

  function snapshot(): SettingsWorkerSnapshot {
    return { revision, user: structuredClone(user) };
  }

  /** 按订阅者关心的 Key 重新判定，只通知真正变化的订阅者。快照在队列内采集，
   * 投递在队列外执行：调用方按操作完成顺序收到事件，后续修改不受订阅者处理阻塞。 */
  function deliver(outcome: {
    prevUser: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
    postUser: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
    prevRevision: number;
    postRevision: number;
    source: SettingsSource;
  }): void {
    if (subscribers.size === 0) {
      try {
        deps.emitStream();
      } catch (error) {
        console.error("Settings stream peer notify failed:", error);
      }
      return;
    }
    let net: BsvNetwork;
    try {
      net = network();
    } catch {
      return;
    }
    const { prevUser, postUser, prevRevision, postRevision, source } = outcome;
    for (const [id, sub] of [...subscribers.entries()]) {
      const event = computeSettingsEvent(prevUser, postUser, sub.keys, net, source, postRevision, prevRevision);
      if (event.changedKeys.length === 0) continue;
      const targeted: SettingsEvent<SettingsKey> = { ...event, keys: [...sub.keys], changedKeys: [...event.changedKeys] };
      try {
        (sub.handler as SettingsSubscribeHandler<SettingsKey>)(targeted);
      } catch (error) {
        console.error(`Settings subscriber ${id} handler failed:`, error);
      }
    }
    try {
      deps.emitStream();
    } catch (error) {
      console.error("Settings stream peer notify failed:", error);
    }
  }

  const service: SettingsService = {
    async overrides(keys) {
      await ensureLoaded();
      return structuredClone(Object.fromEntries(keys.filter(k => Object.hasOwn(user, k)).map(k => [k, user[k]]))) as Partial<Pick<SettingsValueMap, typeof keys[number]>>;
    },
    async get(key) {
      await ensureLoaded();
      return effective(key, network());
    },
    async inspect(key) {
      await ensureLoaded();
      const net = network();
      return {
        key,
        value: effective(key, net),
        defaultValue: getSettingsDefault(key, net),
        hasOverride: (key as string) in user,
        revision,
      } satisfies SettingsInspect<typeof key>;
    },
    async getMany(keys) {
      await ensureLoaded();
      const net = network();
      const event = computeSettingsEvent(user, user, keys, net, "init", revision, revision);
      return { values: event.values as never, revision };
    },
    async set(key, value) {
      return service.patch({ [key]: value } as Partial<SettingsValueMap>);
    },
    async patch(changes, expectedRevision) {
      const entries = Object.entries(changes) as Array<[SettingsKey, unknown]>;
      const normalized: Record<string, unknown> = {};
      for (const [key, value] of entries) {
        normalized[key as string] = validateSettingsValue(key as SettingsKey, value);
      }
      const outcome = await enqueue(async () => {
        await ensureLoaded();
        if (entries.length === 0) return null;
        if (expectedRevision !== undefined && expectedRevision !== revision) revisionConflict(expectedRevision, revision);
        const effectiveChanges = filterEffectiveSettingChanges(user, normalized);
        if (Object.keys(effectiveChanges).length === 0) return null;
        return commit({ ...user, ...effectiveChanges }, "user");
      });
      if (outcome) deliver(outcome);
      return revision;
    },
    async setMany(changes) {
      return service.patch(changes as never);
    },
    subscribe(keys, handler) {
      const watched = toKeyArray(keys as SettingsKey) as SettingsKey[];
      const id = `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      subscribers.set(id, { keys: watched as never, handler: handler as never });
      // 订阅时立即推送一次当前值（source=init），调用方可省掉初始化 get。
      void (async () => {
        try {
          await ensureLoaded();
          deps.assertActive();
          const net = network();
          const event = computeSettingsEvent(user, user, watched as never, net, "init", revision, revision);
          if (!subscribers.has(id)) return;
          try {
            (handler as unknown as SettingsSubscribeHandler<SettingsKey>)(event as never);
          } catch (error) {
            console.error(`Settings subscriber ${id} init handler failed:`, error);
          }
        } catch (error) {
          if (!subscribers.has(id)) return;
          console.error(`Settings subscriber ${id} init snapshot failed:`, error);
        }
      })();
      return () => {
        subscribers.delete(id);
      };
    },
    subscribeMany(keys, handler) {
      return service.subscribe(keys as never, handler as never);
    },
    async resetAll() {
      return clearOverrides();
    },
    async acquireBudgetLease() {
      await ensureLoaded();
      const id = `budget-${++budgetLeaseSeq}-${Date.now().toString(36)}`;
      let releaseGate!: () => void;
      const gate = new Promise<void>(resolve => { releaseGate = resolve; });
      budgetLeases.set(id, releaseGate);
      const acquired = tail.then(() => id);
      tail = tail.then(() => gate);
      return acquired;
    },
    async releaseBudgetLease(leaseId: string) {
      const release = budgetLeases.get(leaseId);
      if (!release) return;
      budgetLeases.delete(leaseId);
      release();
    },
    clear: clearOverrides,
  };

  async function clearOverrides(keys?: readonly SettingsKey[]) {
    const outcome = await enqueue(async () => {
      await ensureLoaded();
      const selected = keys ?? Object.keys(user) as SettingsKey[];
      if (!selected.some(key => Object.hasOwn(user, key))) return null;
      const next = { ...user };
      for (const key of selected) delete next[key];
      return commit(next, "reset");
    });
    if (outcome) deliver(outcome);
    return revision;
  }

  return {
    service,
    snapshot,
    async ready(): Promise<void> {
      await ensureLoaded();
    },
    revoke() {
      for (const release of budgetLeases.values()) release();
      budgetLeases.clear();
      subscribers.clear();
      loading = undefined;
    },
  };
}
