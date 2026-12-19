// packages/contracts/src/settingsPlugin.ts
// Settings 插件契约（硬切换）：统一设置读写唯一入口。
//
// 设计缘由：
//   - 业务插件按逻辑 Key 获取有效值，不自行读取缺省 JSON、合并覆盖或保存普通设置。
//   - 缺省值唯一来源 `settingsDefaults.ts`；本文件只做 Key 到 JSON 路径的显式映射、
//     类型约束与运行时校验，不重复维护缺省数值。
//   - network 表示 main/test；禁止用 split(".") 推导路径。叶字段独立覆盖，列表
//     作为完整值替换。任务名含点，必须作为一个段。
//   - 集合类业务数据（域名服务、自定义市场、Sat 供应商配置、采集端点）归所属
//     插件数据库，不经 Settings 保存（细则 §三）。
//   - 按存在性判断覆盖：合法的 false、0、空串和空列表均为有效覆盖。

import { defineApi, defineCapability } from "webloom-framework";
import type { BsvNetwork } from "./networkIdentity.js";
import { getSettingsDefaults, getDisplayDefaults } from "./settingsDefaults.js";
import { normalizeMsFileSatoshiAmount, type MsFileBitfsBuyerSettings,
  type MsFileReadConcurrencySettings, type MsFileSellerSettings } from "./msfile.js";
import type { ChainFeePolicy } from "./chainFees.js";
import type { ApplicationOpenMode } from "./page.js";

export interface SettingsGroups {
  "msfile.readConcurrency": MsFileReadConcurrencySettings;
  "msfile.buyer": MsFileBitfsBuyerSettings;
  "msfile.seller": MsFileSellerSettings;
}
type GroupKeys<G extends keyof SettingsGroups> = {
  [K in keyof SettingsGroups[G] & string as `${G}.${K}`]: SettingsGroups[G][K]
};
export type SettingsValueMap = GroupKeys<"msfile.readConcurrency"> &
  GroupKeys<"msfile.buyer"> & GroupKeys<"msfile.seller"> & {
  "msfile.collectorEnabled": boolean;
  "vault.autoLockTimeoutMs": number;
  "background.taskIntervals": Record<string, number>;
  "chainFee.main": ChainFeePolicy;
  "chainFee.test": ChainFeePolicy;
  "woc.requestsPerSecond": number;
  "connect.applicationOpenMode": ApplicationOpenMode;
  "connect.singleLimitSats": string;
  "connect.cumulativeLimitSats": string;
  "connect.autoApproveDataPublication": boolean;
  "display.appearance.mode": string;
  "display.appearance.accent": string;
  "display.advanced.visible": boolean;
};
export type SettingsKey = keyof SettingsValueMap;

// 仅展开已登记组的一层，任务 ID、供应商及策略对象保持原结构。
function groupValues<G extends keyof SettingsGroups, T extends object>(prefix: G, values: T) {
  return Object.fromEntries(Object.entries(values).map(([field, value]) => [prefix + "." + field, value])) as { [K in keyof T & string as `${G}.${K}`]: T[K] };
}
function catalog(network: BsvNetwork): SettingsValueMap {
  const d = getSettingsDefaults(network);
  const appearance = getDisplayDefaults().appearance;
  return {
    ...groupValues("msfile.buyer", d.msfile.buyer),
    ...groupValues("msfile.seller", d.msfile.seller),
    ...groupValues("msfile.readConcurrency", d.msfile.readConcurrency),
    "msfile.collectorEnabled": d.msfile.collectorEnabled,
    "vault.autoLockTimeoutMs": d.vault.autoLockTimeoutMs,
    "background.taskIntervals": {},
    "chainFee.main": { mode: getSettingsDefaults("main").chainFee.defaultPolicy },
    "chainFee.test": { mode: getSettingsDefaults("test").chainFee.defaultPolicy },
    "woc.requestsPerSecond": d.woc.requestsPerSecond,
    "connect.applicationOpenMode": d.connect.applicationOpenMode,
    "connect.singleLimitSats": d.connect.singleLimitSats,
    "connect.cumulativeLimitSats": d.connect.cumulativeLimitSats,
    "connect.autoApproveDataPublication": d.connect.autoApproveDataPublication,
    "display.appearance.mode": appearance.mode, "display.appearance.accent": appearance.accent,
    "display.advanced.visible": getDisplayDefaults().advanced.visible,
  } as SettingsValueMap;
}
const catalogs = new Map<BsvNetwork, SettingsValueMap>();
export function getSettingsDefault<K extends SettingsKey>(key: K, network: BsvNetwork): SettingsValueMap[K] {
  if (!catalogs.has(network)) catalogs.set(network, catalog(network));
  const values = catalogs.get(network)!;
  if (!Object.hasOwn(values, key)) throw new Error("未知设置 Key：" + key);
  return structuredClone(values[key]);
}

