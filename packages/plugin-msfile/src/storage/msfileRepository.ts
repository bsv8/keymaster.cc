// MSFile 文件 Repository（KeymasterFormats：《msfiles/setting.json》与
// 平台管理的 App 授权设置）。
//
// 布局：
//   - `msfiles/setting.json`：金额上限、读取并发、用户供应商；
//   - `.keymaster/system/app/app-settings/app-settings.json`：按可信来源 origin 分组、
//     组内记录 MSFile 覆盖额度与本机观察（name/firstSeenAt/
//     lastSeenAt）。这是平台管理记录，App 不能通过自己的文件权限修改它。
//
// 平台只提供已绑定 owner/module/purpose 的文件句柄；本文件负责格式解析、
// 磁盘入口严格解析，内部更新使用已声明类型。App 设置写回只选择
// name/观察时间/MSFile 覆盖额度，不序列化其它模块的附带字段。

import type {
  BsvNetwork,
  BorrowedModuleFileStore,
  MsFileAppIdentityKey,
  MsFileAppPriceOverride,
  MsFileBitfsBuyerSettings,
  MsFileGlobalPriceSettings,
  MsFileReadConcurrencySettings,
  MsFileSellerSettings,
  MsFileSupplierConfig,
} from "@keymaster/contracts";
import {
  canonicalOrigin,
  msFileDefaultPriceSettings,
  msFileReadConcurrencyDefaults,
  msFileBitfsBuyerSettingsDefault,
  msFileDefaultSellerSettings,
  isValidMsFileSupplierPublicKeyHex,
  msFileAppPolicyKeyString,
  normalizeMsFileReadConcurrencySettings,
  normalizeMsFileBitfsBuyerSettings,
  normalizeMsFileSellerSettings,
  normalizeMsFileSatoshiAmount,
} from "@keymaster/contracts";

/** 硬切换后的用户原始设置路径：旧文件不读取、不迁移。仅保存明确设置的字段。 */
const USER_SETTING_FILE = "user-setting.json";
const USER_BITFS_BUYER_FILE = "user-bitfs-buyer-settings.json";
const USER_SELLER_FILE = "user-seller-settings.json";
/** 平台管理的 App 授权设置文件；同一 origin 共享这一份真值。展示名不参与许可。 */
const APP_SETTINGS_FILE = "app-settings.json";
const APP_SETTINGS_FORMAT = "keymaster.app-settings";
/** 单文件上限，与 KeymasterFormats 文档一致。 */
const MAX_SETTING_FILE_BYTES = 32 * 1024;
const MAX_APP_SETTINGS_FILE_BYTES = 16 * 1024;
const MAX_SUPPLIERS = 64;
const MAX_SUPPLIER_NAME_BYTES = 200;
const MAX_ADDRESSES_PER_SUPPLIER = 16;
const MAX_ADDRESS_BYTES = 2_048;
const MAX_APP_NAME_LENGTH = 256;

export interface MsFileRepository {
  /** 当前钱包网络；所有缺省值查询以此显式网络为准。 */
  getNetwork(): BsvNetwork;
  /** 已绑定钱包网络的缺省价格；没有网络时不猜测。 */
  defaultPriceSettings?(): MsFileGlobalPriceSettings;
  getGlobalSettings(): Promise<MsFileGlobalSettingsSnapshot | null>;
  /** 局部保存：仅合并明确提交的字段，即使等于缺省也保留为显式选择。 */
  putGlobalSettings(settings: Partial<MsFileGlobalPriceSettings>, updatedAt: number): Promise<void>;
  /** 删除用户设置字段：keys 缺席即清空该范围全部用户设置，业务数据保留。 */
  resetGlobalSettings(keys?: (keyof MsFileGlobalPriceSettings)[]): Promise<void>;
  putReadConcurrencySettings(settings: Partial<MsFileReadConcurrencySettings>, updatedAt: number): Promise<void>;
  resetReadConcurrencySettings(keys?: (keyof MsFileReadConcurrencySettings)[]): Promise<void>;
  putMediaBlockReadConcurrency(settings: { mediaBlockReadConcurrency: number } | number, updatedAt: number): Promise<void>;
  /** 保存当前钱包的卖方交易条件。 */
  getSellerSettings?(): Promise<MsFileSellerSettings>;
  putSellerSettings(settings: Partial<MsFileSellerSettings>, updatedAt: number): Promise<void>;
  resetSellerSettings(keys?: (keyof MsFileSellerSettings)[]): Promise<void>;
  /** 读取独立文件中的买方策略；缺失时按统一缺省回退，不补写。 */
  getBitfsBuyerSettings?(): Promise<MsFileBitfsBuyerSettings>;
  /** 局部保存买方策略：仅合并明确提交的字段。 */
  putBitfsBuyerSettings?(settings: Partial<MsFileBitfsBuyerSettings>, updatedAt: number): Promise<void>;
  resetBitfsBuyerSettings?(keys?: (keyof MsFileBitfsBuyerSettings)[]): Promise<void>;
  /** 查询用户原始设置（Overrides），用于设置页展示来源与恢复。 */
  getUserOverrides?(): Promise<{ priceLimits?: Partial<MsFileGlobalPriceSettings>; readConcurrency?: Partial<MsFileReadConcurrencySettings> }>;
  getBuyerOverrides?(): Promise<Partial<MsFileBitfsBuyerSettings>>;
  getSellerOverrides?(): Promise<Partial<MsFileSellerSettings>>;
  listSuppliers(): Promise<MsFileSupplierConfig[]>;
  getSupplier(supplierPublicKeyHex: string): Promise<MsFileSupplierConfig | null>;
  upsertSupplier(config: MsFileSupplierConfig): Promise<void>;
  deleteSupplier(supplierPublicKeyHex: string): Promise<void>;
  listAppPolicies(): Promise<StoredAppPolicyRow[]>;
  getAppPolicy(key: MsFileAppIdentityKey): Promise<StoredAppPolicyRow | null>;
  putAppPolicy(record: StoredAppPolicyRow): Promise<void>;
  deleteAppPolicy(key: MsFileAppIdentityKey): Promise<void>;
  listAppUsages(): Promise<StoredAppUsageRow[]>;
  touchAppUsage(key: MsFileAppIdentityKey, appName: string, now: number): Promise<void>;
  close(): void;
}

