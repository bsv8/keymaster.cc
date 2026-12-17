// MSFile 仓储：买方/卖方/并发偏好经 Settings；应用策略、卖方价格与采集
// 端点在本插件库内分行存储（app_policies / seller_prices / seller_system /
// collector_endpoints），不再经整份 JSON 文档读写。
import type {
  BsvNetwork,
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
import { idbRequest } from "@keymaster/runtime/storage";
import {
  MSFILE_APP_POLICIES_STORE,
  MSFILE_COLLECTOR_ENDPOINTS_STORE,
  MSFILE_SELLER_PRICES_STORE,
  MSFILE_SELLER_SYSTEM_STORE,
} from "../database.js";
import { resolveConnection, type ConnectionProvider } from "./rowStore.js";

const MAX_APP_NAME_LENGTH = 256;
/** 应用来源总数上限（替代旧整文件 16KiB 上限的逐行 sanity 界）。 */
const MAX_APP_ORIGINS = 4096;
const SELLER_SYSTEM_KEY = "system";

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
  /** 整体替换系统仓价格层（逐行差异写）。 */
  putSellerSystemPricing(pricing: MsFileSellerSystemPricing): Promise<void>;
  /** 按 Hash 点读独立售价；显式零价原样保留。 */
  getSellerFilePrice(seedHashHex: string): Promise<MsFileSellerFilePrice | undefined>;
  setSellerFilePrice(seedHashHex: string, price: MsFileSellerFilePrice): Promise<void>;
  resetSellerFilePrice(seedHashHex: string): Promise<void>;
  /** 全部独立售价条目（服务启动缓存预热用，O(已定价数)）。 */
  listSellerPricedEntries(): Promise<Array<{ seedHashHex: string; price: MsFileSellerFilePrice }>>;
  listSellerPricedHashes(): Promise<string[]>;
  /** 系统统一价点读/点写；null 表示未设置（删除单行）。 */
  getSellerSystemPrices(): Promise<MsFileSellerFilePrice | null>;
  setSellerSystemPrices(price: MsFileSellerFilePrice): Promise<void>;
  resetSellerSystemPrices(): Promise<void>;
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
  /** 采集端点集合（成员分行，按 ord 排序）。 */
  listCollectorEndpoints(): Promise<string[]>;
  setCollectorEndpoints(urls: readonly string[]): Promise<void>;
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

export interface MsFileRepositorySettings {
  /** 由钱包权威身份注入；缺省值查询必须显式传递该网络，禁止默认。 */
  network: BsvNetwork;
  /** 当前 active owner；用于生成 App 授权行的稳定身份键。 */
  ownerPublicKeyHex: string;
  /** Settings 统一读写入口：买方、卖方与并发配置。 */
  settingsService: () => SettingsService;
}

/** 兼容旧装配形状的别名：数据库连接 + 上述设置。 */
export interface MsFileRepositoryStores extends MsFileRepositorySettings {
  database: ConnectionProvider;
}

interface AppPolicyRow {
  origin: string;
  name: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

interface SellerPriceRow {
  seedHashHex: string;
  seedPriceSatoshis: string;
  fullBlockPriceSatoshis: string;
  updatedAt: string;
}

interface SellerSystemRow {
  key: string;
  seedPriceSatoshis: string;
  fullBlockPriceSatoshis: string;
  updatedAt: string;
}

interface CollectorEndpointRow {
  url: string;
  ord: number;
}

function fail(message: string): never {
  throw new Error(message);
}

function parseIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string") fail(`${label} must be an ISO-8601 string`);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) fail(`${label} must be a valid ISO-8601 timestamp`);
  return new Date(parsed).toISOString();
}

function validateAppRow(row: AppPolicyRow): AppPolicyRow {
  if (typeof row.name !== "string" || row.name.length === 0 || row.name.length > MAX_APP_NAME_LENGTH) fail(`MSFile app settings origins.${row.origin}.name is invalid`);
  const firstSeenAt = parseIsoTimestamp(row.firstSeenAt, `MSFile app settings origins.${row.origin}.firstSeenAt`);
  const lastSeenAt = parseIsoTimestamp(row.lastSeenAt, `MSFile app settings origins.${row.origin}.lastSeenAt`);
  if (Date.parse(lastSeenAt) < Date.parse(firstSeenAt)) fail(`MSFile app settings origins.${row.origin}.lastSeenAt is before firstSeenAt`);
  return { origin: row.origin, name: row.name, firstSeenAt, lastSeenAt };
}

function pricePairOf(row: SellerPriceRow | SellerSystemRow): MsFileSellerFilePrice {
  return { seedPriceSatoshis: row.seedPriceSatoshis, fullBlockPriceSatoshis: row.fullBlockPriceSatoshis };
}

function normalizePricePair(price: MsFileSellerFilePrice | undefined): MsFileSellerFilePrice {
  if (!price) fail("Invalid seller system price");
  const seedPriceSatoshis = normalizeMsFileSatoshiAmount(price.seedPriceSatoshis);
  const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(price.fullBlockPriceSatoshis);
  if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) fail("Invalid seller system price");
  return { seedPriceSatoshis, fullBlockPriceSatoshis };
}