export function validateSettingsValue<K extends SettingsKey>(key: K, value: unknown): SettingsValueMap[K] {
  const sample = getSettingsDefault(key, "main");
  if (value == null || typeof value !== typeof sample || Array.isArray(value) !== Array.isArray(sample)
    || (typeof sample === "number" && !Number.isSafeInteger(value))
    || ((key === "connect.singleLimitSats" || key === "connect.cumulativeLimitSats")
      ? typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value)
      : key.endsWith("Satoshis") && normalizeMsFileSatoshiAmount(value) === undefined)) {
    throw new Error("非法设置值：" + key);
  }
  return structuredClone(value) as SettingsValueMap[K];
}

export function settingsGroup<G extends keyof SettingsGroups>(service: SettingsService, group: G, defaults: SettingsGroups[G]) {
  type Fields = SettingsGroups[G];
  const fields = Object.keys(defaults) as (keyof Fields & string)[];
  const key = (field: keyof Fields) => (group + "." + String(field)) as SettingsKey;
  return {
    async read(): Promise<Fields> {
      const { values } = await service.getMany(fields.map(key));
      return Object.fromEntries(fields.map(field => [field, values[key(field)]])) as unknown as Fields;
    },
    async overrides(): Promise<Partial<Fields>> {
      const user = await service.overrides(fields.map(key));
      return Object.fromEntries(fields.filter(field => key(field) in user).map(field => [field, user[key(field)]])) as Partial<Fields>;
    },
    patch(changes: Partial<Fields>) { return service.patch(groupValues(group, changes)); },
    clear(keys: readonly (keyof Fields)[] = fields) { return service.clear(keys.map(key)); },
  };
}

/** 设置 inspect 结果：同一版本的有效值、缺省值、覆盖存在性。 */
export interface SettingsInspect<K extends SettingsKey = SettingsKey> {
  key: K;
  value: SettingsValueMap[K];
  defaultValue: SettingsValueMap[K];
  hasOverride: boolean;
  revision: number;
}

/** 设置变化来源：init=首次订阅推送当前值，user=用户提交，reset=总恢复。 */
export type SettingsSource = "init" | "user" | "reset";

/** 订阅事件：一次操作成功后统一推送一次，避免订阅者拿到一半新一半旧的参数。 */
export interface SettingsEvent<K extends SettingsKey = SettingsKey> {
  /** 本次订阅关心的 Key（去重后）。 */
  keys: readonly K[];
  /** 推送时刻各 Key 的有效值（直接可用，无须再 get）。 */
  values: { [P in K]: SettingsValueMap[P] };
  /** 本次操作前各 Key 的有效值。 */
  prevValues: { [P in K]: SettingsValueMap[P] };
  /** 本次操作中值或来源发生变化的 Key（值相同但来源 init->user 或 user->reset 也算变化）。 */
  changedKeys: readonly K[];
  source: SettingsSource;
  revision: number;
  prevRevision: number;
}

export type SettingsSubscribeHandler<K extends SettingsKey = SettingsKey> = (event: SettingsEvent<K>) => void;

function settingsDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function settingsEffective<K extends SettingsKey>(
  key: K,
  network: BsvNetwork,
  source: Partial<{ [P in SettingsKey]: SettingsValueMap[P] }>,
): SettingsValueMap[K] {
  if (key in source) return (source as Record<string, unknown>)[key as string] as SettingsValueMap[K];
  return getSettingsDefault(key, network);
}

/**
 * 计算订阅事件的纯函数（无 I/O，可单元验证）。
 * changedKeys 判定：值变化，或覆盖存在性变化（显式设为缺省、总恢复）都算变化；
 * 重复提交完全相同的值和来源时 changedKeys 为空，调用方不得推送、不推进版本。
 */
export function computeSettingsEvent<K extends SettingsKey>(
  prevUser: Partial<{ [P in SettingsKey]: SettingsValueMap[P] }>,
  nextUser: Partial<{ [P in SettingsKey]: SettingsValueMap[P] }>,
  keys: readonly K[],
  network: BsvNetwork,
  source: SettingsSource,
  revision: number,
  prevRevision: number,
): SettingsEvent<K> {
  const values = {} as { [P in K]: SettingsValueMap[P] };
  const prevValues = {} as { [P in K]: SettingsValueMap[P] };
  for (const key of keys) {
    (values as Record<string, unknown>)[key as string] = settingsEffective(key, network, nextUser);
    (prevValues as Record<string, unknown>)[key as string] = settingsEffective(key, network, prevUser);
  }
  const changedKeys = keys.filter((key) => {
    const hadPrev = (key as string) in prevUser;
    const hasNow = (key as string) in nextUser;
    if (hadPrev !== hasNow) return true;
    return !settingsDeepEqual(
      (prevValues as Record<string, unknown>)[key as string],
      (values as Record<string, unknown>)[key as string],
    );
  });
  return { keys: [...keys], values: structuredClone(values), prevValues: structuredClone(prevValues), changedKeys, source, revision, prevRevision };
}

/**
 * 过滤无效写入的纯函数：已有相同覆盖的字段视为重复提交，返回真正需要写入的子集；
 * 无覆盖时即使值等于缺省也要保留（显式设置产生来源变化）。调用方在子集为空时
 * 直接返回当前版本，不写盘、不推送。
 */
