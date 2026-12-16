// 普通偏好由 Settings 管理，应用使用记录仍归 MSFile（读取限价覆盖已随 V2 移除）。
import type {
  BsvNetwork,
  BorrowedModuleFileStore,
  MsFileAppIdentityKey,
  MsFileBitfsBuyerSettings,
  MsFileReadConcurrencySettings,
  MsFileSellerFilePrice,
  MsFileSellerFilePrices,
  MsFileSellerSystemPricing,
  MsFileSellerSettings,
  SettingsService,
} from "@keymaster/contracts";
import {
  settingsGroup,
  canonicalOrigin,
  msFileReadConcurrencyDefaults,
  msFileBitfsBuyerSettingsDefault,
  msFileDefaultSellerSettings,
  isValidMsFileHashHex,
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
const MAX_APP_NAME_LENGTH = 256;
/** 逐文件独立售价表（按 Seed Hash），存于 msfile 模块根。 */
const SELLER_FILE_PRICES_FILE = "seller-file-prices.json";
const SELLER_FILE_PRICES_FORMAT = "keymaster.seller-file-prices";
const MAX_SELLER_FILE_PRICES_BYTES = 16 * 1024 * 1024;
const MAX_SELLER_FILE_PRICES = 100_000;

export interface MsFileRepository {
  /** 当前钱包网络；所有缺省值查询以此显式网络为准。 */
  getNetwork(): BsvNetwork;
  getGlobalSettings(): Promise<MsFileGlobalSettingsSnapshot | null>;
  putReadConcurrencySettings(settings: Partial<MsFileReadConcurrencySettings>, updatedAt: number): Promise<void>;
  resetReadConcurrencySettings(keys?: (keyof MsFileReadConcurrencySettings)[]): Promise<void>;
  putMediaBlockReadConcurrency(settings: { mediaBlockReadConcurrency: number } | number, updatedAt: number): Promise<void>;
  /** 保存当前钱包的卖方交易条件。 */
  getSellerSettings(): Promise<MsFileSellerSettings>;
  putSellerSettings(settings: Partial<MsFileSellerSettings>, updatedAt: number): Promise<void>;
  resetSellerSettings(keys?: (keyof MsFileSellerSettings)[]): Promise<void>;
  /** 读取系统仓价格层（系统统一价与逐文件价）；独立于 BitFS 全局价。 */
  getSellerSystemPricing(): Promise<MsFileSellerSystemPricing>;
  /** 整体替换系统仓价格层。 */
  putSellerSystemPricing(pricing: MsFileSellerSystemPricing): Promise<void>;
  /** 通过 Settings 读取生效的买方策略。 */
  getBitfsBuyerSettings(): Promise<MsFileBitfsBuyerSettings>;
  /** 局部保存买方策略：仅合并明确提交的字段。 */
  putBitfsBuyerSettings(settings: Partial<MsFileBitfsBuyerSettings>, updatedAt: number): Promise<void>;
  resetBitfsBuyerSettings(keys?: (keyof MsFileBitfsBuyerSettings)[]): Promise<void>;
  /** 查询用户原始设置（Overrides），用于设置页展示来源与恢复。 */
  getUserOverrides?(): Promise<{ readConcurrency?: Partial<MsFileReadConcurrencySettings> }>;
  getBuyerOverrides?(): Promise<Partial<MsFileBitfsBuyerSettings>>;
  getSellerOverrides?(): Promise<Partial<MsFileSellerSettings>>;
  listAppPolicies(): Promise<StoredAppPolicyRow[]>;
  getAppPolicy(key: MsFileAppIdentityKey): Promise<StoredAppPolicyRow | null>;
  listAppUsages(): Promise<StoredAppUsageRow[]>;
  touchAppUsage(key: MsFileAppIdentityKey, appName: string, now: number): Promise<void>;
  close(): void;
}

export interface StoredAppPolicyRow {
  policyKey: string;
  key: MsFileAppIdentityKey;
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
  mediaBlockReadConcurrency?: number;
  globalSeedReadConcurrency?: number;
  globalBlockReadConcurrency?: number;
  updatedAt: number | null;
  /** 当前 Key 的卖方配置。 */
  sellerSettings: MsFileSellerSettings;
}

/**
 * Repository 依赖的文件句柄。
 *
 * settings 是 `msfile/` 模块根；appSettings 是平台管理的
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
  /** Settings 统一读写入口：买方、卖方、价格与并发配置。 */
  settingsService: () => import("@keymaster/contracts").SettingsService;
}

