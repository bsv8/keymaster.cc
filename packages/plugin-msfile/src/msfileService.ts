// packages/plugin-msfile/src/msfileService.ts
// 受信任 `msfile.service` 实现（施工单 KMMF-005 / KMMF-006）。
//
// 边界：
//   - trusted stat/readSeed/readBlock 只使用全局额度；全局额度由 Coordinator
//     的有界公平队列执行，服务本身不把设置解释为金额预算；
//     不进入确认流程；
//   - connect gateway 按 (owner, origin) 解析 override ?? global；
//   - 一次 Connect 调用最多进入一次确认；重新发送仍超额返回稳定错误；
//   - "仅本次"不落库；"始终"只更新对应 Seed/Block 字段。

import type {
  MsFileApprovalDecision,
  MsFileAppAuthorizationView,
  MsFilePendingApprovalView,
  MsFileAppIdentityKey,
  MsFileAppPriceOverrideUpdate,
  MsFileConnectAppContext,
  MsFileContentKind,
  MsFileBitfsBuyerSettings,
  MsFileGlobalPriceSettings,
  MsFileReadConcurrencySettings,
  MsFilePendingApproval,
  MsFileReadBlockInput,
  MsFileReadResult,
  MsFileReadSeedInput,
  MsFileSellerSettings,
  MsFileServiceStatus,
  MsFileSettingsSnapshot,
  MsFileStatInput,
  MsFileStatResult,
  MsFileSupplierConfig,
  MsFileSupplierProbeResult,
} from "@keymaster/contracts";
import {
  MSFILE_LOCAL_SOURCE_ID,
  MSFILE_MAX_BLOCK_BYTES,
  MSFILE_MAX_SEED_BYTES,
  canonicalOrigin,
  isValidMsFileHashHex,
  isValidMsFileSourceId,
  isValidMsFileSupplierPublicKeyHex,
  msFileBitfsBuyerSettingsDefault,
  msFileDefaultSellerSettings,
  msFileReadConcurrencyDefaults,
  msFileRemoteSourceId,
  msFileSatoshiAmountToBigInt,
  msFileAppPolicyKeyString,
  normalizeMsFileReadConcurrencySettings,
  normalizeMsFileSellerSettings,
  normalizeMsFileBitfsBuyerSettings,
  type BsvNetwork,
  type MsFileService,
  type SettingsKey,
  type SettingsService,
  type SettingsValueMap,
} from "@keymaster/contracts";
import type { MsFileLocalContentSource } from "./bitfs/localContentSource.js";
import { sanitizeAppOverride, type MsFileRepository } from "./storage/msfileRepository.js";
import { MsFileServiceError, msfileErrorMessage } from "./msfileErrors.js";
import { validateBlockContent, validateSeedContent } from "./contentValidation.js";
import { toArrayBuffer } from "./sha256.js";
import { createUnavailableMsFileTransport, type MsFileTransport } from "./msfileTransport.js";
import {
  MSFILE_BUILTIN_SUPPLIERS,
  isBuiltinMsFileSupplier,
  mergeBuiltinMsFileSuppliers,
} from "./builtinSuppliers.js";

import { withRequiredArbitrators } from "./builtinArbitration.js";

/** Settings 订阅的 Key：与 Settings 插件的逻辑 Key 保持一致。 */
const PRICE_SETTING_KEYS = [
  "msfile.priceLimits.seedMaxPriceSatoshis",
  "msfile.priceLimits.blockMaxPriceSatoshis",
  "msfile.buyer.maxFullBlockPriceSatoshis",
] as const satisfies readonly SettingsKey[];

export interface MsFileServiceImplDeps {
  /** 产品由装配入口提供；未注入时没有任何默认仲裁服务。 */
  arbitrationServices?: readonly import("@keymaster/contracts").MsFileArbitrationService[];
  /** 当前钱包网络；所有缺省值查询以此显式网络为准，禁止默认。 */
  network: BsvNetwork;
  repository: MsFileRepository | Promise<MsFileRepository>;
  transport?: MsFileTransport;
  now?(): number;
  randomId?(): string;
  notifyStateChange?(state: MsFileServiceEventState): void;
  /** 测试接缝：替换 supplierConfig 动态导入，用于挂起地址校验构造异步窗口。 */
  validatorLoader?: () => Promise<Pick<typeof import("./supplierConfig.js"), "validatePersistedSupplier">>;
  /** 测试接缝：覆盖平台内置供应商；缺省使用 MSFILE_BUILTIN_SUPPLIERS。 */
  builtinSuppliers?: readonly MsFileSupplierConfig[];
  /** 当前 Owner 的 local 内容来源；缺失时只保留 remote proxy 行为。 */
  localSource?: MsFileLocalContentSource;
  appSource?: (key: string) => MsFileLocalContentSource;
  /** Coordinator 在设置提交后重新装配唯一卖方运行单元。 */
  onSellerSettingsChanged?(settings: MsFileSellerSettings): Promise<import("@keymaster/contracts").MsFileSellerRuntimeStatus>;
  /**
   * Settings 统一订阅：priceLimits 与买方调度价格的唯一写入口在 Settings 插件，
   * 本服务订阅其变化并刷新内存快照（买方价格按需读取，此处仅触发广播）；
   * 新建/等待任务下次价格决策使用新值，已单独指定价格的任务与已达成交易不受影响，
   * 已开始购买任务不改变。
   */
  settingsService?: () => SettingsService;
}

export interface MsFileServiceEventState {
  status: MsFileServiceStatus;
  supplierGeneration: number;
  globalSettings: MsFileGlobalPriceSettings | null;
  /** 单个媒体 Session 的 Block 读取并发数。 */
  mediaBlockReadConcurrency: number;
  /** 整个 Keymaster 的 Seed 读取并发数。 */
  globalSeedReadConcurrency: number;
  /** 整个 Keymaster 的 Block 读取并发数。 */
  globalBlockReadConcurrency: number;
  /** 整个 Keymaster 的 Stat 并发数。 */
  globalStatConcurrency: number;
  /** 当前 Key 的卖方设置。 */
  sellerSettings: MsFileSellerSettings;
  /** 当前卖方运行状态。 */
  sellerRuntimeStatus: import("@keymaster/contracts").MsFileSellerRuntimeStatus;
  /**
   * BitFS 买方调度价格（Settings 统一管理的唯一可调价）。
   * 纳入快照比较：单独调价也必须推送下游；去重机制保留。
   */
  buyerMaxFullBlockPriceSatoshis: string;
  pendingApprovals: MsFilePendingApprovalView[];
}

/** 快照等价比较（含审批列表内容）；只用于决定是否广播/通知。 */
export function isSameMsFileServiceEventState(a: MsFileServiceEventState, b: MsFileServiceEventState): boolean {
  return a.status === b.status
    && a.supplierGeneration === b.supplierGeneration
    && a.mediaBlockReadConcurrency === b.mediaBlockReadConcurrency
    && a.globalSeedReadConcurrency === b.globalSeedReadConcurrency
    && a.globalBlockReadConcurrency === b.globalBlockReadConcurrency
    && a.globalStatConcurrency === b.globalStatConcurrency
    && JSON.stringify(a.globalSettings) === JSON.stringify(b.globalSettings)
    && a.buyerMaxFullBlockPriceSatoshis === b.buyerMaxFullBlockPriceSatoshis
    && JSON.stringify(a.sellerSettings) === JSON.stringify(b.sellerSettings)
    && a.sellerRuntimeStatus === b.sellerRuntimeStatus
    && JSON.stringify(a.pendingApprovals) === JSON.stringify(b.pendingApprovals);
}

interface PendingApprovalEntry {
  record: MsFilePendingApproval;
  resolve(decision: MsFileApprovalDecision): void;
  reject(error: Error): void;
}