export interface StoredAppPolicyRow {
  policyKey: string;
  key: MsFileAppIdentityKey;
  override: MsFileAppPriceOverride;
  updatedAt: number;
}

export interface StoredAppUsageRow {
  usageKey: string;
  key: MsFileAppIdentityKey;
  appName: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface MsFileGlobalSettingsSnapshot {
  settings: MsFileGlobalPriceSettings | null;
  mediaBlockReadConcurrency?: number;
  globalSeedReadConcurrency?: number;
  globalBlockReadConcurrency?: number;
  globalStatConcurrency?: number;
  updatedAt: number | null;
  /** 当前 Key 的卖方配置。 */
  sellerSettings: MsFileSellerSettings;
}

/**
 * Repository 依赖的文件句柄。
 *
 * settings 是 `msfiles/` 模块根；appSettings 是平台管理的
 * `.keymaster/system/app/app-settings/`。App 管理设置是平台记录而不是 App
 * 自有数据，因此按可信来源 origin 分组保存——物理数据不再
 * 按钱包 Owner 前缀分目录。
 */
export interface MsFileRepositoryStores {
  /** 由钱包权威身份注入；文件句柄已按该身份的网络隔离。读取缺省值必须显式传递该网络，禁止默认。 */
  network: BsvNetwork;
  /** 当前 active owner；用于生成 App 授权行的稳定身份键。 */
  ownerPublicKeyHex: string;
  settings: BorrowedModuleFileStore;
  appSettings: BorrowedModuleFileStore;
  bitfsSettings?(): BorrowedModuleFileStore;
}

interface StoredAppEntry {
  name: string;
  firstSeenAt: string;
  lastSeenAt: string;
  msfiles?: MsFileAppPriceOverride;
}

function fail(message: string): never {
  throw new Error(message);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${label} must be a JSON object`);
  return value as Record<string, unknown>;
}

function assertKnownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(`${label} has an unknown field: ${key}`);
  }
}

function decodeJsonObject(bytes: Uint8Array, maxBytes: number, label: string): Record<string, unknown> {
  if (bytes.byteLength > maxBytes) fail(`${label} is too large`);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail(`${label} is not valid UTF-8 JSON`);
  }
  return expectRecord(value, label);
}

function encodeJsonObject(value: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);
}

function parseIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string") fail(`${label} must be an ISO-8601 string`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${label} must be a valid ISO-8601 timestamp`);
  return new Date(parsed).toISOString();
}

function parseSupplier(value: unknown, index: number): MsFileSupplierConfig {
  const label = `MSFile setting.json suppliers[${index}]`;
  const record = expectRecord(value, label);
  assertKnownKeys(record, ["name", "publicKeyHex", "addresses", "enabled"], label);
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (name.length === 0 || new TextEncoder().encode(name).length > MAX_SUPPLIER_NAME_BYTES) fail(`${label}.name is invalid`);
  const publicKeyHex = typeof record.publicKeyHex === "string" ? record.publicKeyHex.toLowerCase() : "";
  if (!isValidMsFileSupplierPublicKeyHex(publicKeyHex)) fail(`${label}.publicKeyHex is invalid`);
  if (!Array.isArray(record.addresses) || record.addresses.length < 1 || record.addresses.length > MAX_ADDRESSES_PER_SUPPLIER) {
    fail(`${label}.addresses is invalid`);
  }
  const addresses: string[] = [];
  for (const entry of record.addresses) {
    if (typeof entry !== "string") fail(`${label}.addresses is invalid`);
    const address = entry.trim();
    if (address.length === 0 || address.length > MAX_ADDRESS_BYTES) fail(`${label}.addresses is invalid`);
    if (!addresses.includes(address)) addresses.push(address);
  }
  if (typeof record.enabled !== "boolean") fail(`${label}.enabled is invalid`);
  return { name, supplierPublicKeyHex: publicKeyHex, addresses, enabled: record.enabled };
}

