// 普通偏好由 Settings 管理，应用授权额度及使用记录仍归 MSFile。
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
  SettingsService,
} from "@keymaster/contracts";
import {
  settingsGroup,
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

/** 应用授权与用量记录。 */
const APP_SETTINGS_FILE = "app-settings.json";
const APP_SETTINGS_FORMAT = "keymaster.app-settings";
/** 单文件上限，与 KeymasterFormats 文档一致。 */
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
  getSellerSettings(): Promise<MsFileSellerSettings>;
  putSellerSettings(settings: Partial<MsFileSellerSettings>, updatedAt: number): Promise<void>;
  resetSellerSettings(keys?: (keyof MsFileSellerSettings)[]): Promise<void>;
  /** 通过 Settings 读取生效的买方策略。 */
  getBitfsBuyerSettings(): Promise<MsFileBitfsBuyerSettings>;
  /** 局部保存买方策略：仅合并明确提交的字段。 */
  putBitfsBuyerSettings(settings: Partial<MsFileBitfsBuyerSettings>, updatedAt: number): Promise<void>;
  resetBitfsBuyerSettings(keys?: (keyof MsFileBitfsBuyerSettings)[]): Promise<void>;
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
  /** Settings 统一读写入口：买方、卖方、价格、并发和供应商配置。 */
  settingsService: () => import("@keymaster/contracts").SettingsService;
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
  const label = `msfile.suppliers[${index}]`;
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
  if (!stores.settingsService) {
    throw new Error("MSFile repository requires Settings service");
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
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("MSFile storage is closed"); };
  const settings = stores.settingsService();
  const buyer = settingsGroup(settings, "msfile.buyer", defaultBuyerSettings);
  const seller = settingsGroup(settings, "msfile.seller", defaultSellerSettings);
  const prices = settingsGroup(settings, "msfile.priceLimits", defaultPrices);
  const concurrency = settingsGroup(settings, "msfile.readConcurrency", defaultConcurrency);
  async function updateConcurrency(patch: Partial<MsFileReadConcurrencySettings>) {
    assertOpen();
    if (!normalizeMsFileReadConcurrencySettings({ ...await concurrency.read(), ...patch })) throw new Error("invalid MSFile read concurrency settings");
    await concurrency.patch(patch);
  }
  async function suppliers() {
    assertOpen();
    return (await settings.get("msfile.suppliers")).map(parseSupplier);
  }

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
      const [settings, limits, sellerSettings] = await Promise.all([prices.read(), concurrency.read(), seller.read()]);
      return { settings, ...limits, updatedAt: null, sellerSettings };
    },
    async getUserOverrides() {
      assertOpen();
      const [priceLimits, readConcurrency] = await Promise.all([prices.overrides(), concurrency.overrides()]);
      return {
        ...(Object.keys(priceLimits).length ? { priceLimits } : {}),
        ...(Object.keys(readConcurrency).length ? { readConcurrency } : {}),
      };
    },
    async putGlobalSettings(patch) { assertOpen(); await prices.patch(patch); },
    async resetGlobalSettings(keys) { assertOpen(); await prices.clear(keys); },
    putReadConcurrencySettings: updateConcurrency,
    async resetReadConcurrencySettings(keys) { assertOpen(); await concurrency.clear(keys); },
    async putMediaBlockReadConcurrency(input) {
      await updateConcurrency({ mediaBlockReadConcurrency: typeof input === "number" ? input : input.mediaBlockReadConcurrency });
    },
    async getSellerSettings() { assertOpen(); return seller.read(); },
    async getSellerOverrides() { assertOpen(); return seller.overrides(); },
    async putSellerSettings(patch) {
      assertOpen();
      if (!normalizeMsFileSellerSettings(network, { ...await seller.read(), ...patch })) throw new Error("Invalid BitFS seller settings");
      await seller.patch(patch);
    },
    async resetSellerSettings(keys) { assertOpen(); await seller.clear(keys); },
    async getBitfsBuyerSettings() { assertOpen(); return buyer.read(); },
    async getBuyerOverrides() { assertOpen(); return buyer.overrides(); },
    async putBitfsBuyerSettings(patch) {
      assertOpen();
      if (!normalizeMsFileBitfsBuyerSettings(network, { ...await buyer.read(), ...patch })) throw new Error("Invalid BitFS buyer settings");
      await buyer.patch(patch);
    },
    async resetBitfsBuyerSettings(keys) { assertOpen(); await buyer.clear(keys); },
    listSuppliers: suppliers,
    async getSupplier(key) { return (await suppliers()).find(item => item.supplierPublicKeyHex === key) ?? null; },
    async upsertSupplier(config) {
      const next = (await suppliers()).filter(item => item.supplierPublicKeyHex !== config.supplierPublicKeyHex);
      if (next.length >= MAX_SUPPLIERS) throw new Error("MSFile supplier limit reached");
      next.push(parseSupplier(config, next.length));
      await settings.set("msfile.suppliers", next);
    },
    async deleteSupplier(key) {
      const next = (await suppliers()).filter(item => item.supplierPublicKeyHex !== key);
      await settings.set("msfile.suppliers", next);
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