const DEFAULT_NOW = () => Date.now();
const DEFAULT_RANDOM_ID = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`;

/**
 * Stat 是供应商元数据查询，不是内容读取。短暂缓存只用于合并首页/媒体
 * 反复查询同一 Seed 的压力；供应商世代或 barrier 变化会立即使其失效，
 * 正常情况下最多保留 5 秒，避免把动态可用性变成长期事实。
 */
const MSFILE_STAT_CACHE_TTL_MS = 5_000;
const MSFILE_STAT_CACHE_MAX_ENTRIES = 256;

interface CachedStatResult {
  value: MsFileStatResult;
  expiresAt: number;
  supplierGeneration: number;
  supplierFence: number;
}

function cloneStatResult(value: MsFileStatResult): MsFileStatResult {
  return {
    seedHashHex: value.seedHashHex,
    sources: value.sources.map((entry) => ({ ...entry })),
  };
}

export class MsFileServiceImpl implements MsFileService {  private readonly repository: Promise<MsFileRepository>;
  /** 当前钱包网络；所有缺省值查询以此显式网络为准。 */
  private readonly network: BsvNetwork;
  private readonly transport: MsFileTransport;
  private readonly appSource: MsFileServiceImplDeps["appSource"];
  private readonly localSource: MsFileLocalContentSource | undefined;
  private readonly onSellerSettingsChanged: MsFileServiceImplDeps["onSellerSettingsChanged"];
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly notifyStateChange: ((state: MsFileServiceEventState) => void) | undefined;

  private readonly listeners = new Set<() => void>();
  private readonly approvals = new Map<string, PendingApprovalEntry>();
  /**
   * supplier 数据面栅栏版本号（审查修复）：任何 barrier 转变（set/clear/
   * failed）都递增。数据请求在入口捕获，在每次 await 之后、调用 transport
   * 之前、transport 返回与内容校验之后复核——异步校验期间发生的 mutation
   * 一律使该请求作废。
   */
  private supplierFence = 0;
  /** 初始化失败信息；status() 据此报告 unavailable（而非 unconfigured）。 */
  private initializationError: unknown;
  /** 最近 Stat 元数据的短 TTL 缓存；不缓存 network-error。 */
  private readonly statCache = new Map<string, CachedStatResult>();
  /** 同一 Worker owner-session 内的 local 读取合并表。 */
  private readonly localReadFlights = new Map<string, Promise<MsFileReadResult>>();
  private supplierGeneration = 0;
  /**
   * 原子供应商快照（审查修复）：{ generation, suppliers } 整体替换，
   * 数据面只消费同一快照，杜绝“K-V 读旧列表 + 标新 generation”的窗口。
   */
  private supplierSnapshot: { generation: number; suppliers: MsFileSupplierConfig[] } = { generation: 0, suppliers: [] };
  /**
   * 供应商 mutation barrier（审查修复）：mutation 开始时立即标记，
   * 数据面（stat/read）对被标记供应商拒绝；invalidation 失败后保持
   * failed 标记，该供应商数据面持续禁用直到重新保存成功。
   */
  private readonly supplierBarriers = new Map<string, { failed: boolean }>();
  private cachedSettings: MsFileGlobalSettingsSnapshotLike;
  private cachedSuppliers: MsFileSupplierConfig[] = [];
  private cachedSellerSettings: MsFileSellerSettings;
  private sellerStatus: import("@keymaster/contracts").MsFileSellerRuntimeStatus = "waiting-dependency";
  /**
   * 最近一次广播的快照（审查修复）：emit() 只有内容真的变化才广播。
   * 读取路径（getSettingsSnapshot）也会调用 emit 做“读时发现变化才同步”，
   * 若无条件广播，会与页面资源订阅形成读→广播→失效→再读的死循环。
   */
  private lastEmittedState: MsFileServiceEventState | undefined;
  private disposed = false;
  private priceUnsubscribe: (() => void) | undefined;
  /** BitFS 买方调度价格内存值；唯一真值在 Settings，刷新与推送时同步。 */
  private cachedBuyerMaxPrice: string;

  constructor(deps: MsFileServiceImplDeps) {
    if (deps.network !== "main" && deps.network !== "test") {
      throw new Error("MSFile service requires an explicit wallet network");
    }
    this.network = deps.network;
    // 初始快照占位：refreshCaches 会在构造后立即用仓库生效值覆盖；
    // 缺省按显式网络查询，不猜测 main。
    this.cachedSettings = {
      settings: null,
      ...msFileReadConcurrencyDefaults(deps.network),
    };
    this.cachedSellerSettings = cloneSellerSettings(msFileDefaultSellerSettings(deps.network));
    this.cachedBuyerMaxPrice = msFileBitfsBuyerSettingsDefault(deps.network).maxFullBlockPriceSatoshis;
    this.arbitrationServices = (deps.arbitrationServices ?? []).map(service => Object.freeze({ ...service }));
    this.repository = Promise.resolve(deps.repository);
    this.transport = deps.transport ?? createUnavailableMsFileTransport();
    this.localSource = deps.localSource;
    this.appSource = deps.appSource;
    this.onSellerSettingsChanged = deps.onSellerSettingsChanged;
    this.now = deps.now ?? DEFAULT_NOW;
    this.randomId = deps.randomId ?? DEFAULT_RANDOM_ID;
    this.notifyStateChange = deps.notifyStateChange;
    this.validatorLoader = deps.validatorLoader ?? (() => import("./supplierConfig.js"));
    this.builtinSuppliers = deps.builtinSuppliers ?? MSFILE_BUILTIN_SUPPLIERS;
    // 订阅 Settings 价格推送：保存成功后刷新内存快照并广播，订阅处理失败由
    // Settings 侧隔离记录，不回滚已保存设置；释放时自动解除，随实例 Scope 结束。
    const resolveSettings = deps.settingsService;
    if (resolveSettings) {
      this.priceUnsubscribe = resolveSettings().subscribe(PRICE_SETTING_KEYS, (event) => {
        if (this.disposed) return;
        const buyerPrice = event.values["msfile.buyer.maxFullBlockPriceSatoshis"];
        const buyerChanged = (event.changedKeys as readonly string[]).includes("msfile.buyer.maxFullBlockPriceSatoshis");
        if (event.source === "init") {
          // BitFS 存储要等 MSFile 就绪后才绑定，初值只取 Settings 订阅快照。
          this.cachedBuyerMaxPrice = buyerPrice;
          if (this.lastEmittedState) this.emit();
          return;
        }
        // 全局价格更新内存快照；买方调度价格同步内存后由快照去重决定是否广播。
        if (buyerChanged) {
          this.cachedBuyerMaxPrice = buyerPrice;
        }
        const next: MsFileGlobalPriceSettings = {
          seedMaxPriceSatoshis: event.values["msfile.priceLimits.seedMaxPriceSatoshis"],
          blockMaxPriceSatoshis: event.values["msfile.priceLimits.blockMaxPriceSatoshis"],
        };
        const current = this.cachedSettings.settings;
        const globalChanged = !current || current.seedMaxPriceSatoshis !== next.seedMaxPriceSatoshis || current.blockMaxPriceSatoshis !== next.blockMaxPriceSatoshis;
        if (globalChanged) {
          this.cachedSettings = { ...this.cachedSettings, settings: next };
        }
        if (globalChanged || buyerChanged) {
          this.emit();
        }
      });
    }
    // 审查修复（P1）：所有公开方法先等待初始化完成，杜绝“重启后立即 stat
    // 误报无供应商”与“迟到 refresh 覆盖 mutation 已发布快照”。
    this.ready = this.refreshCaches();
  }

  private readonly validatorLoader: () => Promise<Pick<typeof import("./supplierConfig.js"), "validatePersistedSupplier">>;

  private readonly builtinSuppliers: readonly MsFileSupplierConfig[];

  private readonly arbitrationServices: readonly import("@keymaster/contracts").MsFileArbitrationService[];

  private readonly ready: Promise<void>;

  /**
   * Coordinator 装配 MSFile 时使用的初始化门禁。
   *
   * `createMsFileService()` 会立即启动缓存读取；如果 owner K-V 恰好仍在
   * Storage recovery 窗口，不能把一个尚未完成初始化的实例发布成当前
   * runtime。调用方等待本门禁后再决定是发布实例还是释放并重试。
   */
  async waitUntilInitialized(): Promise<void> {
    await this.ready;
    if (this.disposed) throw new MsFileServiceError("msfile_unavailable", "MSFile service was disposed");
    if (this.initializationError) throw this.initializationError;
  }

  /**
   * 公开 control/data 方法的初始化与生命周期栅栏。
   * 初始化失败（K-V 打不开等）永久 fail closed：调用方必须重建服务
   * （Coordinator 在 lock/unlock 周期中天然重建）。
   */
  private async ensureReady(): Promise<void> {
    if (this.disposed) throw new MsFileServiceError("msfile_unavailable", "MSFile service was disposed");
    await this.ready;
    if (this.disposed) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile service was disposed");
    }
    if (this.initializationError) {
      throw new MsFileServiceError("msfile_unavailable", `MSFile failed to initialize its configuration store: ${msfileErrorMessage(this.initializationError, "unknown error")}`);
    }
  }

  /* ============== 状态与订阅 ============== */

  status(): MsFileServiceStatus {
    if (this.disposed || this.initializationError) return "unavailable";
    if (!this.localSource && !this.transport.available) return "unavailable";
    if (!this.localSource && !this.cachedSettings.settings && this.cachedSuppliers.length === 0) return "unconfigured";
    return "ready";
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.priceUnsubscribe?.();
    this.priceUnsubscribe = undefined;
    // 审查修复：同步推进数据面栅栏——悬挂在任意 await 上的 read/stat/probe
    // 恢复后都会因 fence 变化被拒，不再触碰已释放的 transport。
    this.supplierFence += 1;
    this.disposed = true;
    this.statCache.clear();
    this.localReadFlights.clear();
    this.supplierBarriers.clear();
    for (const [, entry] of [...this.approvals]) {
      entry.reject(new MsFileServiceError("user_rejected", "MSFile service was disposed"));
    }
    this.approvals.clear();
    this.transport.dispose();
    void this.repository.then((repository) => repository.close()).catch(() => undefined);
    this.listeners.clear();
  }

  describeState(): MsFileServiceEventState {
    return {
      status: this.status(),
      supplierGeneration: this.supplierGeneration,
      globalSettings: this.cachedSettings.settings,
      mediaBlockReadConcurrency: this.cachedSettings.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: this.cachedSettings.globalSeedReadConcurrency,
      globalBlockReadConcurrency: this.cachedSettings.globalBlockReadConcurrency,
      globalStatConcurrency: this.cachedSettings.globalStatConcurrency,
      buyerMaxFullBlockPriceSatoshis: this.cachedBuyerMaxPrice,
      sellerSettings: cloneSellerSettings(this.cachedSellerSettings),
      sellerRuntimeStatus: this.sellerStatus,
      pendingApprovals: this.pendingApprovalViews(),
    };
  }

  private emit(): void {
    const state = this.describeState();
    // 变更驱动：只有快照真的变化才广播并通知页面。读设置时发现的“没变”
    // 不得产生事件，否则页面资源订阅会立即失效并回读，形成死循环。
    if (this.lastEmittedState !== undefined && isSameMsFileServiceEventState(this.lastEmittedState, state)) return;
    this.lastEmittedState = state;
    this.notifyStateChange?.(state);
    for (const listener of this.listeners) listener();
  }

  private async refreshCaches(): Promise<void> {
    try {
      const generationAtStart = this.supplierGeneration;
      const repository = await this.repository;
      const [settingsRow, persistedSuppliers] = await Promise.all([
        repository.getGlobalSettings(),
        repository.listSuppliers(),
      ]);
      // CAS 提交（审查修复）：等待期间若发生 mutation（世代已推进），
      // 本次迟到 refresh 不得覆盖 mutation 发布的新快照。
      if (this.supplierGeneration !== generationAtStart) return;
      const suppliers = mergeBuiltinMsFileSuppliers(persistedSuppliers, this.builtinSuppliers);
      this.cachedSettings = settingsRow
        ? canonicalSettingsRow(settingsRow, this.network)
        : { settings: null, ...msFileReadConcurrencyDefaults(this.network) };
      this.cachedSellerSettings = withRequiredArbitrators(settingsRow?.sellerSettings ?? msFileDefaultSellerSettings(this.network), this.arbitrationServices);
      this.sellerStatus = sellerRuntimeStatus(this.cachedSellerSettings, Boolean(this.localSource));
      this.supplierSnapshot = { generation: generationAtStart, suppliers };
      this.cachedSuppliers = suppliers;
      this.emit();
    } catch (error) {
      // K-V 打不开时保持 fail closed 快照，并让 status() 明确报告 unavailable。
      this.initializationError = error;
    }
  }

  /* ============== 设置控制面 ============== */

  async getSettingsSnapshot(): Promise<MsFileSettingsSnapshot> {
    await this.ensureReady();
    const repository = await this.repository;
    const row = await repository.getGlobalSettings();
    const persistedSuppliers = await repository.listSuppliers();
    const suppliers = mergeBuiltinMsFileSuppliers(persistedSuppliers, this.builtinSuppliers);
    this.cachedSettings = row
      ? canonicalSettingsRow(row, this.network)
      : { settings: null, ...msFileReadConcurrencyDefaults(this.network) };
    // 配置读取也是状态同步：新建的 Coordinator runtime 可能没有经历
    // 首次 refresh 的 topic 发布，读取到的权威快照必须立即广播给页面
    // 代理，否则页面会长期停留在旧的 unconfigured baseline。
    this.supplierSnapshot = { generation: this.supplierGeneration, suppliers };
    this.cachedSuppliers = suppliers;
    this.emit();
    return {
      ...(repository.defaultPriceSettings ? { defaultPriceSettings: repository.defaultPriceSettings() } : {}),
      arbitrationServices: this.arbitrationServices.map(service => ({ ...service })),
      globalSettings: row?.settings ?? null,
      ...readConcurrencyFromRow(row, this.network),
      suppliers,
      supplierGeneration: this.supplierGeneration,
      sellerSettings: cloneSellerSettings(this.cachedSellerSettings),
      sellerRuntimeStatus: this.sellerStatus,
    };
  }

  async getReadConcurrencySettings(): Promise<MsFileReadConcurrencySettings> {
    await this.ensureReady();
    const row = await (await this.repository).getGlobalSettings();
    const settings = readConcurrencyFromRow(row, this.network);
    this.cachedSettings = {
      ...(row ? canonicalSettingsRow(row, this.network) : this.cachedSettings),
      ...settings,
    };
    return settings;
  }

  async updateReadConcurrencySettings(input: Partial<MsFileReadConcurrencySettings>): Promise<void> {
    await this.ensureReady();
    const current = await this.getReadConcurrencySettings();
    const merged = { ...current, ...input };
    const settings = normalizeMsFileReadConcurrencySettings(merged);
    if (!settings) assertReadConcurrencySettings(input);
    const updatedAt = this.now();
    const patch: Partial<MsFileReadConcurrencySettings> = {};
    for (const key of Object.keys(input) as (keyof MsFileReadConcurrencySettings)[]) (patch as Record<string, unknown>)[key] = (input as Record<string, unknown>)[key];
    await (await this.repository).putReadConcurrencySettings(patch, updatedAt);
    this.cachedSettings = {
      settings: this.cachedSettings.settings,
      ...settings!,
      updatedAt,
    };
    this.emit();
  }

  async resetReadConcurrencySettings(): Promise<void> {
    await this.ensureReady();
    await (await this.repository).resetReadConcurrencySettings();
    const row = await (await this.repository).getGlobalSettings();
    const settings = readConcurrencyFromRow(row, this.network);
    this.cachedSettings = { settings: this.cachedSettings.settings, ...settings, updatedAt: null };
    this.emit();
  }

  async updateGlobalPriceSettings(input: Partial<MsFileGlobalPriceSettings>): Promise<void> {
    await this.ensureReady();
    const current = (await (await this.repository).getGlobalSettings())?.settings ?? {};
    const merged = { ...current, ...input };
    assertAmount((merged as Partial<MsFileGlobalPriceSettings>).seedMaxPriceSatoshis, "seedMaxPriceSatoshis");
    assertAmount((merged as Partial<MsFileGlobalPriceSettings>).blockMaxPriceSatoshis, "blockMaxPriceSatoshis");
    const repository = await this.repository;
    const updatedAt = this.now();
    const patch: Partial<MsFileGlobalPriceSettings> = {};
    for (const key of Object.keys(input) as (keyof MsFileGlobalPriceSettings)[]) (patch as Record<string, unknown>)[key] = (input as Record<string, unknown>)[key];
    await repository.putGlobalSettings(
      patch,
      updatedAt,
    );
    const effective = (await repository.getGlobalSettings())?.settings ?? null;
    this.cachedSettings = {
      settings: effective,
      mediaBlockReadConcurrency: this.cachedSettings.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: this.cachedSettings.globalSeedReadConcurrency,
      globalBlockReadConcurrency: this.cachedSettings.globalBlockReadConcurrency,
      globalStatConcurrency: this.cachedSettings.globalStatConcurrency,
      updatedAt,
    };
    this.emit();
  }

  async resetGlobalPriceSettings(keys?: (keyof MsFileGlobalPriceSettings)[]): Promise<void> {
    await this.ensureReady();
    await (await this.repository).resetGlobalSettings(keys);
    const row = await (await this.repository).getGlobalSettings();
    this.cachedSettings = {
      settings: row?.settings ?? null,
      mediaBlockReadConcurrency: this.cachedSettings.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: this.cachedSettings.globalSeedReadConcurrency,
      globalBlockReadConcurrency: this.cachedSettings.globalBlockReadConcurrency,
      globalStatConcurrency: this.cachedSettings.globalStatConcurrency,
      updatedAt: null,
    };
    this.emit();
  }

  describeBitfsSettings(): import("@keymaster/contracts").BitfsSettingsSnapshot {
    return {
      sellerSettings: cloneSellerSettings(this.cachedSellerSettings),
      sellerRuntimeStatus: this.sellerStatus,
      arbitrationServices: this.arbitrationServices.map(service => ({ ...service })),
    };
  }

  async loadSellerSettings(): Promise<MsFileSellerSettings> {
    const repository = await this.repository;
    const settings = await repository.getSellerSettings();
    this.cachedSellerSettings = withRequiredArbitrators(settings, this.arbitrationServices);
    return cloneSellerSettings(this.cachedSellerSettings);
  }

  async updateSellerSettings(input: Partial<MsFileSellerSettings>): Promise<void> {
    await this.ensureReady();
    const repository = await this.repository;
    const current = await repository.getSellerSettings();
    const merged = { ...current, ...input };
    const normalized = normalizeMsFileSellerSettings(this.network, merged);
    const settings = normalized && normalizeMsFileSellerSettings(this.network, withRequiredArbitrators(normalized, this.arbitrationServices));
    if (!settings) throw new Error("MSFile 卖方设置不合法（包含固定仲裁方的总数也须在限制内）");
    await repository.putSellerSettings(input, this.now());
    await this.applySellerSettings(settings);
  }

  private async applySellerSettings(settings: MsFileSellerSettings): Promise<void> {
    this.cachedSellerSettings = cloneSellerSettings(settings);
    this.sellerStatus = this.onSellerSettingsChanged
      ? await this.onSellerSettingsChanged(cloneSellerSettings(settings))
      : sellerRuntimeStatus(settings, Boolean(this.localSource));
    // 卖方运行态重新装配后清除旧的本地可用性缓存。
    this.statCache.clear();
    this.emit();
  }

  async resetSellerSettings(keys?: (keyof MsFileSellerSettings)[]): Promise<void> {
    await this.ensureReady();
    const repository = await this.repository;
    await repository.resetSellerSettings(keys);
    const settings = withRequiredArbitrators(await repository.getSellerSettings(), this.arbitrationServices);
    await this.applySellerSettings(settings);
  }

  /** 读取当前 Key 的 BitFS 自动购买策略。 */
  async getBitfsBuyerSettings(): Promise<MsFileBitfsBuyerSettings> {
    await this.ensureReady();
    const repository = await this.repository;
    return repository.getBitfsBuyerSettings();
  }

  /** 原子保存 BitFS 自动购买策略；既有购买会话继续使用开池时固定的证据。仅保存明确提交的字段。 */
  async updateBitfsBuyerSettings(input: Partial<MsFileBitfsBuyerSettings>): Promise<void> {
    await this.ensureReady();
    const current = await this.getBitfsBuyerSettings();
    const merged = { ...current, ...input };
    const settings = normalizeMsFileBitfsBuyerSettings(this.network, merged);
    if (!settings) throw new Error("MSFile BitFS 买方设置不合法");
    const repository = await this.repository;
    await repository.putBitfsBuyerSettings(input, this.now());
  }

  async resetBitfsBuyerSettings(keys?: (keyof MsFileBitfsBuyerSettings)[]): Promise<void> {
    await this.ensureReady();
    const repository = await this.repository;
    await repository.resetBitfsBuyerSettings(keys);
  }

  /** Coordinator 索引、transport 或销售会话变化时更新唯一运行状态。 */
  setSellerRuntimeStatus(status: import("@keymaster/contracts").MsFileSellerRuntimeStatus): void {
    this.sellerStatus = status;
    this.emit();
  }

  async upsertSupplier(input: unknown): Promise<void> {
    await this.ensureReady();
    // 惰性加载：multiaddr/libp2p 依赖只被设置页控制面需要，
    // 不进入 Worker 初始模块图（生产 Runtime 就绪前数据面 fail closed）。
    const { normalizeSupplierDraft } = await import("./supplierConfig.js");
    const normalized = normalizeSupplierDraft(input);
    if (!normalized.ok) throw new Error(`invalid supplier config: ${normalized.failure.message}`);
    const key = normalized.config.supplierPublicKeyHex;
    if (isBuiltinMsFileSupplier(key, this.builtinSuppliers)) {
      throw new Error("builtin MSFile supplier cannot be modified");
    }
    // 显式状态机：idle → mutating(pre-commit) → committed-invalidating → ready | failed。
    // 保存 previousBarrier：pre-commit 失败时恢复原状（含既有 failed 隔离）。
    const previousBarrier = this.supplierBarriers.get(key);
    this.setBarrier(key, { failed: false });
    let committed = false;
    try {
      const repository = await this.repository;
      await repository.upsertSupplier(normalized.config);
      // ---- K-V 已提交；以下不得再有任何 await 直到世代/快照推进 ----
      committed = true;
      const nextList = [
        ...this.supplierSnapshot.suppliers.filter((entry) => entry.supplierPublicKeyHex !== key),
        normalized.config
      ];
      this.supplierGeneration += 1;
        this.supplierSnapshot = { generation: this.supplierGeneration, suppliers: nextList };
      this.cachedSuppliers = nextList;
      // ---- fencing 完成；等待旧连接关闭 ----
      let cleanupError: unknown;
      try {
        await this.transport.invalidateSupplier(key, this.supplierGeneration);
      } catch (error) {
        cleanupError = error;
      }
      if (cleanupError) {
        this.setBarrier(key, { failed: true });
        this.emit();
        throw new Error("MSFile supplier configuration was saved, but closing previous connections failed");
      }
      this.setBarrier(key, undefined);
      this.emit();
    } catch (error) {
      if (!committed) {
        // pre-commit 失败：K-V 未变化，恢复原 barrier 状态（可能是 failed 隔离）。
        this.setBarrier(key, previousBarrier ?? undefined);
        this.emit();
      } else if (!(error instanceof Error) || !/closing previous connections failed/.test(error.message)) {
        // committed 后的意外错误：必须保持隔离，不能放行旧连接。
        this.setBarrier(key, { failed: true });
        this.emit();
      }
      throw error;
    }
  }

  async deleteSupplier(supplierPublicKeyHex: string): Promise<void> {
    await this.ensureReady();
    assertSupplierKey(supplierPublicKeyHex);
    const key = supplierPublicKeyHex;
    if (isBuiltinMsFileSupplier(key, this.builtinSuppliers)) {
      throw new Error("builtin MSFile supplier cannot be deleted");
    }
    const previousBarrier = this.supplierBarriers.get(key);
    this.setBarrier(key, { failed: false });
    let committed = false;
    try {
      const repository = await this.repository;
      await repository.deleteSupplier(key);
      // ---- K-V 已提交；同步推进世代与快照（无 await 窗口）----
      committed = true;
      const nextList = this.supplierSnapshot.suppliers.filter((entry) => entry.supplierPublicKeyHex !== key);
      this.supplierGeneration += 1;
        this.supplierSnapshot = { generation: this.supplierGeneration, suppliers: nextList };
      this.cachedSuppliers = nextList;
      let cleanupError: unknown;
      try {
        await this.transport.invalidateSupplier(key, this.supplierGeneration);
      } catch (error) {
        cleanupError = error;
      }
      if (cleanupError) {
        this.setBarrier(key, { failed: true });
        this.emit();
        throw new Error("MSFile supplier configuration was saved, but closing previous connections failed");
      }
      this.setBarrier(key, undefined);
      this.emit();
    } catch (error) {
      if (!committed) {
        this.setBarrier(key, previousBarrier ?? undefined);
        this.emit();
      } else if (!(error instanceof Error) || !/closing previous connections failed/.test(error.message)) {
        this.setBarrier(key, { failed: true });
        this.emit();
      }
      throw error;
    }
  }

  async probeSupplier(supplierPublicKeyHex: string, signal?: AbortSignal): Promise<MsFileSupplierProbeResult> {
    await this.ensureReady();
    assertSupplierKey(supplierPublicKeyHex);
    // 与 stat/read 同源：只消费原子供应商快照，内置供应商也必须可探测。
    const snapshot = this.supplierSnapshot;
    const supplierGenerationAtStart = snapshot.generation;
    const fenceAtStart = this.supplierFence;
    // barrier：mutation 窗口内不拨号（审查修复）。
    this.assertNotInvalidating(supplierPublicKeyHex);
    const supplier = snapshot.suppliers.find((entry) => entry.supplierPublicKeyHex === supplierPublicKeyHex);
    if (!supplier) throw new MsFileServiceError("msfile_supplier_not_found");
    if (!supplier.enabled) throw new MsFileServiceError("msfile_supplier_disabled");
    // 与 stat/read 同源的持久化地址严格校验（审查修复）。
    const validated = await this.strictlyValidated([supplier]);
    if (validated.length === 0) {
      throw new MsFileServiceError("msfile_supplier_not_found", "persisted supplier config is invalid");
    }
    // 异步校验之后、拨号之前复核栅栏。
    if (this.supplierFence !== fenceAtStart || this.supplierGeneration !== supplierGenerationAtStart) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during probe");
    }
    // 测试连接只拨号 + 协商 + pin，不发送 Read、不产生购买。
    const result = await this.transport.probe({ supplier: validated[0]!, supplierGeneration: supplierGenerationAtStart, signal });
    if (this.supplierFence !== fenceAtStart || this.supplierGeneration !== supplierGenerationAtStart) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during probe");
    }
    return result;
  }

  async updateAppPriceOverride(input: MsFileAppPriceOverrideUpdate): Promise<void> {
    await this.ensureReady();
    assertAppKey(input?.key);
    const override = sanitizeAppOverride(input.override);
    if (override === undefined) throw new Error("override must contain at least one canonical amount field");
    const repository = await this.repository;
    if (!override.seedMaxPriceSatoshis && !override.blockMaxPriceSatoshis) {
      await repository.deleteAppPolicy(input.key);
      this.emit();
      return;
    }
    await repository.putAppPolicy({
      policyKey: msFileAppPolicyKeyString(input.key),
      key: input.key,
      override,
      updatedAt: this.now(),
    });
    this.emit();
  }

  async clearAppPriceOverride(key: MsFileAppIdentityKey): Promise<void> {
    await this.ensureReady();
    assertAppKey(key);
    const repository = await this.repository;
    await repository.deleteAppPolicy(key);
    this.emit();
  }

  async listAppAuthorizations(): Promise<MsFileAppAuthorizationView[]> {
    await this.ensureReady();
    const repository = await this.repository;
    const usages = await repository.listAppUsages();
    const policies = new Map((await repository.listAppPolicies()).map((row) => [row.policyKey, row]));
    return usages.map((usage) => ({
      key: usage.key,
      appName: usage.appName,
      firstSeenAt: usage.firstSeenAt,
      lastSeenAt: usage.lastSeenAt,
      policy: policies.get(msFileAppPolicyKeyString(usage.key)) ?? null,
    }));
  }

  /* ============== 超额确认 ============== */

  listPendingApprovals(): MsFilePendingApprovalView[] {
    return this.pendingApprovalViews();
  }

  /** 广播用脱敏投影：不携带完整 owner/publisher/supplier/hash/session id。 */
  private pendingApprovalViews(): MsFilePendingApprovalView[] {
    return [...this.approvals.values()].map(({ record }) => ({
      approvalId: record.approvalId,
      createdAt: record.createdAt,
      appName: record.appName,
      appId: record.appId,
      publisherHint: record.publisherPublicKeyHex.slice(0, 10),
      supplierHint: record.supplierPublicKeyHex.slice(0, 10),
      contentHashHint: record.contentHashHex.slice(0, 16),
      kind: record.kind,
      effectiveMaxPriceSatoshis: record.effectiveMaxPriceSatoshis,
    }));
  }

  async resolveApproval(approvalId: string, decision: MsFileApprovalDecision): Promise<void> {
    await this.ensureReady();
    const entry = this.approvals.get(approvalId);
    if (!entry) throw new MsFileServiceError("msfile_unavailable", "approval is no longer pending");
    if (decision.action === "reject") {
      entry.reject(new MsFileServiceError("user_rejected", "User rejected the price increase"));
      return;
    }
    assertAmount(decision.newMaxPriceSatoshis, "newMaxPriceSatoshis");
    if (decision.scope === "always") {
      // 审查修复：永久提额必须严格高于触发确认时的有效额度；
      // 否则先持久化再重试只会必然再次失败。
      const current = BigInt(recordEffectiveCapOf(entry.record));
      const next = BigInt(decision.newMaxPriceSatoshis);
      const unlimited = current === 0n;
      if (unlimited || next <= current) {
        throw new Error(
          unlimited
            ? "current cap is already unlimited"
            : `permanent cap must exceed the current cap (${entry.record.effectiveMaxPriceSatoshis})`
        );
      }
      await this.persistAlwaysOverride(entry.record, decision.newMaxPriceSatoshis);
    }
    entry.resolve({ action: "allow", scope: decision.scope, newMaxPriceSatoshis: decision.newMaxPriceSatoshis });
  }

  private async persistAlwaysOverride(record: MsFilePendingApproval, amount: string): Promise<void> {
    const repository = await this.repository;
    const key: MsFileAppIdentityKey = {
      ownerPublicKeyHex: record.ownerPublicKeyHex,
      origin: record.transportOrigin,
    };
    const existing = (await repository.getAppPolicy(key))?.override ?? {};
    const override =
      record.kind === "seed"
        ? { ...existing, seedMaxPriceSatoshis: amount }
        : { ...existing, blockMaxPriceSatoshis: amount };
    await repository.putAppPolicy({ policyKey: msFileAppPolicyKeyString(key), key, override, updatedAt: this.now() });
  }

  private async requestApproval(record: MsFilePendingApproval, signal?: AbortSignal): Promise<MsFileApprovalDecision> {
    const approvalId = record.approvalId;
    let entry: PendingApprovalEntry | undefined;
    const promise = new Promise<MsFileApprovalDecision>((resolve, reject) => {
      entry = { record, resolve, reject };
      this.approvals.set(approvalId, entry);
    });
    const onAbort = () => {
      if (this.approvals.delete(approvalId)) {
        entry!.reject(new DOMException("The operation was aborted", "AbortError"));
        this.emit();
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    this.emit();
    try {
      return await promise;
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      this.approvals.delete(approvalId);
      this.emit();
    }
  }

  async abortSession(walletPublicKeyHex: string): Promise<void> {
    for (const [id, entry] of [...this.approvals]) {
      if (entry.record.walletPublicKeyHex !== walletPublicKeyHex) continue;
      this.approvals.delete(id);
      entry.reject(new MsFileServiceError("user_rejected", "Connect session was revoked"));
    }
    this.emit();
    return Promise.resolve();
  }

  /* ============== 数据面：trusted ============== */

  async stat(input: MsFileStatInput): Promise<MsFileStatResult> {
    return this.statForVolume(input, this.localSource);
  }

  private async statForVolume(input: MsFileStatInput, source: MsFileLocalContentSource | undefined, app?: string): Promise<MsFileStatResult> {
    assertHash(input?.seedHashHex, "seedHashHex");
    await this.ensureReady();
    // 审查修复（P1-3）：数据面只消费同一原子快照；K-V 读取前先固定世代。
    const snapshot = this.supplierSnapshot;
    const generationAtStart = snapshot.generation;
    const fenceAtStart = this.supplierFence;
    // barrier 下的供应商不参与本轮广播（其结果必然被栅栏丢弃）。
    const enabled = (await this.strictlyValidated(this.excludeInvalidating(snapshot.suppliers)))
      .filter((supplier) => supplier.enabled);
    if (this.supplierFence !== fenceAtStart || this.supplierGeneration !== generationAtStart) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during stat setup");
    }
    if (input.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const cached = app ? undefined : this.statCache.get(input.seedHashHex);
    const now = this.now();
    if (
      cached
      && cached.expiresAt > now
      && cached.supplierGeneration === generationAtStart
      && cached.supplierFence === fenceAtStart
    ) {
      return cloneStatResult(cached.value);
    }
    if (cached) this.statCache.delete(input.seedHashHex);
    // Stat 对所有启用供应商并发；单个供应商失败不影响其他结果，
    // 网络错误不得折叠成 absent。
    const [localEntry, remoteEntries] = await Promise.all([
      source?.stat(input.seedHashHex, input.signal) ?? Promise.resolve(null),
      Promise.all(
      enabled.map(async (supplier): Promise<MsFileStatEntryUnion> => {
        try {
          if (this.disposed || this.supplierFence !== fenceAtStart || this.supplierGeneration !== generationAtStart) {
            throw new MsFileServiceError("msfile_unavailable");
          }
          const entry = await this.transport.stat({ supplier, seedHashHex: input.seedHashHex, supplierGeneration: generationAtStart, signal: input.signal });
          return {
            ...entry,
            sourceId: msFileRemoteSourceId(supplier.supplierPublicKeyHex),
            sourceKind: "remote-proxy",
          };
        } catch (error) {
          if (input.signal?.aborted) throw error;
          // 单个供应商失败不影响其他供应商结果；网络错误不得折叠成 absent。
          return {
            sourceId: msFileRemoteSourceId(supplier.supplierPublicKeyHex),
            sourceKind: "remote-proxy",
            supplierPublicKeyHex: supplier.supplierPublicKeyHex,
            status: "network-error",
          };
        }
      })
      ),
    ]);
    const entries: MsFileStatEntryUnion[] = [
      ...(source
        ? [localEntry ?? { sourceId: MSFILE_LOCAL_SOURCE_ID, sourceKind: "local-bitfs" as const, status: "absent" as const }]
        : []),
      ...remoteEntries,
    ];
    // 返回前复核世代；迟到响应不得在复核之后继续写入。
    if (this.supplierFence !== fenceAtStart || this.supplierGeneration !== generationAtStart) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during stat");
    }
    const result: MsFileStatResult = { seedHashHex: input.seedHashHex, sources: entries };
    // 只缓存无 network-error 的完整结果。网络错误必须尽快重新探测，
    // 否则瞬时断线会被错误地展示为稳定状态。
    if (!app && !entries.some((entry) => entry.status === "network-error")) {
      this.statCache.set(input.seedHashHex, {
        value: cloneStatResult(result),
        expiresAt: this.now() + MSFILE_STAT_CACHE_TTL_MS,
        supplierGeneration: generationAtStart,
        supplierFence: fenceAtStart,
      });
      while (this.statCache.size > MSFILE_STAT_CACHE_MAX_ENTRIES) {
        const oldest = this.statCache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.statCache.delete(oldest);
      }
    }
    return result;
  }

  async readSeed(input: MsFileReadSeedInput): Promise<MsFileReadResult> {
    return this.readFromSource(input.sourceId, "seed", input.seedHashHex, input.seedHashHex, input.signal);
  }

  async readBlock(input: MsFileReadBlockInput): Promise<MsFileReadResult> {
    return this.readFromSource(input.sourceId, "block", input.seedHashHex, input.blockHashHex, input.signal);
  }

  private async readFromSource(
    sourceId: string,
    kind: MsFileContentKind,
    seedHashHex: string,
    contentHashHex: string,
    signal?: AbortSignal,
    app?: string,
  ): Promise<MsFileReadResult> {
    assertHash(seedHashHex, "seedHashHex");
    assertHash(contentHashHex, kind === "seed" ? "seedHashHex" : "blockHashHex");
    if (!isValidMsFileSourceId(sourceId)) throw new MsFileServiceError("msfile_supplier_not_found", "MSFile 来源标识不合法");
    if (sourceId !== MSFILE_LOCAL_SOURCE_ID) {
      return this.trustedRead(remoteSupplierKeyFromSourceId(sourceId), kind, contentHashHex, signal);
    }
    await this.ensureReady();
    const source = app === undefined ? this.localSource : this.requireAppSource(app);
    if (!source) throw new MsFileServiceError("msfile_unavailable", "local MSFile 来源不可用");
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const flightKey = `${app ?? "system"}|${kind}|${seedHashHex}|${contentHashHex}`;
    let flight = this.localReadFlights.get(flightKey);
    if (!flight) {
      flight = (async (): Promise<MsFileReadResult> => {
        try {
          const content = kind === "seed"
            ? await source.readSeed(seedHashHex)
            : await source.readBlock(seedHashHex, contentHashHex);
          return { contentHashHex, content: { $type: "binary", bytes: toArrayBuffer(content) } };
        } catch (error) {
          throw mapLocalContentError(error);
        }
      })();
      this.localReadFlights.set(flightKey, flight);
      void flight.finally(() => {
        if (this.localReadFlights.get(flightKey) === flight) this.localReadFlights.delete(flightKey);
      }).catch(() => undefined);
    }
    const result = await flight;
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    return { contentHashHex: result.contentHashHex, content: { ...result.content, bytes: result.content.bytes.slice(0) } };
  }

  private async trustedRead(
    supplierPublicKeyHex: string,
    kind: MsFileContentKind,
    hashHex: string,
    signal?: AbortSignal
  ): Promise<MsFileReadResult> {
    await this.ensureReady();
    assertHash(hashHex, kind === "seed" ? "seedHashHex" : "blockHashHex");
    assertSupplierKey(supplierPublicKeyHex);
    // barrier 先于一切解析：mutation 窗口内的购买请求立即 fail closed。
    this.assertNotInvalidating(supplierPublicKeyHex);
    const repository = await this.repository;
    const settings = (await repository.getGlobalSettings())?.settings ?? null;
    const cap = kind === "seed" ? settings?.seedMaxPriceSatoshis : settings?.blockMaxPriceSatoshis;
    if (cap === undefined) throw new MsFileServiceError("msfile_not_configured");
    const { outcome, supplierGeneration, supplierFence } = await this.sendWireRead({ supplierPublicKeyHex, kind, hashHex, cap, signal });
    return this.finishVerifiedRead(supplierPublicKeyHex, kind, hashHex, outcome, supplierGeneration, supplierFence);
  }

  /* ============== 数据面：connect gateway ============== */

  private requireAppSource(key: string) {
    if (!key || !this.appSource) throw new MsFileServiceError("msfile_identity_required");
    return this.appSource(key);
  }

  readonly connect = {
    stat: (ctx: MsFileConnectAppContext, input: { seedHashHex: string; signal?: AbortSignal }): Promise<MsFileStatResult> =>
      this.connectCall(ctx, () => this.statForVolume(input, this.requireAppSource(ctx.appPublicKeyHex), ctx.appPublicKeyHex)),
    readSeed: (ctx: MsFileConnectAppContext, input: { sourceId: string; seedHashHex: string; signal?: AbortSignal }): Promise<MsFileReadResult> =>
      this.connectCall(ctx, () => input.sourceId === MSFILE_LOCAL_SOURCE_ID
        ? this.readFromSource(input.sourceId, "seed", input.seedHashHex, input.seedHashHex, input.signal, ctx.appPublicKeyHex)
        : this.connectRead(ctx, "seed", input.sourceId, input.seedHashHex, input.seedHashHex, input.signal)),
    readBlock: (ctx: MsFileConnectAppContext, input: { sourceId: string; seedHashHex: string; blockHashHex: string; signal?: AbortSignal }): Promise<MsFileReadResult> =>
      this.connectCall(ctx, () => input.sourceId === MSFILE_LOCAL_SOURCE_ID
        ? this.readFromSource(input.sourceId, "block", input.seedHashHex, input.blockHashHex, input.signal, ctx.appPublicKeyHex)
        : this.connectRead(ctx, "block", input.sourceId, input.seedHashHex, input.blockHashHex, input.signal)),
  };

  private async connectCall<T>(ctx: MsFileConnectAppContext, run: () => Promise<T>): Promise<T> {
    await this.ensureReady();
    if (!ctx || typeof ctx.walletPublicKeyHex !== "string" || ctx.walletPublicKeyHex.length === 0) {
      throw new MsFileServiceError("msfile_identity_required");
    }
    assertAppKeyShape(ctx);
    if (!ctx.appPublicKeyHex) throw new MsFileServiceError("msfile_identity_required");
    const repository = await this.repository;
    // 首次调用只记录可信来源摘要与 lastSeenAt，不创建任何文件许可。
    // 展示名取来源本身，不参与许可判定。
    await repository.touchAppUsage(
      { ownerPublicKeyHex: ctx.ownerPublicKeyHex, origin: ctx.origin },
      ctx.origin,
      this.now()
    );
    return run();
  }

  private async connectRead(
    ctx: MsFileConnectAppContext,
    kind: MsFileContentKind,
    sourceId: string,
    seedHashHex: string,
    hashHex: string,
    signal?: AbortSignal
  ): Promise<MsFileReadResult> {
    assertHash(hashHex, kind === "seed" ? "seedHashHex" : "blockHashHex");
    assertHash(seedHashHex, "seedHashHex");
    const supplierPublicKeyHex = remoteSupplierKeyFromSourceId(sourceId);
    // 同上：gateway 路径的 barrier 前置。
    this.assertNotInvalidating(supplierPublicKeyHex);
    const repository = await this.repository;
    const key: MsFileAppIdentityKey = {
      ownerPublicKeyHex: ctx.ownerPublicKeyHex,
      origin: ctx.origin,
    };
    const [globalSettings, appPolicy] = await Promise.all([repository.getGlobalSettings(), repository.getAppPolicy(key)]);
    const effectiveCap =
      kind === "seed"
        ? appPolicy?.override.seedMaxPriceSatoshis ?? globalSettings?.settings?.seedMaxPriceSatoshis
        : appPolicy?.override.blockMaxPriceSatoshis ?? globalSettings?.settings?.blockMaxPriceSatoshis;
    if (effectiveCap === undefined) throw new MsFileServiceError("msfile_not_configured");

    let cap = effectiveCap;
    const record: MsFilePendingApproval = {
      approvalId: this.randomId(),
      createdAt: this.now(),
      walletPublicKeyHex: ctx.walletPublicKeyHex,
      transportOrigin: ctx.transportOrigin,
      ownerPublicKeyHex: ctx.ownerPublicKeyHex,
      publisherPublicKeyHex: ctx.ownerPublicKeyHex,
      appId: ctx.origin,
      appName: ctx.origin,
      kind,
      supplierPublicKeyHex,
      contentHashHex: hashHex,
      effectiveMaxPriceSatoshis: effectiveCap,
    };

    let escalatedOnce = false;
    for (;;) {
      const { outcome, supplierGeneration, supplierFence } = await this.sendWireRead({ supplierPublicKeyHex, kind, hashHex, cap, signal });
      switch (outcome.type) {
        case "ok":
          return this.finishVerifiedRead(supplierPublicKeyHex, kind, hashHex, outcome, supplierGeneration, supplierFence);
        case "price-limit-exceeded": {
          // wire price_limit_exceeded 不报告实际价格；一次调用最多确认一次。
          if (escalatedOnce) throw new MsFileServiceError("msfile_price_limit_exceeded");
          escalatedOnce = true;
          const decision = await this.requestApproval(record, signal);
          if (decision.action === "reject") throw new MsFileServiceError("user_rejected");
          cap = decision.newMaxPriceSatoshis;
          continue;
        }
      }
    }
  }

  /* ============== 内部工具 ============== */

  /** barrier 转变必须推进数据面栅栏版本。 */
  private setBarrier(key: string, state: { failed: boolean } | undefined): void {
    this.supplierFence += 1;
    this.statCache.clear();
    if (state === undefined) this.supplierBarriers.delete(key);
    else this.supplierBarriers.set(key, state);
  }

  /** mutation barrier 检查：进行中或失败均 fail closed。 */
  private assertNotInvalidating(supplierPublicKeyHex: string | undefined): void {
    if (supplierPublicKeyHex === undefined) return;
    const barrier = this.supplierBarriers.get(supplierPublicKeyHex);
    if (!barrier) return;
    if (barrier.failed) {
      throw new MsFileServiceError("msfile_unavailable", "supplier has a failed configuration change; re-save it to retry");
    }
    throw new MsFileServiceError("msfile_unavailable", "supplier configuration change is in progress");
  }

  /** 过滤掉处于 mutation barrier 下的供应商（stat 广播路径）。 */
  private excludeInvalidating(list: MsFileSupplierConfig[]): MsFileSupplierConfig[] {
    return list.filter((entry) => !this.supplierBarriers.has(entry.supplierPublicKeyHex));
  }

  /** 统一的持久化地址严格校验（stat/probe 与 read 同源，审查修复）。 */
  private async strictlyValidated(list: MsFileSupplierConfig[]): Promise<MsFileSupplierConfig[]> {
    if (list.length === 0) return list;
    const { validatePersistedSupplier } = await this.validatorLoader();
    return list.filter((entry) => {
      try {
        return validatePersistedSupplier(entry).ok;
      } catch {
        return false;
      }
    });
  }

  private async sendWireRead(input: {
    supplierPublicKeyHex: string;
    kind: MsFileContentKind;
    hashHex: string;
    cap: string;
    signal?: AbortSignal;
  }): Promise<{ outcome: Awaited<ReturnType<MsFileTransport["read"]>>; supplierGeneration: number; supplierFence: number }> {
    // P1-3 六步 + fence token（第五轮审查）：异步地址校验窗口内发生的任何
    // barrier 转变都会推进 fence，使本次请求在后续每个阶段作废。
    await this.ensureReady();
    const snapshot = this.supplierSnapshot;
    const supplierGeneration = snapshot.generation;
    const fenceAtStart = this.supplierFence;
    const fenceChanged = (): boolean =>
      this.supplierFence !== fenceAtStart || this.supplierGeneration !== supplierGeneration;
    // barrier：mutation 进行中 / 失败未恢复 → 拒绝发起购买。
    this.assertNotInvalidating(input.supplierPublicKeyHex);
    const supplier = await this.requireEnabledSupplierFrom(snapshot, input.supplierPublicKeyHex);
    if (fenceChanged()) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during read setup");
    }
    const maxPrice = msFileSatoshiAmountToBigInt(input.cap);
    if (maxPrice === undefined) throw new MsFileServiceError("msfile_not_configured");
    if (this.disposed) throw new MsFileServiceError("msfile_unavailable", "MSFile service was disposed");
    try {
      const outcome = await this.transport.read({
        supplier,
        kind: input.kind,
        hashHex: input.hashHex,
        maxPriceSatoshis: maxPrice,
        supplierGeneration,
        signal: input.signal,
      });
      if (fenceChanged()) {
        throw new MsFileServiceError("msfile_unavailable", "MSFile supplier configuration changed during read");
      }
      return { outcome, supplierGeneration, supplierFence: fenceAtStart };
    } catch (error) {
      if (error instanceof MsFileServiceError) throw error;
      throw mapTransportError(error);
    }
  }

  /**
   * 数据面供应商解析（审查修复 P1-3）：只消费调用方传入的原子快照，
   * 不回读 K-V。地址严格校验在拨号前执行（动态导入，模块缓存后近零开销）；
   * 持久化记录可能来自旧版本校验或外部改动，fail closed。
   */
  private async requireEnabledSupplierFrom(snapshot: { generation: number; suppliers: MsFileSupplierConfig[] }, supplierPublicKeyHex: string): Promise<MsFileSupplierConfig> {
    const supplier = snapshot.suppliers.find((entry) => entry.supplierPublicKeyHex === supplierPublicKeyHex);
    if (!supplier) throw new MsFileServiceError("msfile_supplier_not_found");
    if (!supplier.enabled) throw new MsFileServiceError("msfile_supplier_disabled");
    const { validatePersistedSupplier } = await this.validatorLoader();
    const validation = validatePersistedSupplier(supplier);
    if (!validation.ok) {
      throw new MsFileServiceError("msfile_supplier_not_found", `persisted supplier config is invalid: ${validation.message}`);
    }
    return supplier;
  }

  /** 返回 App 或插件前必须完成 hash 与尺寸校验与世代复核；已知 file size 时执行 Seed 精确长度检查。 */
  private async finishVerifiedRead(
    supplierPublicKeyHex: string,
    kind: MsFileContentKind,
    hashHex: string,
    outcome: { type: "ok"; content: Uint8Array } | { type: "integrity-failed" } | { type: "price-limit-exceeded" } | { type: "supplier-error"; errorCode: string } | { type: "cancelled"; replacedByRequestId: bigint } | { type: "transport-failed" },
    supplierGenerationAtStart: number,
    supplierFenceAtStart: number
  ): Promise<MsFileReadResult> {
    if (outcome.type !== "ok") {
      switch (outcome.type) {
        case "price-limit-exceeded":
          throw new MsFileServiceError("msfile_price_limit_exceeded");
        case "supplier-error":
          throw mapSupplierErrorCode(outcome.errorCode);
        case "integrity-failed":
          throw new MsFileServiceError("msfile_integrity_error");
        default:
          throw new MsFileServiceError("msfile_transport_error");
      }
    }
    const bytes = outcome.content;
    try {
      // 内容身份只看 Hash：Seed 校验哈希与 32 字节整除，不再按 stat 声明长度
      // 推导期望长度；块校验哈希与 1..262144 实际载荷。
      if (kind === "seed") {
        await validateSeedContent(bytes, hashHex);
      } else {
        await validateBlockContent(bytes, hashHex);
      }
    } catch {
      // 内容哈希或尺寸不符：内容不可信，一律 integrity_error 且不得返回字节。
      throw new MsFileServiceError("msfile_integrity_error");
    }
    // 第⑤步：hash/尺寸校验完成之后、返回字节之前最后复核栅栏与世代——
    // 校验期间发生的 disable/delete/地址修改都会丢弃这份内容。
    if (this.disposed || this.supplierGeneration !== supplierGenerationAtStart || this.supplierFence !== supplierFenceAtStart) {
      throw new MsFileServiceError("msfile_unavailable", "MSFile service was disposed or supplier configuration changed during read");
    }
    return {
      contentHashHex: hashHex,
      content: { $type: "binary", bytes: toArrayBuffer(bytes) },
    };
  }
}

function recordEffectiveCapOf(record: MsFilePendingApproval): string {
  return record.effectiveMaxPriceSatoshis;
}

type MsFileGlobalSettingsSnapshotLike = {
  settings: MsFileGlobalPriceSettings | null;
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
  globalStatConcurrency: number;
  updatedAt?: number | null;
};
type MsFileStatEntryUnion = import("@keymaster/contracts").MsFileSourceStat;

function readConcurrencyFromRow(row: {
  mediaBlockReadConcurrency?: number;
  globalSeedReadConcurrency?: number;
  globalBlockReadConcurrency?: number;
  globalStatConcurrency?: number;
} | null, network: BsvNetwork): MsFileReadConcurrencySettings {
  const defaults = msFileReadConcurrencyDefaults(network);
  const candidate = {
    mediaBlockReadConcurrency: row?.mediaBlockReadConcurrency ?? defaults.mediaBlockReadConcurrency,
    globalSeedReadConcurrency: row?.globalSeedReadConcurrency ?? defaults.globalSeedReadConcurrency,
    globalBlockReadConcurrency: row?.globalBlockReadConcurrency ?? defaults.globalBlockReadConcurrency,
    globalStatConcurrency: row?.globalStatConcurrency ?? defaults.globalStatConcurrency,
  };
  return normalizeMsFileReadConcurrencySettings(candidate) ?? { ...defaults };
}

function canonicalSettingsRow(row: import("./storage/msfileRepository.js").MsFileGlobalSettingsSnapshot, network: BsvNetwork): MsFileGlobalSettingsSnapshotLike {
  return {
    settings: row.settings,
    ...readConcurrencyFromRow(row, network),
    updatedAt: row.updatedAt,
  };
}

function cloneSellerSettings(settings: Readonly<MsFileSellerSettings>): MsFileSellerSettings {
  return { ...settings, supportedArbiterPublicKeys: [...settings.supportedArbiterPublicKeys] };
}

function sellerRuntimeStatus(
  settings: Readonly<MsFileSellerSettings>,
  localSourceAvailable: boolean,
): import("@keymaster/contracts").MsFileSellerRuntimeStatus {
  if (!localSourceAvailable || settings.supportedArbiterPublicKeys.length === 0) return "configuration-error";
  return "ready";
}

function assertAmount(value: unknown, field: string): void {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
    throw new Error(`${field} must be a canonical decimal amount in 0..2^64-1`);
  }
}

function assertReadConcurrencySettings(value: unknown): asserts value is MsFileReadConcurrencySettings {
  void value;
  throw new Error("MSFile read concurrency must be positive integers within the technical limits, with mediaBlockReadConcurrency <= globalBlockReadConcurrency");
}

function assertHash(value: unknown, field: string): void {
  if (!isValidMsFileHashHex(value)) throw new MsFileServiceError("msfile_invalid_hash", `${field} must be 64 lower-case hex chars`);
}

function assertSupplierKey(value: unknown): void {
  if (!isValidMsFileSupplierPublicKeyHex(value)) throw new MsFileServiceError("msfile_supplier_not_found", "supplier public key is invalid");
}

/** 从受校验的 remote sourceId 恢复供应商身份；local 必须走独立分支。 */
function remoteSupplierKeyFromSourceId(sourceId: string): string {
  if (!isValidMsFileSourceId(sourceId) || sourceId === MSFILE_LOCAL_SOURCE_ID) {
    throw new MsFileServiceError("msfile_supplier_not_found", "MSFile 远程来源标识不合法");
  }
  const supplierPublicKeyHex = sourceId.slice("remote-proxy:".length);
  assertSupplierKey(supplierPublicKeyHex);
  return supplierPublicKeyHex;
}

/** local 存储错误只映射为稳定 MSFile 错误，不向页面泄露内部路径。 */
function mapLocalContentError(error: unknown): MsFileServiceError {
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === "missing-seed" || code === "missing-meta" || code === "missing-block") {
    return new MsFileServiceError("msfile_content_not_found");
  }
  if (code === "cancelled") return new MsFileServiceError("msfile_media_cancelled");
  if (code === "integrity" || code === "invalid-meta") return new MsFileServiceError("msfile_integrity_error");
  return new MsFileServiceError("msfile_unavailable", "local MSFile 读取失败");
}

function assertAppKeyShape(ctx: MsFileConnectAppContext): void {
  assertAppKey({
    ownerPublicKeyHex: ctx.ownerPublicKeyHex,
    origin: ctx.origin,
  });
  try {
    canonicalOrigin(ctx.transportOrigin);
  } catch {
    throw new MsFileServiceError("msfile_identity_required");
  }
}

function assertAppKey(key: Partial<MsFileAppIdentityKey> | undefined): void {
  if (!key || !isValidMsFileSupplierPublicKeyHex(key.ownerPublicKeyHex)) {
    throw new MsFileServiceError("msfile_identity_required");
  }
  try {
    canonicalOrigin(key.origin);
  } catch {
    throw new MsFileServiceError("msfile_identity_required");
  }
}

/** transport 抛出的未知异常统一归为传输错误（不是 absent）。 */
function mapTransportError(_error: unknown): MsFileServiceError {
  return new MsFileServiceError("msfile_transport_error");
}

/**
 * supplier wire error code 保留为内部诊断；只把可判定的码映射到稳定公开码，
 * 其余一律归入传输错误，不把任意远端字符串变成公开 code。
 */
function mapSupplierErrorCode(errorCode: string): MsFileServiceError {
  switch (errorCode) {
    case "integrity_error":
      return new MsFileServiceError("msfile_integrity_error");
    case "invalid_content_hash":
      return new MsFileServiceError("msfile_invalid_hash");
    case "bad_request":
    case "unsupported_version":
    case "wrong_stream_role":
    case "stale_request_id":
    case "unauthorized_peer":
      return new MsFileServiceError("msfile_protocol_error");
    // 供应商业务终态与网络失败分开（审查修复）。
    case "content_not_found":
      return new MsFileServiceError("msfile_content_not_found");
    case "rate_limited":
      return new MsFileServiceError("msfile_rate_limited");
    // 明确的供应商侧业务失败：不归入网络/transport 语义。
    case "price_already_committed":
    case "acquisition_failed":
    case "internal_error":
      return new MsFileServiceError("msfile_supplier_error");
    default:
      // 未知远端字符串不得变成任意公开 code（施工单 §6）。
      return new MsFileServiceError("msfile_transport_error", "supplier reported a non-terminal failure");
  }
}

/** 导出尺寸常量便于 proxy 层做 transfer 上限提示。 */
export const MSFILE_READ_SIZE_LIMITS = {
  seed: MSFILE_MAX_SEED_BYTES,
  block: MSFILE_MAX_BLOCK_BYTES,
} as const;

export function createMsFileService(deps: MsFileServiceImplDeps): MsFileServiceImpl {
  return new MsFileServiceImpl(deps);
}
