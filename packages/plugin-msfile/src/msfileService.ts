// packages/plugin-msfile/src/msfileService.ts
// 受信任 `msfile.service` 实现（施工单 KMMF-005 / KMMF-006）。
//
// 边界：
//   - MSFile 读写免费（V2）：trusted stat/readSeed/readBlock 与 Connect 网关
//     均不做价格决策、不进入确认流程；文件缺失直接返回未找到；
//   - 钱包与所有 Connect 应用共用唯一系统仓，按哈希读取，不按来源隔离；
//   - BitFS 购买/售价是独立业务，不走本服务的价格路径。

import type {
  MsFileAppAuthorizationView,
  MsFileAppIdentityKey,
  MsFileConnectAppContext,
  MsFileContentKind,
  MsFileBitfsBuyerSettings,
  MsFileReadConcurrencySettings,
  MsFileReadBlockInput,
  MsFileReadResult,
  MsFileReadSeedInput,
  MsFileSellerFilePrice,
  MsFileSellerFilePrices,
  MsFileSellerSettings,
  MsFileServiceStatus,
  MsFileSettingsSnapshot,
  MsFileSourceStat,
  MsFileStatInput,
  MsFileStatResult,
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
  msFileAppPolicyKeyString,
  normalizeMsFileReadConcurrencySettings,
  normalizeMsFileSatoshiAmount,
  normalizeMsFileSellerSettings,
  normalizeMsFileBitfsBuyerSettings,
  type BsvNetwork,
  type MsFileService,
  type SettingsKey,
  type SettingsService,
  type SettingsValueMap,
} from "@keymaster/contracts";
import type { MsFileLocalContentSource } from "./bitfs/localContentSource.js";
import type { MsFileRepository } from "./storage/msfileRepository.js";
import type { BitfsSellerPricingPort } from "./bitfs/sellerPricing.js";
import { MsFileServiceError, msfileErrorMessage } from "./msfileErrors.js";
import { toArrayBuffer } from "./sha256.js";

import { withRequiredArbitrators } from "./builtinArbitration.js";

/** Settings 订阅的 Key：与 Settings 插件的逻辑 Key 保持一致。 */
const PRICE_SETTING_KEYS = [
  "msfile.buyer.maxFullBlockPriceSatoshis",
] as const satisfies readonly SettingsKey[];

export interface MsFileServiceImplDeps {
  /** 产品由装配入口提供；未注入时没有任何默认仲裁服务。 */
  arbitrationServices?: readonly import("@keymaster/contracts").MsFileArbitrationService[];
  /** 当前钱包网络；所有缺省值查询以此显式网络为准，禁止默认。 */
  network: BsvNetwork;
  repository: MsFileRepository | Promise<MsFileRepository>;
  /** 售价真值在 bitfs 域经本端口读写（MsFileService 只维护内存缓存镜像）。 */
  sellerPricing?: BitfsSellerPricingPort;
  now?(): number;
  randomId?(): string;
  notifyStateChange?(state: MsFileServiceEventState): void;
  /** 共享系统仓的 local 内容来源（钱包与应用同一仓）。 */
  localSource?: MsFileLocalContentSource;
  /** Coordinator 在设置提交后重新装配唯一卖方运行单元。 */
  onSellerSettingsChanged?(settings: MsFileSellerSettings): Promise<import("@keymaster/contracts").MsFileSellerRuntimeStatus>;
  /**
   * Settings 统一订阅：买方调度价格的唯一写入口在 Settings 插件，
   * 本服务订阅其变化并刷新内存快照；
   * 新建/等待任务下次价格决策使用新值，已单独指定价格的任务与已达成交易不受影响，
   * 已开始购买任务不改变。
   */
  settingsService?: () => SettingsService;
}

export interface MsFileServiceEventState {
  status: MsFileServiceStatus;
  /** 单个媒体 Session 的 Block 读取并发数。 */
  mediaBlockReadConcurrency: number;
  /** 整个 Keymaster 的 Seed 读取并发数。 */
  globalSeedReadConcurrency: number;
  /** 整个 Keymaster 的 Block 读取并发数。 */
  globalBlockReadConcurrency: number;
  /** 当前 Key 的卖方设置。 */
  sellerSettings: MsFileSellerSettings;
  /** 当前卖方运行状态。 */
  sellerRuntimeStatus: import("@keymaster/contracts").MsFileSellerRuntimeStatus;
  /**
   * BitFS 买方调度价格（Settings 统一管理的唯一可调价）。
   * 纳入快照比较：单独调价也必须推送下游；去重机制保留。
   */
  buyerMaxFullBlockPriceSatoshis: string;
}