export function filterEffectiveSettingChanges(
  user: Partial<{ [P in SettingsKey]: SettingsValueMap[P] }>,
  normalized: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (key in user && settingsDeepEqual((user as Record<string, unknown>)[key], value)) continue;
    out[key] = value;
  }
  return out;
}

/** Settings 读取/写入服务（Worker 持有唯一写入口）。响应式 KV：先保存，后通知。 */
export interface SettingsService {
  overrides<K extends SettingsKey>(keys: readonly K[]): Promise<Partial<Pick<SettingsValueMap, K>>>;
  clear(keys: readonly SettingsKey[]): Promise<number>;
  get<K extends SettingsKey>(key: K): Promise<SettingsValueMap[K]>;
  inspect<K extends SettingsKey>(key: K): Promise<SettingsInspect<K>>;
  getMany<K extends SettingsKey>(keys: readonly K[]): Promise<{ values: { [P in K]: SettingsValueMap[P] }; revision: number }>;
  /** 等价于只提交一个字段的 patch。显式 set 即使等于缺省也要留下记录。 */
  set<K extends SettingsKey>(key: K, value: SettingsValueMap[K]): Promise<number>;
  /** 同一存储事务内校验后一次提交；未提交字段不变。expectedRevision 冲突时抛错。 */
  patch<K extends SettingsKey>(changes: { [P in K]?: SettingsValueMap[P] }, expectedRevision?: number): Promise<number>;
  /** 批量设置：patch 不带 CAS 的便捷写法，同一事务提交。 */
  setMany<K extends SettingsKey>(changes: { [P in K]?: SettingsValueMap[P] }): Promise<number>;
  /**
   * 按 Key 订阅：只通知关心该设置的插件。
   * - 订阅时立即推送一次当前值（source=init），调用方可省掉初始化 get，且避免先读后订遗漏变化。
   * - 用户修改/显式设为缺省/总恢复时推送；修改无关 Key 不打扰；持久化失败不推送；
   *   重复提交完全相同的值和来源时不推送（无新 revision）。
   * - 批量一次保存多个参数时，全部成功后统一推送一次完整订阅快照。
   * - 禁止轮询感知变化；订阅随 WebLoom Scope 释放自动解除；revision 有序，旧消息不得覆盖新设置；
   *   订阅者处理失败只记日志，不影响其他订阅者，不回滚已保存设置。
   */
  subscribe<K extends SettingsKey>(
    keys: K | readonly K[],
    handler: SettingsSubscribeHandler<K>,
  ): () => void;
  /** 批量订阅：subscribe(keys, handler) 的同义写法，语义完全一致。 */
  subscribeMany<K extends SettingsKey>(
    keys: readonly K[],
    handler: SettingsSubscribeHandler<K>,
  ): () => void;
  /** 仅钱包管理入口可用：清除普通覆盖，下次读取使用当时缺省。 */
  resetAll(): Promise<number>;
  /**
   * 预算租约：获取后，共享写入队列中的后续全局额度写入（patch/clear/总恢复）
   * 等待释放；持有者在此期间复核全局额度并在调用方存储完成记账。
   * 等待人工、签名、广播不得持有租约。
   */
  acquireBudgetLease(): Promise<string>;
  releaseBudgetLease(leaseId: string): Promise<void>;
}

export const SETTINGS_SERVICE_CAPABILITY = defineCapability<SettingsService>({
  kind: "local",
  id: "settings.service",
  version: "1",
});

export const THEME_MODES = ["auto", "light", "dark"] as const;
export const ACCENT_IDS = ["orange", "blue", "green", "purple"] as const;
export type Appearance = {
  mode?: typeof THEME_MODES[number];
  accent?: typeof ACCENT_IDS[number];
};


export interface DisplaySettings {
  read(): Promise<Appearance>;
  patch(changes: Appearance): Promise<void>;
  /** 高级设置入口是否显示；返回当前生效值。 */
  readAdvanced(): Promise<boolean>;
  patchAdvanced(visible: boolean): Promise<void>;
}
export const DISPLAY_SETTINGS = defineApi<DisplaySettings>({
  id: "settings.display", version: "1",
  methods: {
    read: { allow: ["page"] }, patch: { allow: ["page"] },
    readAdvanced: { allow: ["page"] }, patchAdvanced: { allow: ["page"] },
  },
});

/** Page 持有高级设置可见状态（经显示设置落盘）；Vault 通用页经此读写，侧栏立即响应。 */
export interface PageAdvancedSettings {
  visible(): boolean;
  subscribe(listener: () => void): () => void;
  setVisible(visible: boolean): Promise<void>;
}
export const PAGE_ADVANCED_SETTINGS = defineApi<PageAdvancedSettings>({
  id: "page.advanced-settings", version: "1",
  methods: { subscribe: { allow: ["vault"] }, visible: { allow: ["vault"] }, setVisible: { allow: ["vault"] } },
});
