// Sat 配置只包含用户供应商和选择，存于共享 SQLite 的 sat 域（sahpool 后端）。
// 远端观察及运行状态不落库。内置缺省供应商不复制，只在内存注入。
import type {
  BsvNetwork,
  SqliteDomainClient,
  SqliteStep,
  SatOwnerSupplierSettingsV1,
  SatSupplierConfigV1,
} from "@keymaster/contracts";
import {
  assertSupplierId,
  normalizeSupplierConfig,
} from "../satValidation.js";
import {
  isBuiltInDefaultSupplierConfig,
  isDefaultSatSupplierId,
} from "../defaults.js";
import type { SatSubscriptionStateSnapshot } from "../satState.js";

const MAX_SETTING_BYTES = 32 * 1024;

interface SatConfiguration {
  /** 只包含用户新增 Supplier，不包含编译内置的 bsv8。 */
  suppliers?: SatSupplierConfigV1[];
  /** 只在用户选择新增 Supplier 作为默认出口时保存。 */
  defaultPublishSupplierId?: string | null;
  /** 只保存新增 Supplier 的接收入口。 */
  receiveSupplierIds?: string[];
}

interface ParsedSatSubscriptionSetting {
  suppliers: SatSupplierConfigV1[];
  defaultPublishSupplierId: string | null;
  receiveSupplierIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const expected = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) throw new Error(`${field} contains unknown field: ${key}`);
  }
}

function isReservedDefaultSupplier(config: SatSupplierConfigV1): boolean {
  return isBuiltInDefaultSupplierConfig(config);
}

function assertCustomSupplier(config: SatSupplierConfigV1, field: string): void {
  if (isReservedDefaultSupplier(config)) throw new Error(`${field} must not override the built-in default supplier`);
}

function parseSupplier(value: unknown, field: string): SatSupplierConfigV1 {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  assertExactKeys(value, ["supplierId", "name", "supplierPublicKeyHex", "multiaddrs", "enabled"], field);
  const normalized = normalizeSupplierConfig({
    supplierId: value.supplierId as string,
    name: value.name as string,
    supplierPublicKeyHex: value.supplierPublicKeyHex as string,
    multiaddrs: value.multiaddrs as string[],
    enabled: value.enabled as boolean,
  });
  assertCustomSupplier(normalized, field);
  return normalized;
}

function parseConfiguration(parsed: unknown): ParsedSatSubscriptionSetting {
  if (!isRecord(parsed)) throw new Error("sat configuration root must be an object");
  assertExactKeys(parsed, ["suppliers", "defaultPublishSupplierId", "receiveSupplierIds"], "sat configuration");
  const suppliers = parsed.suppliers === undefined
    ? []
    : Array.isArray(parsed.suppliers)
      ? parsed.suppliers.map((item, index) => parseSupplier(item, `sat configuration.suppliers[${index}]`))
      : (() => { throw new Error("sat configuration.suppliers must be an array"); })();
  if (suppliers.length > 64) throw new Error("sat configuration.suppliers exceeds 64 entries");
  const supplierIds = new Set<string>();
  for (const supplier of suppliers) {
    if (supplierIds.has(supplier.supplierId)) throw new Error("sat configuration.suppliers contains duplicate supplierId");
    supplierIds.add(supplier.supplierId);
  }

  const defaultPublishSupplierId = parsed.defaultPublishSupplierId === undefined || parsed.defaultPublishSupplierId === null
    ? null
    : (() => {
      assertSupplierId(parsed.defaultPublishSupplierId);
      if (!supplierIds.has(parsed.defaultPublishSupplierId)) throw new Error("sat configuration.defaultPublishSupplierId is not configured");
      const supplier = suppliers.find((item) => item.supplierId === parsed.defaultPublishSupplierId);
      if (!supplier?.enabled) throw new Error("sat configuration.defaultPublishSupplierId must reference an enabled supplier");
      return parsed.defaultPublishSupplierId;
    })();

  const receiveSupplierIds = parsed.receiveSupplierIds === undefined
    ? []
    : Array.isArray(parsed.receiveSupplierIds)
      ? parsed.receiveSupplierIds.map((supplierId, index) => {
        assertSupplierId(supplierId);
        if (!supplierIds.has(supplierId)) throw new Error(`sat configuration.receiveSupplierIds[${index}] is not configured`);
        const supplier = suppliers.find((item) => item.supplierId === supplierId);
        if (!supplier?.enabled) throw new Error(`sat configuration.receiveSupplierIds[${index}] must reference an enabled supplier`);
        return supplierId;
      })
      : (() => { throw new Error("sat configuration.receiveSupplierIds must be an array"); })();
  if (receiveSupplierIds.length > 64) throw new Error("sat configuration.receiveSupplierIds exceeds 64 entries");
  if (new Set(receiveSupplierIds).size !== receiveSupplierIds.length) throw new Error("sat configuration.receiveSupplierIds contains duplicates");

  return { suppliers, defaultPublishSupplierId, receiveSupplierIds };
}

