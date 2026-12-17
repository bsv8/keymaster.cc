// MSFile 仓储：买方/卖方/并发偏好经 Settings；应用策略与采集端点在本插件库
// 内分行存储（app_policies / collector_endpoints），不再经整份 JSON 文档读写。
// 卖方价格真值已迁 bitfs 域（见 bitfs/sellerPricing.ts）。
import type {
  BsvNetwork,
  MsFileAppIdentityKey,
  MsFileBitfsBuyerSettings,
  MsFileReadConcurrencySettings,
  MsFileSellerSettings,
  SettingsService,
} from "@keymaster/contracts";
import {
  settingsGroup,
  canonicalOrigin,
  msFileReadConcurrencyDefaults,
  msFileBitfsBuyerSettingsDefault,
  msFileDefaultSellerSettings,
  isValidMsFileSupplierPublicKeyHex,
  msFileAppPolicyKeyString,
  normalizeMsFileReadConcurrencySettings,
  normalizeMsFileBitfsBuyerSettings,
  normalizeMsFileSellerSettings,
} from "@keymaster/contracts";
import type { SqliteDomainClient, SqliteRow } from "@keymaster/contracts";

const DOMAIN = "msfile";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

const MAX_APP_NAME_LENGTH = 256;
/** 应用来源总数上限（替代旧整文件 16KiB 上限的逐行 sanity 界）。 */
const MAX_APP_ORIGINS = 4096;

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

/** 兼容旧装配形状的别名：SQLite 受限客户端 + 上述设置。 */
export interface MsFileRepositoryStores extends MsFileRepositorySettings {
  database: SqliteDomainClient;
}

interface AppPolicyRow {
  origin: string;
  name: string;
  firstSeenAt: string;
  lastSeenAt: string;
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

export async function openMsFileRepository(
  client: SqliteDomainClient,
  settingsInput: MsFileRepositorySettings,
): Promise<MsFileRepository> {
  if (!client) throw new Error("MSFile repository requires a plugin database connection");
  if (!settingsInput?.settingsService) throw new Error("MSFile repository requires Settings service");
  const ownerPublicKeyHex = settingsInput.ownerPublicKeyHex;
  if (typeof ownerPublicKeyHex !== "string" || !isValidMsFileSupplierPublicKeyHex(ownerPublicKeyHex)) {
    throw new Error("MSFile owner public key is invalid");
  }
  if (settingsInput.network !== "main" && settingsInput.network !== "test") {
    throw new Error("MSFile repository requires an explicit wallet network");
  }
  const network: BsvNetwork = settingsInput.network;
  const connection = client;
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

  const appRowFromSql = (row: SqliteRow): AppPolicyRow => validateAppRow({
    origin: String(row.origin),
    name: String(row.name),
    firstSeenAt: String(row.first_seen_at),
    lastSeenAt: String(row.last_seen_at),
  });
  const readAppRow = async (origin: string): Promise<AppPolicyRow | undefined> => {
    const rows = await connection.query(DOMAIN, "msfile.getAppPolicy", [origin]);
    return rows[0] ? appRowFromSql(rows[0]) : undefined;
  };
  const listAppRows = async (): Promise<AppPolicyRow[]> => {
    assertOpen();
    const rows = await connection.query(DOMAIN, "msfile.listAppPolicies");
    return rows.map(appRowFromSql);
  };
  const mutateAppEntry = async (
    key: MsFileAppIdentityKey,
    mutate: (entry: AppPolicyRow | undefined) => AppPolicyRow,
  ): Promise<void> => {
    assertOpen();
    const origin = canonicalOrigin(key.origin);
    if (origin !== key.origin) throw new Error('MSFile app origin is not canonical');
    const existing = await readAppRow(origin);
    const next = validateAppRow(mutate(existing));
    if (!existing) {
      const countRows = await connection.query(DOMAIN, "msfile.countAppPolicies");
      if (Number(countRows[0]?.n ?? 0) >= MAX_APP_ORIGINS) fail("MSFile app origins exceed the storage limit");
    }
    await connection.execute(DOMAIN, "msfile.upsertAppPolicy", [next.origin, next.name, next.firstSeenAt, next.lastSeenAt]);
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
      const entry = await readAppRow(origin);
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
      const rows = await connection.query(DOMAIN, "msfile.listCollectorEndpoints");
      return rows.map((row) => String(row.url));
    },
    async setCollectorEndpoints(urls) {
      assertOpen();
      const next = [...new Set(urls)];
      await connection.transact(DOMAIN, [
        { statementId: "msfile.clearCollectorEndpoints" },
        ...next.map((url, ord) => ({ statementId: "msfile.insertCollectorEndpoint", params: [url, ord] })),
      ]);
    },
    close() {
      closed = true;
    },
  };
}