/** 快照等价比较（含审批列表内容）；只用于决定是否广播/通知。 */
export function isSameMsFileServiceEventState(a: MsFileServiceEventState, b: MsFileServiceEventState): boolean {
  return a.status === b.status
    && a.mediaBlockReadConcurrency === b.mediaBlockReadConcurrency
    && a.globalSeedReadConcurrency === b.globalSeedReadConcurrency
    && a.globalBlockReadConcurrency === b.globalBlockReadConcurrency
    && a.buyerMaxFullBlockPriceSatoshis === b.buyerMaxFullBlockPriceSatoshis
    && JSON.stringify(a.sellerSettings) === JSON.stringify(b.sellerSettings)
    && a.sellerRuntimeStatus === b.sellerRuntimeStatus;
}

const DEFAULT_NOW = () => Date.now();
const DEFAULT_RANDOM_ID = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`;

export class MsFileServiceImpl implements MsFileService {  private readonly repository: Promise<MsFileRepository>;
  private readonly sellerPricingPort: BitfsSellerPricingPort | undefined;
  /** 当前钱包网络；所有缺省值查询以此显式网络为准。 */
  private readonly network: BsvNetwork;
  private readonly localSource: MsFileLocalContentSource | undefined;
  private readonly onSellerSettingsChanged: MsFileServiceImplDeps["onSellerSettingsChanged"];
  private readonly now: () => number;
  private readonly randomId: () => string;
  private readonly notifyStateChange: ((state: MsFileServiceEventState) => void) | undefined;

  private readonly listeners = new Set<() => void>();
  /** 初始化失败信息；status() 据此报告 unavailable（而非 unconfigured）。 */
  private initializationError: unknown;
  /** 同一 Worker owner-session 内的 local 读取合并表。 */
  private readonly localReadFlights = new Map<string, Promise<MsFileReadResult>>();
  private cachedSettings: MsFileGlobalSettingsSnapshotLike;
  private cachedSellerSettings: MsFileSellerSettings;
  /** 系统统一价缓存（seller_system 单行点读）。 */
  private cachedSellerSystemPrices: MsFileSellerFilePrice | null = null;
  /** 独立售价缓存（启动时从 seller_prices 整表预热，之后逐 Hash 写穿）。 */
  private cachedSellerFilePrices = new Map<string, MsFileSellerFilePrice>();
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
      ...msFileReadConcurrencyDefaults(deps.network),
    };
    this.cachedSellerSettings = cloneSellerSettings(msFileDefaultSellerSettings(deps.network));
    this.cachedBuyerMaxPrice = msFileBitfsBuyerSettingsDefault(deps.network).maxFullBlockPriceSatoshis;
    this.arbitrationServices = (deps.arbitrationServices ?? []).map(service => Object.freeze({ ...service }));
    this.repository = Promise.resolve(deps.repository);
    this.sellerPricingPort = deps.sellerPricing;
    this.localSource = deps.localSource;
    this.onSellerSettingsChanged = deps.onSellerSettingsChanged;
    this.now = deps.now ?? DEFAULT_NOW;
    this.randomId = deps.randomId ?? DEFAULT_RANDOM_ID;
    this.notifyStateChange = deps.notifyStateChange;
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
        if (buyerChanged) {
          this.cachedBuyerMaxPrice = buyerPrice;
          this.emit();
        }
      });
    }
    // 审查修复（P1）：所有公开方法先等待初始化完成，杜绝“重启后立即 stat
    // 误报无供应商”与“迟到 refresh 覆盖 mutation 已发布快照”。
    this.ready = this.refreshCaches();
  }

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
    if (!this.localSource) return "unavailable";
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
    this.disposed = true;
    this.localReadFlights.clear();
    void this.repository.then((repository) => repository.close()).catch(() => undefined);
    this.listeners.clear();
  }

  describeState(): MsFileServiceEventState {
    return {
      status: this.status(),
      mediaBlockReadConcurrency: this.cachedSettings.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: this.cachedSettings.globalSeedReadConcurrency,
      globalBlockReadConcurrency: this.cachedSettings.globalBlockReadConcurrency,
      buyerMaxFullBlockPriceSatoshis: this.cachedBuyerMaxPrice,
      sellerSettings: cloneSellerSettings(this.cachedSellerSettings),
      sellerRuntimeStatus: this.sellerStatus,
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

  private pricing(): BitfsSellerPricingPort {
    if (!this.sellerPricingPort) throw new Error("MSFile seller pricing is unavailable");
    return this.sellerPricingPort;
  }

  private async refreshCaches(): Promise<void> {
    try {
      const repository = await this.repository;
      const pricing = this.pricing();
      const [settingsRow, sellerSystemPrices, pricedEntries] = await Promise.all([
        repository.getGlobalSettings(),
        pricing.getSellerSystemPrices(),
        pricing.listSellerPricedEntries(),
      ]);
      this.cachedSettings = settingsRow
        ? canonicalSettingsRow(settingsRow, this.network)
        : { ...msFileReadConcurrencyDefaults(this.network) };
      this.cachedSellerSettings = withRequiredArbitrators(settingsRow?.sellerSettings ?? msFileDefaultSellerSettings(this.network), this.arbitrationServices);
      this.cachedSellerSystemPrices = sellerSystemPrices;
      this.cachedSellerFilePrices = new Map(pricedEntries.map((entry) => [entry.seedHashHex, { ...entry.price }]));
      this.sellerStatus = sellerRuntimeStatus(this.cachedSellerSettings, Boolean(this.localSource));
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
    this.cachedSettings = row
      ? canonicalSettingsRow(row, this.network)
      : { ...msFileReadConcurrencyDefaults(this.network) };
    // 配置读取也是状态同步：新建的 Coordinator runtime 可能没有经历
    // 首次 refresh 的 topic 发布，读取到的权威快照必须立即广播给页面代理。
    this.emit();
    return {
      arbitrationServices: this.arbitrationServices.map(service => ({ ...service })),
      ...readConcurrencyFromRow(row, this.network),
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
    this.cachedSettings = { ...settings, updatedAt: null };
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
    await this.ensureReady();
    const repository = await this.repository;
    const settings = await repository.getSellerSettings();
    this.cachedSellerSettings = withRequiredArbitrators(settings, this.arbitrationServices);
    return cloneSellerSettings(this.cachedSellerSettings);
  }

  private normalizeSellerPricePair(price: MsFileSellerFilePrice): MsFileSellerFilePrice {
    const seedPriceSatoshis = normalizeMsFileSatoshiAmount(price?.seedPriceSatoshis);
    const fullBlockPriceSatoshis = normalizeMsFileSatoshiAmount(price?.fullBlockPriceSatoshis);
    if (seedPriceSatoshis === undefined || fullBlockPriceSatoshis === undefined) throw new Error("MSFile 售价不合法");
    return { seedPriceSatoshis, fullBlockPriceSatoshis };
  }

  /** 读取系统仓统一售价；未设置时返回 null（回落 BitFS 全局卖方价）。 */
  async getSellerSystemPrices(): Promise<MsFileSellerFilePrice | null> {
    await this.ensureReady();
    return this.cachedSellerSystemPrices ? { ...this.cachedSellerSystemPrices } : null;
  }

  /** 保存系统仓统一售价（种子价与块价）；不写全局设置。 */
  async updateSellerSystemPrices(price: MsFileSellerFilePrice): Promise<void> {
    await this.ensureReady();
    const normalizedPrice = this.normalizeSellerPricePair(price);
    await this.pricing().setSellerSystemPrices(normalizedPrice);
    this.cachedSellerSystemPrices = normalizedPrice;
  }

  /** 删除系统仓统一售价，改用真全局售价。 */
  async resetSellerSystemPrices(): Promise<void> {
    await this.ensureReady();
    if (!this.cachedSellerSystemPrices) return;
    await this.pricing().resetSellerSystemPrices();
    this.cachedSellerSystemPrices = null;
  }

  /** 读取系统仓内全部逐文件独立售价（按 Seed Hash）。 */
  async getSellerFilePrices(): Promise<MsFileSellerFilePrices> {
    await this.ensureReady();
    return cloneSellerFilePrices(Object.fromEntries(this.cachedSellerFilePrices));
  }

  /** 当前独立售价哈希集合（内存缓存同步维护，不查库）。 */
  sellerFilePriceHashes(): ReadonlySet<string> {
    return new Set(this.cachedSellerFilePrices.keys());
  }

  /**
   * 按 Seed Hash 解析当前报价设置：系统仓文件独立价 → 系统仓统一价 →
   * BitFS 全局卖方价（内置缺省已并入全局设置）。显式 0 是已设置价，不回落。
   */
  sellerSettingsFor(seedHashHex: string): MsFileSellerSettings {
    const settings = cloneSellerSettings(this.cachedSellerSettings);
    const price = this.cachedSellerFilePrices.get(seedHashHex.toLowerCase()) ?? this.cachedSellerSystemPrices;
    return price ? { ...settings, ...price } : settings;
  }

  /** 保存单个文件的独立售价（种子价与块价均为必填规范金额），单行写穿。 */
  async updateSellerFilePrice(seedHashHex: string, price: MsFileSellerFilePrice): Promise<void> {
    await this.ensureReady();
    const normalizedSeedHash = seedHashHex.trim().toLowerCase();
    if (!isValidMsFileHashHex(normalizedSeedHash)) throw new Error("MSFile 逐文件售价的 Seed Hash 不合法");
    const normalizedPrice = this.normalizeSellerPricePair(price);
    await this.pricing().setSellerFilePrice(normalizedSeedHash, normalizedPrice);
    this.cachedSellerFilePrices.set(normalizedSeedHash, normalizedPrice);
  }

  /** 删除单个文件的独立售价，改用系统统一价/全局价。 */
  async resetSellerFilePrice(seedHashHex: string): Promise<void> {
    await this.ensureReady();
    const normalizedSeedHash = seedHashHex.trim().toLowerCase();
    if (!isValidMsFileHashHex(normalizedSeedHash)) throw new Error("MSFile 逐文件售价的 Seed Hash 不合法");
    if (!this.cachedSellerFilePrices.has(normalizedSeedHash)) return;
    await this.pricing().resetSellerFilePrice(normalizedSeedHash);
    this.cachedSellerFilePrices.delete(normalizedSeedHash);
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

  /** Coordinator 索引或销售会话变化时更新唯一运行状态。 */
  setSellerRuntimeStatus(status: import("@keymaster/contracts").MsFileSellerRuntimeStatus): void {
    this.sellerStatus = status;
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

  async abortSession(_walletPublicKeyHex: string): Promise<void> {
    return Promise.resolve();
  }

  /* ============== 数据面：trusted ============== */

  /**
   * 系统仓 Stat（单仓语义）：只查共享系统仓；未命中直接报告 absent，
   * 不自动采购、不枚举其他仓。查询失败向上抛错，不能当作未找到。
   */
  async stat(input: MsFileStatInput): Promise<MsFileStatResult> {
    assertHash(input?.seedHashHex, "seedHashHex");
    await this.ensureReady();
    const entry = await this.statLocalEntry(this.requireLocalSource(), input.seedHashHex, input.signal);
    return { seedHashHex: input.seedHashHex, sources: [entry] };
  }

  private requireLocalSource(): MsFileLocalContentSource {
    if (!this.localSource) throw new MsFileServiceError("msfile_unavailable", "local MSFile 来源不可用");
    return this.localSource;
  }

  private async statLocalEntry(
    source: MsFileLocalContentSource,
    seedHashHex: string,
    signal?: AbortSignal,
  ): Promise<MsFileSourceStat> {
    const entry = await source.stat(seedHashHex, signal);
    return entry ?? { sourceId: MSFILE_LOCAL_SOURCE_ID, sourceKind: "local-bitfs" as const, status: "absent" as const };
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
  ): Promise<MsFileReadResult> {
    assertHash(seedHashHex, "seedHashHex");
    assertHash(contentHashHex, kind === "seed" ? "seedHashHex" : "blockHashHex");
    if (!isValidMsFileSourceId(sourceId)) throw new MsFileServiceError("msfile_not_configured", "MSFile 来源标识不合法");
    await this.ensureReady();
    const source = this.requireLocalSource();
    if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
    const flightKey = `${kind}|${seedHashHex}|${contentHashHex}`;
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

  /* ============== 数据面：connect gateway ============== */

  // Connect 与钱包共用系统仓：stat/Seed/Block 按哈希读取，不按来源隔离。
  // 存量 SDK 传入的 sourceId 不参与路由。显式购买走 bitfs.purchase 独立入口。
  readonly connect = {
    stat: (ctx: MsFileConnectAppContext, input: { seedHashHex: string; signal?: AbortSignal }): Promise<MsFileStatResult> =>
      this.connectCall(ctx, async () => {
        assertHash(input.seedHashHex, "seedHashHex");
        const entry = await this.statLocalEntry(this.requireLocalSource(), input.seedHashHex, input.signal);
        return { seedHashHex: input.seedHashHex, sources: [entry] };
      }),
    readSeed: (ctx: MsFileConnectAppContext, input: { sourceId: string; seedHashHex: string; signal?: AbortSignal }): Promise<MsFileReadResult> =>
      this.connectCall(ctx, () => this.readFromSource(MSFILE_LOCAL_SOURCE_ID, "seed", input.seedHashHex, input.seedHashHex, input.signal)),
    readBlock: (ctx: MsFileConnectAppContext, input: { sourceId: string; seedHashHex: string; blockHashHex: string; signal?: AbortSignal }): Promise<MsFileReadResult> =>
      this.connectCall(ctx, () => this.readFromSource(MSFILE_LOCAL_SOURCE_ID, "block", input.seedHashHex, input.blockHashHex, input.signal)),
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
      this.now(),
    );
    return run();
  }


}

type MsFileGlobalSettingsSnapshotLike = {
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
  updatedAt?: number | null;
};

function readConcurrencyFromRow(row: {
  mediaBlockReadConcurrency?: number;
  globalSeedReadConcurrency?: number;
  globalBlockReadConcurrency?: number;
} | null, network: BsvNetwork): MsFileReadConcurrencySettings {
  const defaults = msFileReadConcurrencyDefaults(network);
  const candidate = {
    mediaBlockReadConcurrency: row?.mediaBlockReadConcurrency ?? defaults.mediaBlockReadConcurrency,
    globalSeedReadConcurrency: row?.globalSeedReadConcurrency ?? defaults.globalSeedReadConcurrency,
    globalBlockReadConcurrency: row?.globalBlockReadConcurrency ?? defaults.globalBlockReadConcurrency,
  };
  return normalizeMsFileReadConcurrencySettings(candidate) ?? { ...defaults };
}

function canonicalSettingsRow(row: import("./storage/msfileRepository.js").MsFileGlobalSettingsSnapshot, network: BsvNetwork): MsFileGlobalSettingsSnapshotLike {
  return {
    ...readConcurrencyFromRow(row, network),
    updatedAt: row.updatedAt,
  };
}

function cloneSellerSettings(settings: Readonly<MsFileSellerSettings>): MsFileSellerSettings {
  return { ...settings, supportedArbiterPublicKeys: [...settings.supportedArbiterPublicKeys] };
}

function cloneSellerFilePrices(prices: Readonly<MsFileSellerFilePrices>): MsFileSellerFilePrices {
  return Object.fromEntries(Object.entries(prices).map(([seedHashHex, price]) => [seedHashHex, { ...price }]));
}

function sellerRuntimeStatus(
  settings: Readonly<MsFileSellerSettings>,
  localSourceAvailable: boolean,
): import("@keymaster/contracts").MsFileSellerRuntimeStatus {
  if (!localSourceAvailable || settings.supportedArbiterPublicKeys.length === 0) return "configuration-error";
  return "ready";
}

function assertReadConcurrencySettings(value: unknown): asserts value is MsFileReadConcurrencySettings {
  void value;
  throw new Error("MSFile read concurrency must be positive integers within the technical limits, with mediaBlockReadConcurrency <= globalBlockReadConcurrency");
}

function assertHash(value: unknown, field: string): void {
  if (!isValidMsFileHashHex(value)) throw new MsFileServiceError("msfile_invalid_hash", `${field} must be 64 lower-case hex chars`);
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

/** 导出尺寸常量便于 proxy 层做 transfer 上限提示。 */
export const MSFILE_READ_SIZE_LIMITS = {
  seed: MSFILE_MAX_SEED_BYTES,
  block: MSFILE_MAX_BLOCK_BYTES,
} as const;

export function createMsFileService(deps: MsFileServiceImplDeps): MsFileServiceImpl {
  return new MsFileServiceImpl(deps);
}