interface StoredAppEntry {
  name: string;
  firstSeenAt: string;
  lastSeenAt: string;
  // 历史 msfiles（应用级读取限价覆盖）与曾写入的名称映射字段读取时忽略，回写时不再产生；
  // 已存可选字段不参与解析或新写入，也不因移除名称功能清空授权数据。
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

function parseAppEntry(value: unknown, origin: string): StoredAppEntry {
  const label = `MSFile app settings origins.${origin}`;
  const record = expectRecord(value, label);
  if (typeof record.name !== "string" || record.name.length === 0 || record.name.length > MAX_APP_NAME_LENGTH) fail(`${label}.name is invalid`);
  const firstSeenAt = parseIsoTimestamp(record.firstSeenAt, `${label}.firstSeenAt`);
  const lastSeenAt = parseIsoTimestamp(record.lastSeenAt, `${label}.lastSeenAt`);
  if (Date.parse(lastSeenAt) < Date.parse(firstSeenAt)) fail(`${label}.lastSeenAt is before firstSeenAt`);
  return { name: record.name, firstSeenAt, lastSeenAt };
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
    };
  }
  return encodeJsonObject({ format: APP_SETTINGS_FORMAT, version: 2, origins: record });
}

interface StoredSellerFilePrice extends MsFileSellerFilePrice { updatedAt: string }

interface StoredSellerSystemPricing {
  prices: StoredSellerFilePrice | null;
  files: Map<string, StoredSellerFilePrice>;
}

function parseStoredSellerPrice(entry: unknown, label: string): StoredSellerFilePrice {
  const record = expectRecord(entry, label);
  assertKnownKeys(record, ["seedPriceSatoshis", "fullBlockPriceSatoshis", "updatedAt"], label);
  const seedPriceSatoshis = normalizeMsFileSatoshiAmount(record.seedPriceSatoshis);
  const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(record.fullBlockPriceSatoshis);
  if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) fail(`${label} has an invalid price`);
  return {
    seedPriceSatoshis,
    fullBlockPriceSatoshis,
    updatedAt: parseIsoTimestamp(record.updatedAt, `${label}.updatedAt`),
  };
}

function parseStoredSellerFiles(recordValue: unknown, label: string): Map<string, StoredSellerFilePrice> {
  const filesRecord = expectRecord(recordValue, `${label} files`);
  const entries = Object.entries(filesRecord);
  if (entries.length > MAX_SELLER_FILE_PRICES) fail(`${label} has too many entries`);
  const files = new Map<string, StoredSellerFilePrice>();
  for (const [seedHashHex, entry] of entries) {
    if (!isValidMsFileHashHex(seedHashHex)) fail(`${label} has an invalid seed hash: ${seedHashHex}`);
    files.set(seedHashHex, parseStoredSellerPrice(entry, `${label} files.${seedHashHex}`));
  }
  return files;
}

/**
 * 系统仓价格文件：v3 为当前单层格式；v1（仅系统逐文件价）与 v2（按仓分桶）
 * 只读取其中的系统层，应用仓价格随硬切换不再使用。
 */
function parseSellerSystemPricingFile(bytes: Uint8Array): StoredSellerSystemPricing {
  const label = "Keymaster seller file prices";
  const raw = decodeJsonObject(bytes, MAX_SELLER_FILE_PRICES_BYTES, label);
  if (raw.format !== SELLER_FILE_PRICES_FORMAT) fail(`${label} format/version is invalid`);
  if (raw.version === 1) {
    assertKnownKeys(raw, ["format", "version", "files"], label);
    return { prices: null, files: parseStoredSellerFiles(raw.files, label) };
  }
  if (raw.version === 2) {
    assertKnownKeys(raw, ["format", "version", "buckets"], label);
    const bucketsRecord = expectRecord(raw.buckets, `${label} buckets`);
    const system = bucketsRecord["system"];
    if (system === undefined) return { prices: null, files: new Map() };
    const record = expectRecord(system, `${label} buckets.system`);
    assertKnownKeys(record, ["prices", "files"], `${label} buckets.system`);
    return {
      prices: record.prices === null ? null : parseStoredSellerPrice(record.prices, `${label} buckets.system.prices`),
      files: parseStoredSellerFiles(record.files, `${label} buckets.system`),
    };
  }
  if (raw.version !== 3) fail(`${label} format/version is invalid`);
  assertKnownKeys(raw, ["format", "version", "prices", "files"], label);
  return {
    prices: raw.prices === null ? null : parseStoredSellerPrice(raw.prices, `${label}.prices`),
    files: parseStoredSellerFiles(raw.files, label),
  };
}

function serializeStoredSellerPrice(price: StoredSellerFilePrice): Record<string, unknown> {
  return {
    seedPriceSatoshis: price.seedPriceSatoshis,
    fullBlockPriceSatoshis: price.fullBlockPriceSatoshis,
    updatedAt: price.updatedAt,
  };
}