export async function openMsFileRepository(
  connectionProvider: ConnectionProvider,
  settingsInput: MsFileRepositorySettings,
): Promise<MsFileRepository> {
  if (!connectionProvider) throw new Error("MSFile repository requires a plugin database connection");
  if (!settingsInput?.settingsService) throw new Error("MSFile repository requires Settings service");
  const ownerPublicKeyHex = settingsInput.ownerPublicKeyHex;
  if (typeof ownerPublicKeyHex !== "string" || !isValidMsFileSupplierPublicKeyHex(ownerPublicKeyHex)) {
    throw new Error("MSFile owner public key is invalid");
  }
  if (settingsInput.network !== "main" && settingsInput.network !== "test") {
    throw new Error("MSFile repository requires an explicit wallet network");
  }
  const network: BsvNetwork = settingsInput.network;
  const connection = await resolveConnection(connectionProvider);
  const defaultSellerSettings = msFileDefaultSellerSettings(network);
  const defaultConcurrency = msFileReadConcurrencyDefaults(network);
  const defaultBuyerSettings = msFileBitfsBuyerSettingsDefault(network);
  let closed = false;
  const assertOpen = () => { if (closed) throw new Error("MSFile storage is closed"); };
  const settings = settingsInput.settingsService();
  const buyer = settingsGroup(settings, "msfile.buyer", defaultBuyerSettings);
  const seller = settingsGroup(settings, "msfile.seller", defaultSellerSettings);
  const concurrency = settingsGroup(settings, "msfile.readConcurrency", defaultConcurrency);
  async function updateConcurrency(patch: Partial<MsFileReadConcurrencySettings>) {
    assertOpen();
    if (!normalizeMsFileReadConcurrencySettings({ ...await concurrency.read(), ...patch })) throw new Error("invalid MSFile read concurrency settings");
    await concurrency.patch(patch);
  }

  const readAppRow = async (tx: IDBTransaction, origin: string): Promise<AppPolicyRow | undefined> => {
    const row = await idbRequest(tx.objectStore(MSFILE_APP_POLICIES_STORE).get(origin) as IDBRequest<AppPolicyRow | undefined>);
    return row === undefined ? undefined : validateAppRow(row);
  };
  const listAppRows = async (): Promise<AppPolicyRow[]> => {
    assertOpen();
    return connection.run([MSFILE_APP_POLICIES_STORE], "readonly", async (tx) => {
      const rows = await idbRequest(tx.objectStore(MSFILE_APP_POLICIES_STORE).getAll() as IDBRequest<AppPolicyRow[]>);
      return rows.map(validateAppRow);
    });
  };
  const mutateAppEntry = async (
    key: MsFileAppIdentityKey,
    mutate: (entry: AppPolicyRow | undefined) => AppPolicyRow,
  ): Promise<void> => {
    assertOpen();
    const origin = canonicalOrigin(key.origin);
    if (origin !== key.origin) throw new Error('MSFile app origin is not canonical');
    await connection.run([MSFILE_APP_POLICIES_STORE], "readwrite", async (tx) => {
      const objectStore = tx.objectStore(MSFILE_APP_POLICIES_STORE);
      const existing = await readAppRow(tx, origin);
      const next = validateAppRow(mutate(existing));
      if (!existing) {
        const count = await idbRequest(objectStore.count() as IDBRequest<number>);
        if (count >= MAX_APP_ORIGINS) fail("MSFile app origins exceed the storage limit");
      }
      await idbRequest(objectStore.put(next) as IDBRequest<IDBValidKey>);
    });
  };

  const readSellerPriceRow = async (tx: IDBTransaction, seedHashHex: string): Promise<SellerPriceRow | undefined> =>
    idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).get(seedHashHex) as IDBRequest<SellerPriceRow | undefined>);
  const readSystemRow = async (tx: IDBTransaction): Promise<SellerSystemRow | undefined> =>
    idbRequest(tx.objectStore(MSFILE_SELLER_SYSTEM_STORE).get(SELLER_SYSTEM_KEY) as IDBRequest<SellerSystemRow | undefined>);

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
      return { ...(Object.keys(readConcurrency).length ? { readConcurrency } : {}) };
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
      return connection.run([MSFILE_SELLER_SYSTEM_STORE, MSFILE_SELLER_PRICES_STORE], "readonly", async (tx) => {
        const [system, rows] = await Promise.all([readSystemRow(tx), idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).getAll() as IDBRequest<SellerPriceRow[]>)]);
        const files: MsFileSellerFilePrices = {};
        for (const row of rows) files[row.seedHashHex] = pricePairOf(row);
        return { ...(system ? { prices: pricePairOf(system) } : {}), files };
      });
    },
    async putSellerSystemPricing(pricing) {
      assertOpen();
      const now = new Date().toISOString();
      const system = pricing?.prices ? normalizePricePair(pricing.prices) : undefined;
      const files = new Map<string, MsFileSellerFilePrice>();
      for (const [seedHashHex, price] of Object.entries(pricing?.files ?? {})) {
        if (!isValidMsFileHashHex(seedHashHex)) throw new Error("Invalid seller file price seed hash");
        files.set(seedHashHex, normalizePricePair(price));
      }
      await connection.run([MSFILE_SELLER_SYSTEM_STORE, MSFILE_SELLER_PRICES_STORE], "readwrite", async (tx) => {
        const systemStore = tx.objectStore(MSFILE_SELLER_SYSTEM_STORE);
        const priceStore = tx.objectStore(MSFILE_SELLER_PRICES_STORE);
        if (system) {
          await idbRequest(systemStore.put({ key: SELLER_SYSTEM_KEY, ...system, updatedAt: now } satisfies SellerSystemRow) as IDBRequest<IDBValidKey>);
        } else {
          await idbRequest(systemStore.delete(SELLER_SYSTEM_KEY) as IDBRequest<undefined>);
        }
        const existing = await idbRequest(priceStore.getAll() as IDBRequest<SellerPriceRow[]>);
        for (const row of existing) {
          if (!files.has(row.seedHashHex)) await idbRequest(priceStore.delete(row.seedHashHex) as IDBRequest<undefined>);
        }
        for (const [seedHashHex, price] of files) {
          await idbRequest(priceStore.put({ seedHashHex, ...price, updatedAt: now } satisfies SellerPriceRow) as IDBRequest<IDBValidKey>);
        }
      });
    },
    async getSellerFilePrice(seedHashHex) {
      assertOpen();
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) return undefined;
      const row = await connection.run([MSFILE_SELLER_PRICES_STORE], "readonly", (tx) => readSellerPriceRow(tx, seed));
      return row ? pricePairOf(row) : undefined;
    },
    async setSellerFilePrice(seedHashHex, price) {
      assertOpen();
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) throw new Error("Invalid seller file price seed hash");
      const normalized = normalizePricePair(price);
      const now = new Date().toISOString();
      await connection.run([MSFILE_SELLER_PRICES_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).put({ seedHashHex: seed, ...normalized, updatedAt: now } satisfies SellerPriceRow) as IDBRequest<IDBValidKey>);
      });
    },
    async resetSellerFilePrice(seedHashHex) {
      assertOpen();
      const seed = seedHashHex.toLowerCase();
      if (!isValidMsFileHashHex(seed)) return;
      await connection.run([MSFILE_SELLER_PRICES_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).delete(seed) as IDBRequest<undefined>);
      });
    },
    async listSellerPricedEntries() {
      assertOpen();
      const rows = await connection.run([MSFILE_SELLER_PRICES_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).getAll() as IDBRequest<SellerPriceRow[]>));
      return rows.map((row) => ({ seedHashHex: row.seedHashHex, price: pricePairOf(row) }));
    },
    async listSellerPricedHashes() {
      assertOpen();
      const rows = await connection.run([MSFILE_SELLER_PRICES_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(MSFILE_SELLER_PRICES_STORE).getAll() as IDBRequest<SellerPriceRow[]>));
      return rows.map((row) => row.seedHashHex);
    },
    async getSellerSystemPrices() {
      assertOpen();
      const row = await connection.run([MSFILE_SELLER_SYSTEM_STORE], "readonly", (tx) => readSystemRow(tx));
      return row ? pricePairOf(row) : null;
    },
    async setSellerSystemPrices(price) {
      assertOpen();
      const normalized = normalizePricePair(price);
      const now = new Date().toISOString();
      await connection.run([MSFILE_SELLER_SYSTEM_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(MSFILE_SELLER_SYSTEM_STORE).put({ key: SELLER_SYSTEM_KEY, ...normalized, updatedAt: now } satisfies SellerSystemRow) as IDBRequest<IDBValidKey>);
      });
    },
    async resetSellerSystemPrices() {
      assertOpen();
      await connection.run([MSFILE_SELLER_SYSTEM_STORE], "readwrite", async (tx) => {
        await idbRequest(tx.objectStore(MSFILE_SELLER_SYSTEM_STORE).delete(SELLER_SYSTEM_KEY) as IDBRequest<undefined>);
      });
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
      const rows: StoredAppPolicyRow[] = [];
      for (const entry of await listAppRows()) {
        const key: MsFileAppIdentityKey = { ownerPublicKeyHex, origin: entry.origin };
        rows.push({ policyKey: msFileAppPolicyKeyString(key), key, updatedAt: Date.parse(entry.lastSeenAt) });
      }
      return rows;
    },
    async getAppPolicy(key) {
      assertOpen();
      const origin = canonicalOrigin(key.origin);
      const entry = await connection.run([MSFILE_APP_POLICIES_STORE], "readonly", (tx) => readAppRow(tx, origin));
      if (!entry) return null;
      return { policyKey: msFileAppPolicyKeyString(key), key: { ...key }, updatedAt: Date.parse(entry.lastSeenAt) };
    },
    async listAppUsages() {
      const rows: StoredAppUsageRow[] = [];
      for (const entry of await listAppRows()) {
        const key: MsFileAppIdentityKey = { ownerPublicKeyHex, origin: entry.origin };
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
        return {
          origin: canonicalOrigin(key.origin),
          name: appName,
          firstSeenAt: entry?.firstSeenAt ?? nowIso,
          lastSeenAt: nowIso,
        };
      });
    },
    async listCollectorEndpoints() {
      assertOpen();
      const rows = await connection.run([MSFILE_COLLECTOR_ENDPOINTS_STORE], "readonly", (tx) =>
        idbRequest(tx.objectStore(MSFILE_COLLECTOR_ENDPOINTS_STORE).getAll() as IDBRequest<CollectorEndpointRow[]>));
      return rows.sort((a, b) => a.ord - b.ord).map((row) => row.url);
    },
    async setCollectorEndpoints(urls) {
      assertOpen();
      const next = [...new Set(urls)];
      await connection.run([MSFILE_COLLECTOR_ENDPOINTS_STORE], "readwrite", async (tx) => {
        const objectStore = tx.objectStore(MSFILE_COLLECTOR_ENDPOINTS_STORE);
        const existing = await idbRequest(objectStore.getAll() as IDBRequest<CollectorEndpointRow[]>);
        const keep = new Set(next);
        for (const row of existing) {
          if (!keep.has(row.url)) await idbRequest(objectStore.delete(row.url) as IDBRequest<undefined>);
        }
        for (let ord = 0; ord < next.length; ord += 1) {
          await idbRequest(objectStore.put({ url: next[ord]!, ord } satisfies CollectorEndpointRow) as IDBRequest<IDBValidKey>);
        }
      });
    },
    close() {
      closed = true;
    },
  };
}