function emptySnapshot(ownerPublicKeyHex: string): SatSubscriptionStateSnapshot {
  return {
    ownerPublicKeyHex,
    supplierGeneration: 1,
    suppliers: [],
    ownerSettings: null,
    subscriptions: [],
    channelDedup: [],
  };
}

function cloneSupplier(config: SatSupplierConfigV1): SatSupplierConfigV1 {
  // Persist declared settings only, never runtime metadata carried alongside them.
  return { supplierId: config.supplierId, name: config.name, supplierPublicKeyHex: config.supplierPublicKeyHex, multiaddrs: [...config.multiaddrs], enabled: config.enabled };
}

function settingFromSnapshot(
  snapshot: SatSubscriptionStateSnapshot,
  ownerPublicKeyHex: string,
): SatConfiguration {
  if (snapshot.ownerPublicKeyHex !== ownerPublicKeyHex) throw new Error("SatSubscription owner mismatch on save");
  const suppliers = snapshot.suppliers.filter((supplier) => !isDefaultSatSupplierId(supplier.supplierId));
  const normalizedSuppliers = suppliers.map((supplier, index) => {
    const normalized = cloneSupplier(supplier);
    assertCustomSupplier(normalized, `snapshot.suppliers[${index}]`);
    return normalized;
  });
  const supplierIds = new Set(normalizedSuppliers.map((supplier) => supplier.supplierId));
  if (supplierIds.size !== normalizedSuppliers.length) throw new Error("snapshot suppliers contain duplicate supplierId");

  const settings = snapshot.ownerSettings;
  if (settings && settings.ownerPublicKeyHex !== ownerPublicKeyHex) throw new Error("SatSubscription owner settings mismatch on save");
  const normalizedSettings: SatOwnerSupplierSettingsV1 | null = settings;
  if (settings && new Set(settings.receiveSupplierIds).size !== settings.receiveSupplierIds.length) throw new Error("receive supplier selection contains duplicates");
  const defaultPublishSupplierId = normalizedSettings?.defaultPublishSupplierId ?? null;
  const customDefault = defaultPublishSupplierId !== null && isDefaultSatSupplierId(defaultPublishSupplierId) ? null : defaultPublishSupplierId;
  if (customDefault !== null) {
    if (!supplierIds.has(customDefault)) throw new Error("default publish supplier is not configured");
    if (!normalizedSuppliers.find((supplier) => supplier.supplierId === customDefault)?.enabled) {
      throw new Error("default publish supplier must be enabled");
    }
  }
  const receiveSupplierIds = [...new Set(
    (normalizedSettings?.receiveSupplierIds ?? []).filter((supplierId) => !isDefaultSatSupplierId(supplierId)),
  )];
  for (const supplierId of receiveSupplierIds) {
    if (!supplierIds.has(supplierId)) throw new Error("receive supplier is not configured");
    if (!normalizedSuppliers.find((supplier) => supplier.supplierId === supplierId)?.enabled) {
      throw new Error("receive supplier must be enabled");
    }
  }
  return {
    ...(normalizedSuppliers.length === 0 ? {} : { suppliers: normalizedSuppliers }),
    ...(customDefault === null ? {} : { defaultPublishSupplierId: customDefault }),
    ...(receiveSupplierIds.length === 0 ? {} : { receiveSupplierIds }),
  };
}