/** 硬切换后的用户原始设置：仅保存明确设置的字段，旧文件不读取。 */
interface UserSettingOverrides {
  priceLimits?: Partial<MsFileGlobalPriceSettings>;
  readConcurrency?: Partial<MsFileReadConcurrencySettings>;
}

function parseUserSettingFile(bytes: Uint8Array): { overrides: UserSettingOverrides; suppliers: MsFileSupplierConfig[] } {
  const label = "MSFile user-setting.json";
  const record = decodeJsonObject(bytes, MAX_SETTING_FILE_BYTES, label);
  assertKnownKeys(record, ["priceLimits", "readConcurrency", "suppliers"], label);
  const overrides: UserSettingOverrides = {};
  if (record.priceLimits !== undefined) {
    const limits = expectRecord(record.priceLimits, `${label} priceLimits`);
    assertKnownKeys(limits, ["seedMaxPriceSatoshis", "blockMaxPriceSatoshis"], `${label} priceLimits`);
    const partial: Partial<MsFileGlobalPriceSettings> = {};
    if (limits.seedMaxPriceSatoshis !== undefined) {
      const v = normalizeMsFileSatoshiAmount(limits.seedMaxPriceSatoshis);
      if (v === undefined) fail(`${label} priceLimits.seedMaxPriceSatoshis is invalid`);
      partial.seedMaxPriceSatoshis = v;
    }
    if (limits.blockMaxPriceSatoshis !== undefined) {
      const v = normalizeMsFileSatoshiAmount(limits.blockMaxPriceSatoshis);
      if (v === undefined) fail(`${label} priceLimits.blockMaxPriceSatoshis is invalid`);
      partial.blockMaxPriceSatoshis = v;
    }
    if (Object.keys(partial).length > 0) overrides.priceLimits = partial;
  }
  if (record.readConcurrency !== undefined) {
    const candidate = expectRecord(record.readConcurrency, `${label} readConcurrency`);
    assertKnownKeys(candidate, ["mediaBlockReadConcurrency", "globalSeedReadConcurrency", "globalBlockReadConcurrency", "globalStatConcurrency"], `${label} readConcurrency`);
    const partial: Partial<MsFileReadConcurrencySettings> = {};
    for (const key of ["mediaBlockReadConcurrency", "globalSeedReadConcurrency", "globalBlockReadConcurrency", "globalStatConcurrency"] as const) {
      if (candidate[key] !== undefined) {
        if (!Number.isSafeInteger(candidate[key])) fail(`${label} readConcurrency.${key} is invalid`);
        (partial as Record<string, unknown>)[key] = candidate[key];
      }
    }
    if (Object.keys(partial).length > 0) overrides.readConcurrency = partial;
  }
  let suppliers: MsFileSupplierConfig[] = [];
  if (record.suppliers !== undefined) {
    if (!Array.isArray(record.suppliers) || record.suppliers.length > MAX_SUPPLIERS) fail(`${label} suppliers is invalid`);
    const seen = new Set<string>();
    suppliers = record.suppliers.map((entry, index) => {
      const parsed = parseSupplier(entry, index);
      if (seen.has(parsed.supplierPublicKeyHex)) fail(`${label} suppliers has a duplicate public key`);
      seen.add(parsed.supplierPublicKeyHex);
      return parsed;
    });
  }
  return { overrides, suppliers };
}

function serializeUserSettingFile(overrides: UserSettingOverrides, suppliers: MsFileSupplierConfig[]): Uint8Array {
  const record: Record<string, unknown> = {};
  if (overrides.priceLimits && Object.keys(overrides.priceLimits).length > 0) record.priceLimits = { ...overrides.priceLimits };
  if (overrides.readConcurrency && Object.keys(overrides.readConcurrency).length > 0) record.readConcurrency = { ...overrides.readConcurrency };
  if (suppliers.length > 0) {
    record.suppliers = suppliers.map((s) => ({ name: s.name, publicKeyHex: s.supplierPublicKeyHex, addresses: [...s.addresses], enabled: s.enabled }));
  }
  return encodeJsonObject(record);
}