function serializeSellerSystemPricingFile(pricing: StoredSellerSystemPricing): Uint8Array {
  const files: Record<string, unknown> = {};
  for (const seedHashHex of [...pricing.files.keys()].sort()) {
    files[seedHashHex] = serializeStoredSellerPrice(pricing.files.get(seedHashHex)!);
  }
  return encodeJsonObject({
    format: SELLER_FILE_PRICES_FORMAT,
    version: 3,
    prices: pricing.prices ? serializeStoredSellerPrice(pricing.prices) : null,
    files,
  });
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
  const defaultSellerSettings = msFileDefaultSellerSettings(network);
  const defaultConcurrency = msFileReadConcurrencyDefaults(network);
  const defaultBuyerSettings = msFileBitfsBuyerSettingsDefault(network);
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("MSFile storage is closed"); };
  const settings = stores.settingsService();
  const buyer = settingsGroup(settings, "msfile.buyer", defaultBuyerSettings);
  const seller = settingsGroup(settings, "msfile.seller", defaultSellerSettings);
  const concurrency = settingsGroup(settings, "msfile.readConcurrency", defaultConcurrency);
  async function updateConcurrency(patch: Partial<MsFileReadConcurrencySettings>) {
    assertOpen();
    if (!normalizeMsFileReadConcurrencySettings({ ...await concurrency.read(), ...patch })) throw new Error("invalid MSFile read concurrency settings");
    await concurrency.patch(patch);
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
    async getGlobalSettings() {
      assertOpen();
      const [limits, sellerSettings] = await Promise.all([concurrency.read(), seller.read()]);
      return { ...limits, updatedAt: null, sellerSettings };
    },
    async getUserOverrides() {
      assertOpen();
      const readConcurrency = await concurrency.overrides();
      return {
        ...(Object.keys(readConcurrency).length ? { readConcurrency } : {}),
      };
    },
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
    async getSellerSystemPricing() {
      assertOpen();
      const file = await stores.settings.get(SELLER_FILE_PRICES_FILE);
      if (!file) return { files: {} };
      const pricing = parseSellerSystemPricingFile(file.bytes);
      const files: MsFileSellerFilePrices = {};
      for (const [seedHashHex, price] of pricing.files) {
        files[seedHashHex] = { seedPriceSatoshis: price.seedPriceSatoshis, fullBlockPriceSatoshis: price.fullBlockPriceSatoshis };
      }
      return {
        ...(pricing.prices ? { prices: { seedPriceSatoshis: pricing.prices.seedPriceSatoshis, fullBlockPriceSatoshis: pricing.prices.fullBlockPriceSatoshis } } : {}),
        files,
      };
    },
    async putSellerSystemPricing(pricing) {
      assertOpen();
      const now = new Date().toISOString();
      const storedPair = (price: MsFileSellerFilePrice | undefined): StoredSellerFilePrice | null => {
        if (!price) return null;
        const seedPriceSatoshis = normalizeMsFileSatoshiAmount(price.seedPriceSatoshis);
        const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(price.fullBlockPriceSatoshis);
        if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) throw new Error("Invalid seller system price");
        return { seedPriceSatoshis, fullBlockPriceSatoshis, updatedAt: now };
      };
      const fileEntries = Object.entries(pricing?.files ?? {});
      if (fileEntries.length > MAX_SELLER_FILE_PRICES) throw new Error("Too many seller file prices");
      const files = new Map<string, StoredSellerFilePrice>();
      for (const [seedHashHex, price] of fileEntries) {
        if (!isValidMsFileHashHex(seedHashHex)) throw new Error("Invalid seller file price seed hash");
        files.set(seedHashHex, storedPair(price)!);
      }
      const bytes = serializeSellerSystemPricingFile({ prices: storedPair(pricing?.prices), files });
      if (bytes.byteLength > MAX_SELLER_FILE_PRICES_BYTES) throw new Error("Seller file prices exceed the storage limit");
      await stores.settings.put(SELLER_FILE_PRICES_FILE, bytes);
    },
    async getBitfsBuyerSettings() { assertOpen(); return buyer.read(); },
    async getBuyerOverrides() { assertOpen(); return buyer.overrides(); },
    async putBitfsBuyerSettings(patch) {
      assertOpen();
      if (!normalizeMsFileBitfsBuyerSettings(network, { ...await buyer.read(), ...patch })) throw new Error("Invalid BitFS buyer settings");
      await buyer.patch(patch);
    },
    async resetBitfsBuyerSettings(keys) { assertOpen(); await buyer.clear(keys); },
    async listAppPolicies() {
      assertOpen();
      const rows: StoredAppPolicyRow[] = [];
      for (const [origin, entry] of await readAppSettings()) {
          const key: MsFileAppIdentityKey = { ownerPublicKeyHex, origin };
          rows.push({
            policyKey: msFileAppPolicyKeyString(key),
            key,
            updatedAt: Date.parse(entry.lastSeenAt),
          });
      }
      return rows;
    },
    async getAppPolicy(key) {
      assertOpen();
      const origin = canonicalOrigin(key.origin);
      const entry = (await readAppSettings()).get(origin);
      if (!entry) return null;
      return {
        policyKey: msFileAppPolicyKeyString(key),
        key: { ...key },
        updatedAt: Date.parse(entry.lastSeenAt),
      };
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