function serializeSetting(value: SatConfiguration): string {
  const serialized = JSON.stringify(value);
  if (new TextEncoder().encode(serialized).byteLength > MAX_SETTING_BYTES) throw new Error("Sat configuration exceeds 32 KiB");
  return serialized;
}

export function createSatSubscriptionRepository(client: SqliteDomainClient, ownerPublicKeyHex: string, network: BsvNetwork) {
  return new SatSubscriptionRepository(client, ownerPublicKeyHex, network);
}

const DOMAIN = "sat-subscription";

interface SupplierRow {
  supplierId: string;
  ord: number;
  name: string;
  supplierPublicKeyHex: string;
  enabled: boolean;
  multiaddrs: string[];
}

interface CurrentState {
  suppliers: SupplierRow[];
  receive: Array<{ supplierId: string; ord: number }>;
  defaultPublishSupplierId: string | null;
}

export class SatSubscriptionRepository {
  private lastSerializedSetting: string | null = null;
  constructor(private readonly client: SqliteDomainClient, readonly ownerPublicKeyHex: string, private readonly network: BsvNetwork) {}

  private async readCurrent(): Promise<CurrentState> {
    const [suppliersResult, addrsResult, receiveResult, selectionResult] = await this.client.transact(DOMAIN, [
      { statementId: "sat.readSuppliers", params: [this.network, this.network] },
      { statementId: "sat.readAddrs", params: [this.network, this.network] },
      { statementId: "sat.readReceive", params: [this.network, this.network] },
      { statementId: "sat.readSelection", params: [this.network, this.network] },
    ]);
    const addrsBySupplier = new Map<string, string[]>();
    for (const row of addrsResult?.rows ?? []) {
      const supplierId = String(row.supplier_id);
      const list = addrsBySupplier.get(supplierId) ?? [];
      list.push(String(row.multiaddr));
      addrsBySupplier.set(supplierId, list);
    }
    const suppliers: SupplierRow[] = (suppliersResult?.rows ?? []).map((row) => {
      const supplierId = String(row.supplier_id);
      return {
        supplierId,
        ord: Number(row.ord),
        name: String(row.name),
        supplierPublicKeyHex: String(row.supplier_public_key_hex),
        enabled: Number(row.enabled) !== 0,
        multiaddrs: addrsBySupplier.get(supplierId) ?? [],
      };
    });
    const receive = (receiveResult?.rows ?? []).map((row) => ({
      supplierId: String(row.supplier_id),
      ord: Number(row.ord),
    }));
    const rawDefault = selectionResult?.rows[0]?.default_publish_supplier_id;
    return {
      suppliers,
      receive,
      defaultPublishSupplierId: rawDefault === null || rawDefault === undefined ? null : String(rawDefault),
    };
  }

  private async readConfiguration(): Promise<SatConfiguration> {
    const current = await this.readCurrent();
    const suppliers = current.suppliers.map(({ ord: _ord, multiaddrs, ...config }) => ({
      ...config,
      multiaddrs: [...multiaddrs],
    }));
    const receiveSupplierIds = current.receive.map((row) => row.supplierId);
    return {
      ...(suppliers.length === 0 ? {} : { suppliers }),
      ...(current.defaultPublishSupplierId ? { defaultPublishSupplierId: current.defaultPublishSupplierId } : {}),
      ...(receiveSupplierIds.length === 0 ? {} : { receiveSupplierIds }),
    };
  }

  async load(): Promise<SatSubscriptionStateSnapshot> {
    const setting = parseConfiguration(await this.readConfiguration());
    const hasExplicitSelection = setting.defaultPublishSupplierId !== null || setting.receiveSupplierIds.length > 0;
    const snapshot = {
      ...emptySnapshot(this.ownerPublicKeyHex),
      suppliers: setting.suppliers.map(cloneSupplier),
      ownerSettings: setting.suppliers.length > 0 || hasExplicitSelection
        ? {
          ownerPublicKeyHex: this.ownerPublicKeyHex,
          defaultPublishSupplierId: setting.defaultPublishSupplierId,
          receiveSupplierIds: [...setting.receiveSupplierIds],
        }
        : null,
    };
    this.lastSerializedSetting = serializeSetting(settingFromSnapshot(snapshot, this.ownerPublicKeyHex));
    return snapshot;
  }