function parseBuyerOverrides(bytes: Uint8Array): Partial<MsFileBitfsBuyerSettings> {
  const label = "MSFile user-bitfs-buyer-settings.json";
  const record = decodeJsonObject(bytes, 64 * 1024, label);
  // 允许部分字段；未知字段拒绝；有效性按单字段校验，跨字段约束在合并生效后校验。
  const allowed = ["buyerAutoPurchaseEnabled", "maxFullBlockPriceSatoshis", "maxConcurrentDownloads", "refundDelayBlocks", "poolBlocks", "streamSeedPoolBlocks", "schedulerTotalSeats", "schedulerSeatsPerSeller", "schedulerFloatingSeats", "schedulerRequestTimeoutMs", "schedulerMode"] as const;
  assertKnownKeys(record, allowed as unknown as readonly string[], label);
  const out: Partial<MsFileBitfsBuyerSettings> = {};
  if (record.buyerAutoPurchaseEnabled !== undefined) {
    if (typeof record.buyerAutoPurchaseEnabled !== "boolean") fail(`${label} buyerAutoPurchaseEnabled is invalid`);
    out.buyerAutoPurchaseEnabled = record.buyerAutoPurchaseEnabled as boolean;
  }
  if (record.maxFullBlockPriceSatoshis !== undefined) {
    const v = normalizeMsFileSatoshiAmount(record.maxFullBlockPriceSatoshis);
    if (v === undefined) fail(`${label} maxFullBlockPriceSatoshis is invalid`);
    out.maxFullBlockPriceSatoshis = v;
  }
  for (const key of ["maxConcurrentDownloads", "refundDelayBlocks", "poolBlocks", "streamSeedPoolBlocks", "schedulerTotalSeats", "schedulerSeatsPerSeller", "schedulerFloatingSeats", "schedulerRequestTimeoutMs"] as const) {
    if (record[key] !== undefined) {
      if (!Number.isSafeInteger(record[key])) fail(`${label} ${key} is invalid`);
      (out as Record<string, unknown>)[key] = record[key];
    }
  }
  if (record.schedulerMode !== undefined) {
    if (record.schedulerMode !== "off" && record.schedulerMode !== "on") fail(`${label} schedulerMode is invalid`);
    out.schedulerMode = record.schedulerMode as "off" | "on";
  }
  return out;
}

function parseSellerOverrides(bytes: Uint8Array): Partial<MsFileSellerSettings> {
  const label = "MSFile user-seller-settings.json";
  const record = decodeJsonObject(bytes, MAX_SETTING_FILE_BYTES, label);
  const allowed = ["seedPriceSatoshis", "fullBlockPriceSatoshis", "maxBlocksPerBatch", "streamSeedMaxBlocksPerBatch", "quoteLifetimeSeconds", "paymentTimeoutSeconds", "supportedArbiterPublicKeys", "maxConcurrentSales", "minRefundDelayBlocks"] as const;
  assertKnownKeys(record, allowed as unknown as readonly string[], label);
  const out: Partial<MsFileSellerSettings> = {};
  if (record.seedPriceSatoshis !== undefined) {
    const v = normalizeMsFileSatoshiAmount(record.seedPriceSatoshis);
    if (v === undefined) fail(`${label} seedPriceSatoshis is invalid`);
    out.seedPriceSatoshis = v;
  }
  if (record.fullBlockPriceSatoshis !== undefined) {
    const v = normalizeMsFileSatoshiAmount(record.fullBlockPriceSatoshis);
    if (v === undefined) fail(`${label} fullBlockPriceSatoshis is invalid`);
    out.fullBlockPriceSatoshis = v;
  }
  for (const key of ["maxBlocksPerBatch", "streamSeedMaxBlocksPerBatch", "quoteLifetimeSeconds", "paymentTimeoutSeconds", "maxConcurrentSales", "minRefundDelayBlocks"] as const) {
    if (record[key] !== undefined) {
      if (!Number.isSafeInteger(record[key])) fail(`${label} ${key} is invalid`);
      (out as Record<string, unknown>)[key] = record[key];
    }
  }
  if (record.supportedArbiterPublicKeys !== undefined) {
    if (!Array.isArray(record.supportedArbiterPublicKeys)) fail(`${label} supportedArbiterPublicKeys is invalid`);
    out.supportedArbiterPublicKeys = [...record.supportedArbiterPublicKeys] as string[];
  }
  return out;
}

