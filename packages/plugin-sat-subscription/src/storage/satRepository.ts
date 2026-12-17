// Sat 配置只包含用户供应商和选择，存于本插件数据库（细则 §三 sat 行）。
// 远端观察及运行状态不落库。内置缺省供应商不复制，只在内存注入。
import type {
  PluginDatabaseConnection,
  SatOwnerSupplierSettingsV1,
  SatSupplierConfigV1,
} from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import { SAT_RECEIVE_STORE, SAT_SELECTION_KEY, SAT_SELECTION_STORE, SAT_SUPPLIERS_STORE } from "../database.js";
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

interface SupplierRow extends SatSupplierConfigV1 {
  ord: number;
}

interface ReceiveRow {
  supplierId: string;
  ord: number;
}

interface SelectionRow {
  key: string;
  defaultPublishSupplierId: string | null;
}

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

export function createSatSubscriptionRepository(database: PluginDatabaseConnection, ownerPublicKeyHex: string) {
  return new SatSubscriptionRepository(database, ownerPublicKeyHex);
}

export class SatSubscriptionRepository {
  private lastSerializedSetting: string | null = null;
  constructor(private readonly database: PluginDatabaseConnection, readonly ownerPublicKeyHex: string) {}

  private async readConfiguration(): Promise<SatConfiguration> {
    return this.database.run([SAT_SUPPLIERS_STORE, SAT_RECEIVE_STORE, SAT_SELECTION_STORE], "readonly", async (tx) => {
      const [supplierRows, receiveRows, selection] = await Promise.all([
        idbRequest(tx.objectStore(SAT_SUPPLIERS_STORE).getAll() as IDBRequest<SupplierRow[]>),
        idbRequest(tx.objectStore(SAT_RECEIVE_STORE).getAll() as IDBRequest<ReceiveRow[]>),
        idbRequest(tx.objectStore(SAT_SELECTION_STORE).get(SAT_SELECTION_KEY) as IDBRequest<SelectionRow | undefined>),
      ]);
      const suppliers = [...supplierRows]
        .sort((a, b) => a.ord - b.ord)
        .map(({ ord: _ord, ...config }) => config);
      const receiveSupplierIds = [...receiveRows].sort((a, b) => a.ord - b.ord).map((row) => row.supplierId);
      return {
        ...(suppliers.length === 0 ? {} : { suppliers }),
        ...(selection?.defaultPublishSupplierId ? { defaultPublishSupplierId: selection.defaultPublishSupplierId } : {}),
        ...(receiveSupplierIds.length === 0 ? {} : { receiveSupplierIds }),
      };
    });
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
    // 删除供应商与引用修正同事务完成（细则 §三 sat 行）。
    await this.database.run([SAT_SUPPLIERS_STORE, SAT_RECEIVE_STORE, SAT_SELECTION_STORE], "readwrite", async (tx) => {
      const suppliersStore = tx.objectStore(SAT_SUPPLIERS_STORE);
      const receiveStore = tx.objectStore(SAT_RECEIVE_STORE);
      const selectionStore = tx.objectStore(SAT_SELECTION_STORE);
      const [currentSuppliers, currentReceive, currentSelection] = await Promise.all([
        idbRequest(suppliersStore.getAll() as IDBRequest<SupplierRow[]>),
        idbRequest(receiveStore.getAll() as IDBRequest<ReceiveRow[]>),
        idbRequest(selectionStore.get(SAT_SELECTION_KEY) as IDBRequest<SelectionRow | undefined>),
      ]);
      const desiredById = new Map(desiredSuppliers.map((row) => [row.supplierId, row] as const));
      for (const row of currentSuppliers) {
        const desired = desiredById.get(row.supplierId);
        if (!desired) suppliersStore.delete(row.supplierId);
        else if (JSON.stringify(row) !== JSON.stringify(desired)) suppliersStore.put(desired);
      }
      for (const row of desiredSuppliers) {
        if (!currentSuppliers.some((current) => current.supplierId === row.supplierId)) suppliersStore.put(row);
      }
      const desiredReceiveById = new Map(desiredReceive.map((row) => [row.supplierId, row] as const));
      for (const row of currentReceive) {
        const desired = desiredReceiveById.get(row.supplierId);
        if (!desired) receiveStore.delete(row.supplierId);
        else if (row.ord !== desired.ord) receiveStore.put(desired);
      }
      for (const row of desiredReceive) {
        if (!currentReceive.some((current) => current.supplierId === row.supplierId)) receiveStore.put(row);
      }
      if ((currentSelection?.defaultPublishSupplierId ?? null) !== desiredDefault) {
        selectionStore.put({ key: SAT_SELECTION_KEY, defaultPublishSupplierId: desiredDefault });
      }
    });
    this.lastSerializedSetting = serialized;
  }

  close(): void {}
}

export function emptySatSubscriptionSnapshot(ownerPublicKeyHex: string): SatSubscriptionStateSnapshot {
  return emptySnapshot(ownerPublicKeyHex);
}