  async save(snapshot: SatSubscriptionStateSnapshot): Promise<void> {
    const setting = settingFromSnapshot(snapshot, this.ownerPublicKeyHex);
    const serialized = serializeSetting(setting);
    if (this.lastSerializedSetting === serialized) return;
    const desiredSuppliers = (setting.suppliers ?? []).map((config, ord) => ({ ...cloneSupplier(config), ord }));
    const desiredReceive = (setting.receiveSupplierIds ?? []).map((supplierId, ord) => ({ supplierId, ord }));
    const desiredDefault = setting.defaultPublishSupplierId ?? null;
    const current = await this.readCurrent();
    const steps: SqliteStep[] = [];
    const currentById = new Map(current.suppliers.map((row) => [row.supplierId, row] as const));
    const desiredById = new Map(desiredSuppliers.map((row) => [row.supplierId, row] as const));

    // 1) 供应商行：新增或字段/顺序变化才写；2) 地址明细按供应商整组差分；
    // 3) 删除供应商（地址/接收入口随 FK 级联，默认发布引用 SET NULL）；
    // 4) 接收入口差分；5) 默认发布引用。显式步骤与 FK 级联结果一致、可审计。
    for (const desired of desiredSuppliers) {
      const existing = currentById.get(desired.supplierId);
      if (!existing
        || existing.ord !== desired.ord
        || existing.name !== desired.name
        || existing.supplierPublicKeyHex !== desired.supplierPublicKeyHex
        || existing.enabled !== desired.enabled) {
        steps.push({
          statementId: "sat.upsertSupplier",
          params: [this.network, desired.supplierId, desired.ord, desired.name, desired.supplierPublicKeyHex, desired.enabled ? 1 : 0],
        });
      }
      const existingAddrs = existing?.multiaddrs ?? [];
      if (JSON.stringify(existingAddrs) !== JSON.stringify(desired.multiaddrs)) {
        if (existing) steps.push({ statementId: "sat.deleteAddrs", params: [this.network, desired.supplierId] });
        desired.multiaddrs.forEach((multiaddr, ord) => {
          steps.push({ statementId: "sat.upsertAddr", params: [this.network, desired.supplierId, ord, multiaddr] });
        });
      }
    }
    for (const row of current.suppliers) {
      if (!desiredById.has(row.supplierId)) {
        steps.push({ statementId: "sat.deleteSupplier", params: [this.network, row.supplierId] });
      }
    }
    const desiredReceiveById = new Map(desiredReceive.map((row) => [row.supplierId, row] as const));
    const currentReceiveById = new Map(current.receive.map((row) => [row.supplierId, row] as const));
    for (const row of current.receive) {
      if (!desiredReceiveById.has(row.supplierId)) {
        steps.push({ statementId: "sat.deleteReceive", params: [this.network, row.supplierId] });
      }
    }
    for (const desired of desiredReceive) {
      const existing = currentReceiveById.get(desired.supplierId);
      if (!existing || existing.ord !== desired.ord) {
        steps.push({ statementId: "sat.upsertReceive", params: [this.network, desired.supplierId, desired.ord] });
      }
    }
    if (current.defaultPublishSupplierId !== desiredDefault) {
      steps.push({ statementId: "sat.upsertSelection", params: [this.network, desiredDefault] });
    }
    if (steps.length > 0) await this.client.transact(DOMAIN, steps);
    this.lastSerializedSetting = serialized;
  }

  close(): void {}
}

export function emptySatSubscriptionSnapshot(ownerPublicKeyHex: string): SatSubscriptionStateSnapshot {
  return emptySnapshot(ownerPublicKeyHex);
}