function parseAppEntry(value: unknown, origin: string): StoredAppEntry {
  const label = `MSFile app settings origins.${origin}`;
  const record = expectRecord(value, label);
  if (typeof record.name !== "string" || record.name.length === 0 || record.name.length > MAX_APP_NAME_LENGTH) fail(`${label}.name is invalid`);
  const firstSeenAt = parseIsoTimestamp(record.firstSeenAt, `${label}.firstSeenAt`);
  const lastSeenAt = parseIsoTimestamp(record.lastSeenAt, `${label}.lastSeenAt`);
  if (Date.parse(lastSeenAt) < Date.parse(firstSeenAt)) fail(`${label}.lastSeenAt is before firstSeenAt`);
  let msfiles: MsFileAppPriceOverride | undefined;
  if (record.msfiles !== undefined) {
    const section = expectRecord(record.msfiles, `${label}.msfiles`);
    assertKnownKeys(section, ["seedMaxPriceSatoshis", "blockMaxPriceSatoshis"], `${label}.msfiles`);
    const sanitized = sanitizeAppOverride(section);
    if (sanitized === undefined && Object.keys(section).length > 0) fail(`${label}.msfiles is invalid`);
    msfiles = sanitized;
  }
  return { name: record.name, firstSeenAt, lastSeenAt, ...(msfiles === undefined ? {} : { msfiles }) };
}

function parseAppSettingsFile(bytes: Uint8Array): Map<string, StoredAppEntry> {
  const label = "Keymaster app settings";
  const raw = decodeJsonObject(bytes, MAX_APP_SETTINGS_FILE_BYTES, label);
  assertKnownKeys(raw, ["format", "version", "origins"], label);
  if (raw.format !== APP_SETTINGS_FORMAT || raw.version !== 2) fail(`${label} format/version is invalid`);
  const originsRecord = expectRecord(raw.origins, `${label} origins`);
  const origins = new Map<string, StoredAppEntry>();
  for (const [origin, entry] of Object.entries(originsRecord)) {
    let canonical: string;
    try {
      canonical = canonicalOrigin(origin);
    } catch {
      fail(`${label} has an invalid origin: ${origin}`);
    }
    if (canonical! !== origin) fail(`${label} has a non-canonical origin: ${origin}`);
    origins.set(canonical!, parseAppEntry(entry, canonical!));
  }
  return origins;
}

function serializeAppSettingsFile(
  origins: Map<string, StoredAppEntry>,
): Uint8Array {
  const record: Record<string, unknown> = {};
  for (const origin of [...origins.keys()].sort()) {
    const entry = origins.get(origin)!;
    record[origin] = {
      name: entry.name,
      firstSeenAt: entry.firstSeenAt,
      lastSeenAt: entry.lastSeenAt,
      ...(entry.msfiles === undefined ? {} : { msfiles: { ...entry.msfiles } }),
    };
  }
  return encodeJsonObject({ format: APP_SETTINGS_FORMAT, version: 2, origins: record });
}

export function isValidPersistedSupplier(value: unknown): value is MsFileSupplierConfig {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<MsFileSupplierConfig>;
  return typeof record.name === "string" && isValidMsFileSupplierPublicKeyHex(record.supplierPublicKeyHex) && Array.isArray(record.addresses) && record.addresses.length > 0 && record.addresses.every((address) => typeof address === "string") && typeof record.enabled === "boolean";
}

export function sanitizeAppOverride(input: unknown): MsFileAppPriceOverride | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  const override: MsFileAppPriceOverride = {};
  let found = false;
  for (const field of ["seedMaxPriceSatoshis", "blockMaxPriceSatoshis"] as const) {
    const value = record[field];
    if (value === undefined) continue;
    if (normalizeMsFileSatoshiAmount(value) === undefined) return undefined;
    override[field] = value as string;
    found = true;
  }
  return found ? override : undefined;
}

export async function openMsFileRepository(stores: MsFileRepositoryStores): Promise<MsFileRepository> {
  if (!stores?.settings || !stores.appSettings) {
    throw new Error("MSFile file storage bindings are required");
  }
  const ownerPublicKeyHex = stores.ownerPublicKeyHex;
  if (typeof ownerPublicKeyHex !== "string" || !isValidMsFileSupplierPublicKeyHex(ownerPublicKeyHex)) {
    throw new Error("MSFile owner public key is invalid");
  }
  // 生命周期绑定后网络不再变化；价格与文件句柄必须属于同一钱包身份。
  // 缺省值查询必须显式传递该网络，禁止回退到 main。
  if (stores.network !== "main" && stores.network !== "test") {
    throw new Error("MSFile repository requires an explicit wallet network");
  }
  const network: BsvNetwork = stores.network;
  const defaultPrices = msFileDefaultPriceSettings(network);
  const defaultSellerSettings = msFileDefaultSellerSettings(network);
  const defaultConcurrency = msFileReadConcurrencyDefaults(network);
  const defaultBuyerSettings = msFileBitfsBuyerSettingsDefault(network);
  function bitfsSettingsStore(): BorrowedModuleFileStore {
    const store = stores.bitfsSettings?.();
    if (!store) throw new Error("BitFS settings are unavailable");
    return store;
  }
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("MSFile storage is closed"); };

  const readUserSetting = async (): Promise<{ overrides: UserSettingOverrides; suppliers: MsFileSupplierConfig[] }> => {
    const file = await stores.settings.get(USER_SETTING_FILE);
    if (!file) return { overrides: {}, suppliers: [] };
    return parseUserSettingFile(file.bytes);
  };
  const writeUserSetting = async (overrides: UserSettingOverrides, suppliers: MsFileSupplierConfig[]): Promise<void> => {
    const hasOverrides = (overrides.priceLimits && Object.keys(overrides.priceLimits).length > 0) || (overrides.readConcurrency && Object.keys(overrides.readConcurrency).length > 0);
    if (!hasOverrides && suppliers.length === 0) {
      await stores.settings.delete(USER_SETTING_FILE);
      return;
    }
    await stores.settings.put(USER_SETTING_FILE, serializeUserSettingFile(overrides, suppliers));
  };
  const readBuyerOverrides = async (): Promise<Partial<MsFileBitfsBuyerSettings>> => {
    const file = await bitfsSettingsStore().get(USER_BITFS_BUYER_FILE);
    if (!file) return {};
    return parseBuyerOverrides(file.bytes);
  };
  const writeBuyerOverrides = async (overrides: Partial<MsFileBitfsBuyerSettings>): Promise<void> => {
    if (Object.keys(overrides).length === 0) {
      await bitfsSettingsStore().delete(USER_BITFS_BUYER_FILE);
      return;
    }
    await bitfsSettingsStore().put(USER_BITFS_BUYER_FILE, encodeJsonObject({ ...overrides }));
  };
  const readSellerOverrides = async (): Promise<Partial<MsFileSellerSettings>> => {
    const file = await bitfsSettingsStore().get(USER_SELLER_FILE);
    if (!file) return {};
    return parseSellerOverrides(file.bytes);
  };
  const writeSellerOverrides = async (overrides: Partial<MsFileSellerSettings>): Promise<void> => {
    if (Object.keys(overrides).length === 0) {
      await bitfsSettingsStore().delete(USER_SELLER_FILE);
      return;
    }
    await bitfsSettingsStore().put(USER_SELLER_FILE, encodeJsonObject({ ...overrides }));
  };

  const readAppSettings = async (): Promise<Map<string, StoredAppEntry>> => {
    const file = await stores.appSettings.get(APP_SETTINGS_FILE);
    return file ? parseAppSettingsFile(file.bytes) : new Map();
  };
  const mutateAppEntry = async (
    key: MsFileAppIdentityKey,
    mutate: (entry: StoredAppEntry | undefined) => StoredAppEntry,
  ): Promise<void> => {
    const origin = canonicalOrigin(key.origin);
    if (origin !== key.origin) throw new Error('MSFile app origin is not canonical');
    const origins = await readAppSettings();
    origins.set(origin, mutate(origins.get(origin)));
    await stores.appSettings.put(APP_SETTINGS_FILE, serializeAppSettingsFile(origins));
  };

  return {
    getNetwork: () => network,
    defaultPriceSettings: () => ({ ...defaultPrices }),
    async getGlobalSettings() {
      assertOpen();
      const { overrides } = await readUserSetting();
      const effectivePrices = { ...defaultPrices, ...(overrides.priceLimits ?? {}) };
      const effectiveConcurrency = { ...defaultConcurrency, ...(overrides.readConcurrency ?? {}) };
      return {
        settings: effectivePrices,
        ...effectiveConcurrency,
        updatedAt: null,
        sellerSettings: { ...defaultSellerSettings, supportedArbiterPublicKeys: [...defaultSellerSettings.supportedArbiterPublicKeys] },
      };
    },
    async getUserOverrides() {
      assertOpen();
      const { overrides } = await readUserSetting();
      return { ...(overrides.priceLimits ? { priceLimits: { ...overrides.priceLimits } } : {}), ...(overrides.readConcurrency ? { readConcurrency: { ...overrides.readConcurrency } } : {}) };
    },
    async putGlobalSettings(patch, updatedAt) {
      assertOpen();
      void updatedAt;
      if (!patch || typeof patch !== "object") throw new Error("invalid MSFile global price patch");
      for (const key of Object.keys(patch) as (keyof MsFileGlobalPriceSettings)[]) {
        if (key !== "seedMaxPriceSatoshis" && key !== "blockMaxPriceSatoshis") throw new Error(`unknown price field: ${key}`);
        if (normalizeMsFileSatoshiAmount((patch as Record<string, unknown>)[key]) === undefined) throw new Error(`invalid price field: ${key}`);
      }
      const { overrides, suppliers } = await readUserSetting();
      const next: UserSettingOverrides = {
        ...(overrides.priceLimits || overrides.readConcurrency ? { ...overrides } : {}),
        priceLimits: { ...(overrides.priceLimits ?? {}), ...patch },
      };
      if (overrides.readConcurrency) next.readConcurrency = { ...overrides.readConcurrency };
      await writeUserSetting(next, suppliers);
    },
    async resetGlobalSettings(keys) {
      assertOpen();
      const { overrides, suppliers } = await readUserSetting();
      if (!overrides.priceLimits) return;
      if (keys === undefined) {
        delete overrides.priceLimits;
      } else {
        for (const k of keys) delete overrides.priceLimits[k];
        if (Object.keys(overrides.priceLimits).length === 0) delete overrides.priceLimits;
      }
      await writeUserSetting(overrides, suppliers);
    },
    async putReadConcurrencySettings(patch, updatedAt) {
      assertOpen();
      void updatedAt;
      if (!patch || typeof patch !== "object") throw new Error("invalid MSFile read concurrency patch");
      const allowed = ["mediaBlockReadConcurrency", "globalSeedReadConcurrency", "globalBlockReadConcurrency", "globalStatConcurrency"] as const;
      for (const key of Object.keys(patch)) {
        if (!(allowed as readonly string[]).includes(key)) throw new Error(`unknown concurrency field: ${key}`);
        if (!Number.isSafeInteger((patch as Record<string, unknown>)[key])) throw new Error(`invalid concurrency field: ${key}`);
      }
      const { overrides, suppliers } = await readUserSetting();
      const merged = { ...defaultConcurrency, ...(overrides.readConcurrency ?? {}), ...patch };
      const normalized = normalizeMsFileReadConcurrencySettings(merged);
      if (!normalized) throw new Error("invalid MSFile read concurrency settings");
      // 仅保存明确提交的字段，即使等于缺省也保留。
      const next: UserSettingOverrides = { ...overrides, readConcurrency: { ...(overrides.readConcurrency ?? {}), ...patch } };
      await writeUserSetting(next, suppliers);
    },
    async resetReadConcurrencySettings(keys) {
      assertOpen();
      const { overrides, suppliers } = await readUserSetting();
      if (!overrides.readConcurrency) return;
      if (keys === undefined) {
        delete overrides.readConcurrency;
      } else {
        for (const k of keys) delete overrides.readConcurrency[k];
        if (Object.keys(overrides.readConcurrency).length === 0) delete overrides.readConcurrency;
      }
      await writeUserSetting(overrides, suppliers);
    },
    async putMediaBlockReadConcurrency(input, updatedAt) {
      assertOpen();
      void updatedAt;
      const requested = typeof input === "number" ? input : input.mediaBlockReadConcurrency;
      if (!Number.isSafeInteger(requested)) throw new Error("invalid MSFile read concurrency settings");
      const { overrides, suppliers } = await readUserSetting();
      const merged = { ...defaultConcurrency, ...(overrides.readConcurrency ?? {}), mediaBlockReadConcurrency: requested };
      if (!normalizeMsFileReadConcurrencySettings(merged)) throw new Error("invalid MSFile read concurrency settings");
      await writeUserSetting({ ...overrides, readConcurrency: { ...(overrides.readConcurrency ?? {}), mediaBlockReadConcurrency: requested } }, suppliers);
    },
    async getSellerSettings() {
      assertOpen();
      const overrides = await readSellerOverrides();
      return { ...defaultSellerSettings, ...overrides, supportedArbiterPublicKeys: [...(overrides.supportedArbiterPublicKeys ?? defaultSellerSettings.supportedArbiterPublicKeys)] };
    },
    async getSellerOverrides() {
      assertOpen();
      return { ...(await readSellerOverrides()) };
    },
    async putSellerSettings(patch, updatedAt) {
      assertOpen();
      void updatedAt;
      if (!patch || typeof patch !== "object") throw new Error("Invalid BitFS seller settings patch");
      const current = await readSellerOverrides();
      const next = { ...current, ...patch };
      const effective = { ...defaultSellerSettings, ...next };
      if (!normalizeMsFileSellerSettings(network, effective)) throw new Error("Invalid BitFS seller settings");
      await writeSellerOverrides(next);
    },
    async resetSellerSettings(keys) {
      assertOpen();
      const current = await readSellerOverrides();
      if (keys === undefined) {
        await writeSellerOverrides({});
        return;
      }
      for (const k of keys) delete (current as Record<string, unknown>)[k as string];
      await writeSellerOverrides(current);
    },
    async getBitfsBuyerSettings() {
      assertOpen();
      const overrides = await readBuyerOverrides();
      return { ...defaultBuyerSettings, ...overrides };
    },
    async getBuyerOverrides() {
      assertOpen();
      return { ...(await readBuyerOverrides()) };
    },
    async putBitfsBuyerSettings(patch, updatedAt) {
      assertOpen();
      void updatedAt;
      if (!patch || typeof patch !== "object") throw new Error("Invalid BitFS buyer settings patch");
      const current = await readBuyerOverrides();
      const next = { ...current, ...patch };
      const effective = { ...defaultBuyerSettings, ...next };
      if (!normalizeMsFileBitfsBuyerSettings(network, effective)) throw new Error("Invalid BitFS buyer settings");
      await writeBuyerOverrides(next);
    },
    async resetBitfsBuyerSettings(keys) {
      assertOpen();
      const current = await readBuyerOverrides();
      if (keys === undefined) {
        await writeBuyerOverrides({});
        return;
      }
      for (const k of keys) delete (current as Record<string, unknown>)[k as string];
      await writeBuyerOverrides(current);
    },
    async listSuppliers() {
      assertOpen();
      return (await readUserSetting()).suppliers.map((supplier) => ({ ...supplier, addresses: [...supplier.addresses] }));
    },
    async getSupplier(supplierPublicKeyHex) {
      assertOpen();
      const supplier = (await readUserSetting()).suppliers.find((entry) => entry.supplierPublicKeyHex === supplierPublicKeyHex);
      return supplier ? { ...supplier, addresses: [...supplier.addresses] } : null;
    },
    async upsertSupplier(config) {
      assertOpen();
      const { overrides, suppliers } = await readUserSetting();
      const next = suppliers.filter((entry) => entry.supplierPublicKeyHex !== config.supplierPublicKeyHex);
      if (next.length >= MAX_SUPPLIERS) throw new Error("MSFile supplier limit reached");
      next.push({ ...config, addresses: [...config.addresses] });
      await writeUserSetting(overrides, next);
    },
    async deleteSupplier(supplierPublicKeyHex) {
      assertOpen();
      const { overrides, suppliers } = await readUserSetting();
      await writeUserSetting(overrides, suppliers.filter((entry) => entry.supplierPublicKeyHex !== supplierPublicKeyHex));
    },
    async listAppPolicies() {
      assertOpen();
      const rows: StoredAppPolicyRow[] = [];
      for (const [origin, entry] of await readAppSettings()) {
          if (!entry.msfiles) continue;
          const key: MsFileAppIdentityKey = { ownerPublicKeyHex, origin };
          rows.push({
            policyKey: msFileAppPolicyKeyString(key),
            key,
            override: { ...entry.msfiles },
            updatedAt: Date.parse(entry.lastSeenAt),
          });
      }
      return rows;
    },
    async getAppPolicy(key) {
      assertOpen();
      const origin = canonicalOrigin(key.origin);
      const entry = (await readAppSettings()).get(origin);
      if (!entry?.msfiles) return null;
      return {
        policyKey: msFileAppPolicyKeyString(key),
        key: { ...key },
        override: { ...entry.msfiles },
        updatedAt: Date.parse(entry.lastSeenAt),
      };
    },
    async putAppPolicy(record) {
      assertOpen();
      const override: MsFileAppPriceOverride = {
        ...(record.override.seedMaxPriceSatoshis === undefined ? {} : { seedMaxPriceSatoshis: record.override.seedMaxPriceSatoshis }),
        ...(record.override.blockMaxPriceSatoshis === undefined ? {} : { blockMaxPriceSatoshis: record.override.blockMaxPriceSatoshis }),
      };
      if (Object.keys(override).length === 0) throw new Error("override must contain at least one amount field");
      const nowIso = new Date(record.updatedAt).toISOString();
      await mutateAppEntry(record.key, entry => ({
        ...(entry ?? { name: record.key.origin, firstSeenAt: nowIso, lastSeenAt: nowIso }),
        msfiles: override,
      }));
    },
    async deleteAppPolicy(key) {
      assertOpen();
      await mutateAppEntry(key, entry => {
        if (!entry) throw new Error("App settings entry is unavailable");
        const next = { ...entry };
        delete next.msfiles;
        return next;
      });
    },
    async listAppUsages() {
      assertOpen();
      const rows: StoredAppUsageRow[] = [];
      for (const [origin, entry] of await readAppSettings()) {
          const key: MsFileAppIdentityKey = { ownerPublicKeyHex, origin };
          rows.push({
            usageKey: msFileAppPolicyKeyString(key),
            key,
            appName: entry.name,
            firstSeenAt: Date.parse(entry.firstSeenAt),
            lastSeenAt: Date.parse(entry.lastSeenAt),
          });
      }
      return rows;
    },
    async touchAppUsage(key, appName, now) {
      assertOpen();
      const nowIso = new Date(now).toISOString();
      await mutateAppEntry(key, entry => {
        if (entry && now < Date.parse(entry.firstSeenAt)) throw new Error("app lastSeenAt is before firstSeenAt");
        return { ...entry, name: appName, firstSeenAt: entry?.firstSeenAt ?? nowIso, lastSeenAt: nowIso };
      });
    },
    close() {
      closed = true;
    },
  };
}
