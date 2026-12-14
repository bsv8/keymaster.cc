import { BITFS_WINDOW_CAPABILITY, type BitfsWindowService } from "./bitfs/windowService.js";
import { MsFilePurchasePanel } from "./MsFilePurchasePanel.js";
import { createLogger, sameWalletSession, traceDev } from "@keymaster/contracts";
import { useMsFileResources } from "./MsFileResourceContext.js";
import { msfileErrorMessage } from "./msfileErrors.js";
// packages/plugin-msfile/src/MsFileHomeFileWidget.tsx
// 首页「通过 Seed 获取文件」模块。
//
// 组件只调用受信任的 `msfile.service`，不接触 K-V、Coordinator、transport 或
// Window executor。文件内容只保存在当前任务的内存引用中；新查询、取消、
// active key / supplier generation 变化和卸载都会释放它以及所有 Blob URL。

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  MsFileGlobalPriceSettings,
  MsFileBitfsDemandSnapshot,
  MsFileReadResult,
  MsFileFileService,
  MsFileServiceStatus,
  MsFileSettingsSnapshot,
  MsFileStatQuotedEntry,
  MsFileStatResult,
  MsFileSupplierConfig,
  MsFileSourceStat,
} from "@keymaster/contracts";
import {
  isValidMsFileHashHex,
  isValidMsFileSupplierPublicKeyHex,
  MSFILE_SERVICE_CAPABILITY,
} from "@keymaster/contracts";
import { useOptionalPluginCapability } from "webloom-framework/react";
import {
  AppLink,
  usePluginI18n,
  useResourceViewSelector,
} from "@keymaster/runtime";
import { Button } from "@keymaster/ui";
import { MsFileMediaPlayer } from "./MsFileMediaPlayer.js";
import {
  assembleMsFileParts,
  extractMsFileReadBytes,
  FileAssemblyError,
  parseSeedBlockPlan,
  parseMsFileUint64,
  readMsFileBlocksWithWorkerPool,
  sanitizeMsFileFilename,
  type FileBlockPlan,
} from "./fileAssembly.js";
import {
  createMsFileIsolatedHtmlBlobUrl,
  decodeMsFileUtf8,
  decideMsFileHomePreview,
  firstMsFileBytes,
  hasMsFilePreviewSignature,
  normalizeMsFileMediaType,
  type MsFileHomePreviewDecision,
  type MsFileHomePreviewKind,
} from "./filePreviewPolicy.js";
import { disposeMsFileMediaSessionNow } from "./msfileMediaResource.js";

const bitfsLog = createLogger("keymaster.bitfs");

const HOME_STATUS_RESOURCE_ID = "msfile.status";
const HOME_LIFECYCLE_RESOURCE_ID = "msfile.home.lifecycle";
const MAX_BROWSER_MEDIA_FILE_SIZE = BigInt(Number.MAX_SAFE_INTEGER);

type HomePhase =
  | "idle"
  | "validating"
  | "stat-loading"
  | "supplier-selection"
  | "preview-decision"
  | "ready-to-download"
  | "seed-reading"
  | "block-reading"
  | "assembling"
  | "preview-ready"
  | "downloading"
  | "download-ready"
  | "failed"
  | "cancelled";

interface HomeStatusResource {
  error?: HomeError;
  status: MsFileServiceStatus;
  globalSettings: MsFileGlobalPriceSettings | null;
  supplierGeneration: number;
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
  globalStatConcurrency: number;
}

type HomeLifecycleResource = import("@keymaster/contracts").VaultLifecycleSnapshot;

interface HomeError {
  code: string;
  message: string;
}

interface HomeProgress {
  verifiedBlocks: number;
  totalBlocks: number;
  verifiedBytes: bigint;
  totalBytes: bigint;
}

type CandidateStat =
  | Extract<MsFileSourceStat, { status: "available" }>
  | Extract<MsFileSourceStat, { status: "quoted" }>;

interface FileSelection {
  sourceId: string;
  supplierName: string;
  stat: CandidateStat;
  fileSizeBytes: bigint;
  mediaType: string;
  filename: string;
  previewDecision: MsFileHomePreviewDecision;
}

interface SupplierStatView {
  entry: MsFileSourceStat;
  supplierName: string;
  selection?: FileSelection;
}

interface PreviewState {
  kind: MsFileHomePreviewKind;
  url?: string;
  text?: string;
}

interface HomeState {
  phase: HomePhase;
  hash: string;
  stats: SupplierStatView[];
  selected?: FileSelection;
  progress?: HomeProgress;
  preview?: PreviewState;
  notice?: string;
  error?: HomeError;
  /** 当前 Seed 对应的已发布需求和经过验签的 BitFS 报价。 */
  bitfsDemand?: MsFileBitfsDemandSnapshot;
  /** 需求发布或报价刷新失败时的中文提示。 */
  bitfsDemandError?: string;
  /** 用户购买/取消失败独立于报价刷新；读取报价成功不代表资金操作成功。 */
  bitfsPurchaseError?: HomeError;
  bitfsPurchaseCompleted?: boolean;
}

interface FetchTask {
  id: number;
  hash: string;
  activeKey: string;
  walletSessionToken?: string;
  supplierGeneration: number;
  controller: AbortController;
  stats: SupplierStatView[];
  selected?: FileSelection;
  plan?: FileBlockPlan;
  parts?: Uint8Array[];
  readPromise?: Promise<void>;
  previewUrl?: string;
  downloadUrl?: string;
  /** 报价轮询定时器；取消查询、切 Key 或卸载时清除。 */
  bitfsDemandPollTimer?: ReturnType<typeof setInterval>;
  /** 防止上一次报价刷新尚未结束时重叠发起新 RPC。 */
  bitfsDemandPollBusy?: boolean;
}

const INITIAL_STATE: HomeState = { phase: "idle", hash: "", stats: [] };

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "name" in error && error.name === "AbortError");
}

function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

function shortHex(value: string): string {
  return `${value.slice(0, 10)}…${value.slice(-6)}`;
}

interface BitfsPriceRange {
  /** 当前报价中的最低完整 Block 价。 */
  min: bigint;
  /** 当前报价中的最高完整 Block 价或单价的 120%。 */
  max: bigint;
  /** 首次出现报价时使用的初始上限。 */
  initial: bigint;
  /** 报价变更标识；只用于保留用户已经选择的上限。 */
  key: string;
}

/** 按施工单计算每个 Seed 的强制下载上限范围，不使用浮点金额。 */
function bitfsPriceRange(quotes: MsFileBitfsDemandSnapshot["quotes"]): BitfsPriceRange | undefined {
  if (quotes.length === 0) return undefined;
  const prices = quotes.map((quote) => BigInt(quote.fullBlockPriceSatoshis));
  const min = prices.reduce((value, price) => price < value ? price : value);
  const quoteMax = prices.reduce((value, price) => price > value ? price : value);
  const key = quotes.map((quote) => `${quote.sessionId}:${quote.fullBlockPriceSatoshis}`).sort().join("|");
  if (quoteMax > min) return { min, max: quoteMax, initial: min + (quoteMax - min) / 5n, key };
  const uint64Max = 0xffffffffffffffffn;
  const cap120Percent = (min * 6n + 4n) / 5n;
  const max = cap120Percent > uint64Max ? uint64Max : cap120Percent;
  return { min, max, initial: max, key };
}

/** 把滑块千分刻度换成整数聪。 */
function bitfsPriceAtSliderTick(range: BitfsPriceRange, tick: number): bigint {
  if (range.max <= range.min) return range.min;
  return range.min + ((range.max - range.min) * BigInt(tick)) / 1_000n;
}

/** 把既有上限映射回滑块千分刻度；报价范围变化不会改写上限本身。 */
function bitfsSliderTickForPrice(range: BitfsPriceRange, price: bigint): number {
  if (range.max <= range.min || price <= range.min) return 0;
  if (price >= range.max) return 1_000;
  return Number(((price - range.min) * 1_000n) / (range.max - range.min));
}

function isBitfsPurchaseActive(purchase: MsFileBitfsDemandSnapshot["purchase"]): boolean {
  return Boolean(purchase && purchase.phase !== "completed" && purchase.phase !== "cancelled" && purchase.phase !== "refunded" && purchase.phase !== "failed" && purchase.phase !== "connection-closed");
}

function safeSupplierName(config: MsFileSupplierConfig | undefined): string {
  if (!config || typeof config.name !== "string") return "Supplier";
  const cleaned = config.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  return cleaned || "Supplier";
}

function formatBytes(bytes: bigint): string {
  if (bytes < 1024n) return `${bytes.toString()} B`;
  if (bytes <= BigInt(Number.MAX_SAFE_INTEGER)) {
    const value = Number(bytes);
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value % 1024 === 0 ? 0 : 1)} KiB`;
    if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(value % (1024 * 1024) === 0 ? 0 : 1)} MiB`;
    return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
  }
  return `${bytes.toString()} B`;
}

function isBusyPhase(phase: HomePhase): boolean {
  return phase === "validating" || phase === "stat-loading" || phase === "preview-decision" ||
    phase === "seed-reading" || phase === "block-reading" || phase === "assembling" || phase === "downloading";
}

function candidateOf(view: SupplierStatView): FileSelection | undefined {
  return view.selection;
}

function quoteFields(entry: Pick<MsFileStatQuotedEntry, "minSeedPriceSatoshis" | "maxSeedPriceSatoshis" | "minFullBlockPriceSatoshis" | "maxFullBlockPriceSatoshis">): readonly string[] {
  return [
    entry.minSeedPriceSatoshis,
    entry.maxSeedPriceSatoshis,
    entry.minFullBlockPriceSatoshis,
    entry.maxFullBlockPriceSatoshis,
  ];
}

/**
 * 把 service 的 Stat 结果转成一次获取快照。供应商返回的元数据不可信，
 * 因此候选的大小、报价、hash 和 MIME 都先做本地结构校验。
 */
function buildStatViews(
  result: MsFileStatResult,
  settings: MsFileSettingsSnapshot | null,
  seedHashHex: string,
): SupplierStatView[] {
  if (!result || result.seedHashHex !== seedHashHex || !Array.isArray(result.sources)) {
    throw new FileAssemblyError("invalid-block-response");
  }
  const supplierByKey = new Map((settings?.suppliers ?? []).map((supplier) => [supplier.supplierPublicKeyHex, supplier]));
  return result.sources.map((entry) => {
    if (!entry || typeof entry.sourceId !== "string") {
      throw new FileAssemblyError("invalid-block-response");
    }
    if (entry.sourceKind === "remote-proxy" && !isValidMsFileSupplierPublicKeyHex(entry.supplierPublicKeyHex)) throw new FileAssemblyError("invalid-block-response");
    const config = entry.sourceKind === "remote-proxy" ? supplierByKey.get(entry.supplierPublicKeyHex) : undefined;
    const supplierName = entry.sourceKind === "local-bitfs" ? "本地文件" : safeSupplierName(config);
    if (entry.status !== "available" && entry.status !== "quoted") {
      if (entry.status === "discovering" && (!Number.isFinite(entry.retryAfterMs) || entry.retryAfterMs < 0)) {
        throw new FileAssemblyError("invalid-block-response");
      }
      if (entry.status === "absent" || entry.status === "network-error" || entry.status === "discovering") {
        return { entry, supplierName };
      }
      throw new FileAssemblyError("invalid-block-response");
    }

    const fileSizeBytes = parseMsFileUint64(entry.fileSizeBytes);
    const previewDecision = decideMsFileHomePreview(entry.mediaType, entry.fileSizeBytes);
    if (previewDecision.reason === "invalid-file-size") throw new FileAssemblyError("invalid-file-size");
    if (entry.status === "quoted") {
      for (const amount of quoteFields(entry)) parseMsFileUint64(amount);
    }
    const selection: FileSelection = {
      sourceId: entry.sourceId,
      supplierName,
      stat: entry,
      fileSizeBytes,
      mediaType: normalizeMsFileMediaType(entry.mediaType),
      filename: sanitizeMsFileFilename(entry.recommendedFilename, seedHashHex),
      previewDecision,
    };
    return { entry, supplierName, selection };
  });
}

function createBlobUrl(parts: readonly Uint8Array[], mediaType: string): string | undefined {
  if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return undefined;
  try {
    return URL.createObjectURL(new Blob(parts as unknown as BlobPart[], { type: mediaType }));
  } catch {
    return undefined;
  }
}

function displayErrorMessage(code: string, t: (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string): string {
  switch (code) {
    case "msfile_invalid_hash": return t("msfile.home.errors.invalidHash", { defaultValue: "Seed Hash 必须是 64 位小写十六进制字符。" });
    case "msfile_not_configured": return t("msfile.home.errors.notConfigured", { defaultValue: "MSFile 尚未完成配置，请先设置全局金额上限并启用供应商。" });
    case "msfile_unavailable": return t("msfile.home.errors.unavailable", { defaultValue: "MSFile 当前不可用，请稍后重试。" });
    case "msfile_supplier_not_found":
    case "msfile_supplier_disabled": return t("msfile.home.errors.supplierChanged", { defaultValue: "所选供应商已变化，请重新查询。" });
    case "msfile_price_limit_exceeded": return t("msfile.home.errors.priceLimit", { defaultValue: "读取金额超过全局上限，请前往 MSFile 设置调整。首页不会临时提高额度。" });
    case "msfile_integrity_error": return t("msfile.home.errors.integrity", { defaultValue: "文件完整性校验失败，已丢弃全部内容。" });
    case "msfile_content_not_found": return t("msfile.home.errors.contentNotFound", { defaultValue: "供应商没有找到请求的内容。" });
    case "msfile_rate_limited": return t("msfile.home.errors.rateLimited", { defaultValue: "供应商暂时限制了请求，请稍后重试。" });
    case "msfile_supplier_error": return t("msfile.home.errors.supplier", { defaultValue: "供应商暂时无法完成请求，请稍后重试。" });
    case "msfile_protocol_error": return t("msfile.home.errors.protocol", { defaultValue: "供应商协议响应无效，文件未被使用。" });
    case "msfile_transport_error": return t("msfile.home.errors.transport", { defaultValue: "供应商暂时不可用，请稍后重试。" });
    case "user_rejected": return t("msfile.home.errors.rejected", { defaultValue: "读取请求未获批准。" });
    case "msfile_download_error": return t("msfile.home.errors.download", { defaultValue: "浏览器无法创建下载文件。" });
    default: return t("msfile.home.errors.default", { defaultValue: "文件获取失败，请重试。" });
  }
}

function messageForPreviewReason(
  selection: FileSelection,
  t: (key: string, values?: Record<string, string | number | boolean | null | undefined>) => string,
): string | undefined {
  const isMedia = selection.previewDecision.kind === "audio" || selection.previewDecision.kind === "video";
  if (isMedia && selection.fileSizeBytes > MAX_BROWSER_MEDIA_FILE_SIZE) {
    return t("msfile.home.download.tooLarge", { defaultValue: "文件过大，当前浏览器不能安全建立原生 byte range，请使用后续流式保存能力。" });
  }
  if (isMedia) {
    return t("msfile.home.media.notSupported", { defaultValue: "媒体由浏览器按需读取；回跳到已释放内容时可能重新读取对应文件块。" });
  }
  if (!selection.previewDecision.canBlobDownload) {
    return t("msfile.home.download.tooLarge", { defaultValue: "超过 256 MiB 的文件需要后续流式下载支持，当前不会读取。" });
  }
  if (selection.previewDecision.reason === "preview-size-limit") {
    return t("msfile.home.preview.tooLarge", { defaultValue: "超过 32 MiB 的文件不会自动预览，请点击下载。" });
  }
  if (selection.previewDecision.reason === "unsupported-media-type") {
    return t("msfile.home.preview.unsupported", { defaultValue: "该文件类型不会自动预览，请点击下载后使用。" });
  }
  return undefined;
}

export function BitfsBuyPage() {
  const trade = useOptionalPluginCapability(BITFS_WINDOW_CAPABILITY);
  return trade ? <MsFileHomeFileWidget trade={trade} /> : null;
}

export function MsFileHomeFileWidget({ initialSeedHash = "", trade }: { initialSeedHash?: string; trade?: BitfsWindowService } = {}) {
  const { t } = usePluginI18n();
  const service = useOptionalPluginCapability(MSFILE_SERVICE_CAPABILITY);
  if (!service) {
    return (
      <section className="msfile-home-file msfile-home-file--unavailable" data-msfile-home-widget="unavailable">
        <h3>{t("msfile.home.title", { defaultValue: "获取文件" })}</h3>
        <p className="msfile-home-file__hint">
          {t("msfile.home.errors.unavailable", { defaultValue: "MSFile 当前不可用，请稍后重试。" })}
        </p>
      </section>
    );
  }
  return <MsFileHomeFileWidgetContent service={service} initialSeedHash={initialSeedHash} trade={trade} />;
}

function MsFileHomeFileWidgetContent({ service, initialSeedHash, trade }: { service: MsFileFileService; initialSeedHash: string; trade?: BitfsWindowService }) {
  const { t } = usePluginI18n();
  const reader = useMsFileResources();
  const vault = useResourceViewSelector<import("@keymaster/contracts").VaultStatus, import("@keymaster/contracts").VaultStatus>(reader, trade ? "bitfs.ui.vault-status" : "msfile.ui.vault-status", [], snapshot => snapshot.data ?? "locked");
  const widgetInstanceId = useId();

  // 状态和配置通过 Resource Store 感知，避免组件直接订阅 service / walletState。
  const statusResource = useResourceViewSelector<HomeStatusResource, HomeStatusResource>(
    reader,
    trade ? "bitfs.status" : HOME_STATUS_RESOURCE_ID,
    [],
    (snapshot) => snapshot.data ?? {
      status: service.status(),
      globalSettings: null,
      supplierGeneration: 0,
      // 资源首载完成前无生效值：零值表示无有效配置，不伪装成某网络缺省；
      // 仅用于首屏占位与重载触发，解锁后 service 读取会立即填入生效值。
      mediaBlockReadConcurrency: 0,
      globalSeedReadConcurrency: 0,
      globalBlockReadConcurrency: 0,
      globalStatConcurrency: 0,
    },
    (a, b) => a.status === b.status && a.supplierGeneration === b.supplierGeneration &&
      a.error?.code === b.error?.code && a.error?.message === b.error?.message &&
      JSON.stringify(a.globalSettings) === JSON.stringify(b.globalSettings) &&
      a.mediaBlockReadConcurrency === b.mediaBlockReadConcurrency &&
      a.globalSeedReadConcurrency === b.globalSeedReadConcurrency &&
      a.globalBlockReadConcurrency === b.globalBlockReadConcurrency &&
      a.globalStatConcurrency === b.globalStatConcurrency,
  );
  const lifecycle = useResourceViewSelector<HomeLifecycleResource, HomeLifecycleResource>(
    reader,
    trade ? "bitfs.lifecycle" : HOME_LIFECYCLE_RESOURCE_ID,
    [],
    (snapshot) => snapshot.data ?? { status: "booting", sessionEpoch: "boot", runGeneration: "boot", vaultLifecycleRevision: 0 },
    (a, b) => sameWalletSession(a, b),
  );

  const [seedHashDraft, setSeedHashDraft] = useState(initialSeedHash);
  const [settingsSnapshot, setSettingsSnapshot] = useState<MsFileSettingsSnapshot | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsError, setSettingsError] = useState<HomeError | null>(null);
  const [state, setState] = useState<HomeState>(INITIAL_STATE);
  const [forcedPriceDraft, setForcedPriceDraft] = useState<{ seedHashHex: string; value: string; dirty: boolean } | null>(null);
  const activeQuotes = state.bitfsDemand?.quotes ?? [];
  const priceRange = bitfsPriceRange(activeQuotes);
  const forcedPriceLimit = priceRange
    ? forcedPriceDraft?.seedHashHex === state.hash ? forcedPriceDraft.value : priceRange.initial.toString(10)
    : null;

  useEffect(() => {
    if (!state.hash || !priceRange) return;
    const savedLimit = state.bitfsDemand?.purchase?.currentMaxFullBlockPriceSatoshis
      ?? state.bitfsDemand?.currentMaxFullBlockPriceSatoshis;
    if (forcedPriceDraft?.seedHashHex === state.hash) {
      if (!forcedPriceDraft.dirty && savedLimit && forcedPriceDraft.value !== savedLimit) {
        setForcedPriceDraft({ seedHashHex: state.hash, value: savedLimit, dirty: false });
      }
      return;
    }
    setForcedPriceDraft({ seedHashHex: state.hash, value: savedLimit ?? priceRange.initial.toString(10), dirty: false });
  }, [forcedPriceDraft, priceRange?.key, state.bitfsDemand?.currentMaxFullBlockPriceSatoshis, state.bitfsDemand?.purchase?.currentMaxFullBlockPriceSatoshis, state.hash]);

  const taskRef = useRef<FetchTask | null>(null);
  const taskSequenceRef = useRef(0);
  const activeKeyRef = useRef<string | undefined>(lifecycle.activePublicKeyHex);
  const walletSessionTokenRef = useRef<string | undefined>(JSON.stringify([lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.walletGeneration]));
  // settings snapshot 是本次读取使用的配置真值；刷新期间切回 status
  // resource 的当前世代，避免 SharedWorker 会话重建后世代归零时被
  // `Math.max` 错误地保留为旧世代。
  const supplierGeneration = settingsLoading || !settingsSnapshot
    ? statusResource.supplierGeneration
    : settingsSnapshot.supplierGeneration;
  const supplierGenerationRef = useRef(supplierGeneration);
  const vaultRef = useRef(vault);
  activeKeyRef.current = lifecycle.activePublicKeyHex;
  walletSessionTokenRef.current = JSON.stringify([lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.walletGeneration]);
  supplierGenerationRef.current = supplierGeneration;
  vaultRef.current = vault;

  const revokeUrl = useCallback((url: string | undefined) => {
    if (!url || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
    try { URL.revokeObjectURL(url); } catch { /* URL 已失效时保持 fail closed */ }
  }, []);

  const releaseTask = useCallback((task: FetchTask) => {
    task.controller.abort();
    if (task.bitfsDemandPollTimer !== undefined) clearInterval(task.bitfsDemandPollTimer);
    task.bitfsDemandPollTimer = undefined;
    if (task.previewUrl && task.previewUrl !== task.downloadUrl) revokeUrl(task.previewUrl);
    revokeUrl(task.downloadUrl);
    task.previewUrl = undefined;
    task.downloadUrl = undefined;
    task.parts = undefined;
    task.plan = undefined;
    task.readPromise = undefined;
  }, [revokeUrl]);

  const disposeTaskMediaSession = useCallback((task: FetchTask) => {
    // task 被 lock、active key/supplier 变化、新查询或卸载淘汰时，不能只
    // 等 React 下一轮 unmount；旧虚拟 URL 必须立即从页面 session registry
    // 删除，避免在这个窗口内返回 503 或继续触发 supplier Read。
    disposeMsFileMediaSessionNow(`${widgetInstanceId}:${String(task.id)}`);
  }, [widgetInstanceId]);

  const abandonTask = useCallback(() => {
    const task = taskRef.current;
    if (task) {
      releaseTask(task);
      disposeTaskMediaSession(task);
    }
    taskRef.current = null;
    taskSequenceRef.current += 1;
  }, [disposeTaskMediaSession, releaseTask]);

  const isCurrent = useCallback((task: FetchTask): boolean => {
    return taskRef.current === task &&
      !task.controller.signal.aborted &&
      task.activeKey === activeKeyRef.current &&
      task.walletSessionToken === walletSessionTokenRef.current &&
      task.supplierGeneration === supplierGenerationRef.current &&
      vaultRef.current === "unlocked";
  }, []);

  useEffect(() => {
    if (vault !== "unlocked" || statusResource.status === "unavailable") {
      setSettingsSnapshot(null);
      setSettingsLoading(false);
      return undefined;
    }
    let cancelled = false;
    setSettingsLoading(true);
    setSettingsError(null);
    void service.getSettingsSnapshot()
      .then((snapshot) => {
        if (cancelled) return;
        setSettingsSnapshot(snapshot);
        setSettingsError(null);
      })
      .catch((cause) => {
        if (cancelled) return;
        const code = errorCodeOf(cause) ?? "msfile_unavailable";
        setSettingsError({ code, message: msfileErrorMessage(cause, code) });
        setSettingsSnapshot(null);
      })
      .finally(() => {
        if (!cancelled) setSettingsLoading(false);
      });
    return () => { cancelled = true; };
  }, [
    service,
    statusResource.status,
    statusResource.supplierGeneration,
    statusResource.mediaBlockReadConcurrency,
    statusResource.globalSeedReadConcurrency,
    statusResource.globalBlockReadConcurrency,
    statusResource.globalStatConcurrency,
    vault,
  ]);

  // active key / supplier generation / lock 是任务栅栏。effect 之外 isCurrent
  // 也同步检查 ref，覆盖 React effect 尚未运行的微小窗口。
  useEffect(() => {
    const task = taskRef.current;
    if (!task) return;
    const invalid = vault !== "unlocked" ||
      !lifecycle.activePublicKeyHex ||
      task.activeKey !== lifecycle.activePublicKeyHex ||
      task.walletSessionToken !== JSON.stringify([lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.walletGeneration]) ||
      task.supplierGeneration !== supplierGeneration ||
      statusResource.status === "unavailable";
    if (!invalid) return;
    const hash = task.hash;
    abandonTask();
    setState({ phase: "cancelled", hash, stats: [] });
  }, [abandonTask, lifecycle.activePublicKeyHex, JSON.stringify([lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.walletGeneration]), statusResource.status, supplierGeneration, vault]);

  useEffect(() => () => abandonTask(), [abandonTask]);

  const configurationState = useMemo<"loading" | "unavailable" | "unconfigured" | "ready">(() => {
    if (vault !== "unlocked") return "unavailable";
    if (statusResource.status === "unavailable" || settingsError) return "unavailable";
    if (settingsLoading || !settingsSnapshot) return "loading";
    if (!settingsSnapshot.globalSettings || !settingsSnapshot.suppliers.some((supplier) => supplier.enabled)) return "unconfigured";
    return "ready";
  }, [settingsError, settingsLoading, settingsSnapshot, statusResource.status, vault]);

  const makeError = useCallback((cause: unknown): HomeError => {
    const code = cause instanceof FileAssemblyError ? "msfile_integrity_error" : errorCodeOf(cause) ?? "msfile_unavailable";
    return { code, message: msfileErrorMessage(cause, displayErrorMessage(code, t)) };
  }, [t]);

  const failTask = useCallback((task: FetchTask, cause: unknown) => {
    if (!isCurrent(task)) return;
    const error = makeError(cause);
    // 终态失败也必须释放已验证文件。尤其是 Blob 已创建但浏览器拒绝
    // `anchor.click()` 时，不能因为 task 仍挂在 ref 上而保留大文件引用。
    releaseTask(task);
    setState((previous) => ({ ...previous, phase: "failed", preview: undefined, progress: undefined, error, notice: undefined }));
  }, [isCurrent, makeError, releaseTask]);

  const createPreview = useCallback((selection: FileSelection, parts: readonly Uint8Array[]): PreviewState | undefined => {
    const firstBytes = firstMsFileBytes(parts);
    if (!hasMsFilePreviewSignature(selection.mediaType, firstBytes)) return undefined;
    switch (selection.previewDecision.kind) {
      case "text": {
        const text = decodeMsFileUtf8(parts);
        return text === undefined ? undefined : { kind: "text", text };
      }
      case "html": {
        const html = decodeMsFileUtf8(parts);
        if (html === undefined) return undefined;
        const url = createMsFileIsolatedHtmlBlobUrl(html);
        return url ? { kind: "html", url } : undefined;
      }
      case "pdf": {
        const url = createBlobUrl(parts, selection.mediaType);
        return url ? { kind: "pdf", url } : undefined;
      }
      case "image": {
        const url = createBlobUrl(parts, selection.mediaType);
        return url ? { kind: selection.previewDecision.kind, url } : undefined;
      }
      default:
        return undefined;
    }
  }, []);

  const readFile = useCallback((task: FetchTask, intent: "preview" | "download"): Promise<void> => {
    if (task.readPromise) return task.readPromise;
    const run = async (): Promise<void> => {
      if (!isCurrent(task) || !task.selected) return;
      const selection = task.selected;
      if (!selection.previewDecision.canBlobDownload) return;
      try {
        setState((previous) => ({
          ...previous,
          phase: "seed-reading",
          error: undefined,
          notice: undefined,
          progress: {
            verifiedBlocks: 0,
            totalBlocks: 0,
            verifiedBytes: 0n,
            totalBytes: selection.fileSizeBytes,
          },
        }));
        const seedResponse = await service.readSeed({
          sourceId: selection.sourceId,
          seedHashHex: task.hash,
          signal: task.controller.signal,
        });
        if (!isCurrent(task)) return;
        const seedBytes = extractMsFileReadBytes(seedResponse, task.hash);
        // 计划只从已验证 Seed 解析有序哈希（含重复位置），不再按 stat 长度推导。
        const plan = parseSeedBlockPlan(seedBytes);
        task.plan = plan;
        if (!isCurrent(task)) return;
        setState((previous) => ({
          ...previous,
          phase: plan.blockCount === 0 ? "assembling" : "block-reading",
          progress: {
            verifiedBlocks: 0,
            totalBlocks: plan.blockCount,
            verifiedBytes: 0n,
            totalBytes: selection.fileSizeBytes,
          },
        }));
        const parts = await readMsFileBlocksWithWorkerPool(
          plan,
          (blockHashHex, signal) => service.readBlock({
            sourceId: selection.sourceId,
            seedHashHex: task.hash,
            blockHashHex,
            signal,
          }),
          {
            signal: task.controller.signal,
            onVerified: ({ verifiedBytes }) => {
              // verifiedBytes 记录本次读取的实际字节数。
              if (!isCurrent(task)) return;
              setState((previous) => {
                if (!isCurrent(task)) return previous;
                const progress = previous.progress ?? {
                  verifiedBlocks: 0,
                  totalBlocks: plan.blockCount,
                  verifiedBytes: 0n,
                  totalBytes: selection.fileSizeBytes,
                };
                return {
                  ...previous,
                  phase: "block-reading",
                  progress: {
                    ...progress,
                    verifiedBlocks: progress.verifiedBlocks + 1,
                    verifiedBytes: progress.verifiedBytes + BigInt(verifiedBytes),
                  },
                };
              });
            },
          },
        );
        if (!isCurrent(task)) return;
        setState((previous) => ({ ...previous, phase: "assembling" }));
        // worker pool 已按键读取各块；这里按计划装配（只校验位置齐备），
        // 实际总字节取拼接和，不再与声明长度比对。
        const assembled = assembleMsFileParts(plan, parts);
        if (!isCurrent(task)) return;
        task.parts = assembled;
        let verifiedBytes = 0n;
        for (const part of assembled) verifiedBytes += BigInt(part.length);
        const finalProgress: HomeProgress = {
          verifiedBlocks: plan.blockCount,
          totalBlocks: plan.blockCount,
          verifiedBytes,
          totalBytes: selection.fileSizeBytes,
        };
        if (intent === "preview") {
          const preview = createPreview(selection, assembled);
          if (!isCurrent(task)) return;
          if (preview) {
            task.previewUrl = preview.url;
            setState((previous) => ({ ...previous, phase: "preview-ready", preview, progress: finalProgress, error: undefined, notice: undefined }));
          } else {
            setState((previous) => ({
              ...previous,
              phase: "download-ready",
              preview: undefined,
              progress: finalProgress,
              notice: t("msfile.home.preview.unconfirmed", { defaultValue: "无法确认浏览器可安全解码该内容，已降级为下载。" }),
              error: undefined,
            }));
          }
        } else {
          setState((previous) => ({ ...previous, phase: "download-ready", progress: finalProgress, error: undefined }));
        }
      } catch (cause) {
        if (!isCurrent(task)) return;
        if (task.controller.signal.aborted || isAbortError(cause)) {
          setState((previous) => ({ ...previous, phase: "cancelled", preview: undefined, progress: undefined, error: undefined }));
        } else {
          failTask(task, cause);
        }
      }
    };
    task.readPromise = run();
    return task.readPromise;
  }, [createPreview, failTask, isCurrent, service, t]);

  const beginSelected = useCallback(async (task: FetchTask, selection: FileSelection): Promise<void> => {
    if (!isCurrent(task)) return;
    task.selected = selection;
    setState((previous) => ({
      ...previous,
      phase: "preview-decision",
      selected: selection,
      preview: undefined,
      progress: undefined,
      error: undefined,
      notice: messageForPreviewReason(selection, t),
    }));
    if (selection.previewDecision.kind === "audio" || selection.previewDecision.kind === "video") {
      // 媒体播放是独立意图：点击播放按钮时才读取 Seed/Block，且不走完整
      // parts[] -> Blob URL 路径。下载按钮仍由 handleDownload 单独处理。
      if (isCurrent(task)) setState((previous) => ({ ...previous, phase: "ready-to-download" }));
      return;
    }
    if (!selection.previewDecision.canBlobDownload || !selection.previewDecision.canAutoPreview) {
      if (isCurrent(task)) setState((previous) => ({ ...previous, phase: "ready-to-download" }));
      return;
    }
    await readFile(task, "preview");
  }, [isCurrent, readFile, t]);

  const startBitfsDemand = useCallback((task: FetchTask, existing?: MsFileBitfsDemandSnapshot, resume = false) => {
    const publishDemand = resume ? trade?.resumeBitfsDownload : trade?.publishBitfsDemand;
    if (!publishDemand) return;
    const applySnapshot = (snapshot: MsFileBitfsDemandSnapshot): boolean => {
      if (snapshot.completedPurchase) {
        const { taskId, localFile } = snapshot.completedPurchase;
        const [local] = buildStatViews({ seedHashHex: task.hash, sources: [localFile] }, settingsSnapshot, task.hash);
        if (local?.selection) {
          if (task.bitfsDemandPollTimer !== undefined) clearInterval(task.bitfsDemandPollTimer);
          task.bitfsDemandPollTimer = undefined;
          const stats = [local, ...task.stats.filter(view => view.entry.sourceKind !== "local-bitfs")];
          task.stats = stats;
          setState(previous => ({
            ...previous, stats, notice: undefined, bitfsDemand: undefined, bitfsDemandError: undefined,
            bitfsPurchaseError: undefined, bitfsPurchaseCompleted: true,
          }));
          traceDev("keymaster.bitfs.buyer-window", "completion.display", () => ({
            seedHashHex: task.hash, taskId, fileSizeBytes: localFile.fileSizeBytes,
          }));
          bitfsLog.contract("keymaster.bitfs:buyer.purchase.completed", () => ({
            seedHashHex: task.hash, taskId, fileSizeBytes: localFile.fileSizeBytes,
          }), { refs: { seedHashHex: task.hash, taskId } });
          void beginSelected(task, local.selection);
          return true;
        }
      }
      setState(previous => ({ ...previous, bitfsDemand: snapshot, bitfsDemandError: undefined }));
      return false;
    };
    const displayAndPoll = (snapshot: MsFileBitfsDemandSnapshot): void => {
      if (!isCurrent(task)) return;
      if (applySnapshot(snapshot)) return;
      const expiresAtMs = snapshot.expiresAtMs ?? Date.now() + 10 * 60 * 1_000;
      let keepPollingAfterDemandExpires = snapshot.downloadReadOnly || snapshot.interrupted || !!snapshot.existingPurchaseSessionId || isBitfsPurchaseActive(snapshot.purchase);
      if (task.bitfsDemandPollTimer !== undefined) clearInterval(task.bitfsDemandPollTimer);
      task.bitfsDemandPollTimer = setInterval(() => {
        if (!isCurrent(task) || (Date.now() >= expiresAtMs && !keepPollingAfterDemandExpires)) {
          if (task.bitfsDemandPollTimer !== undefined) clearInterval(task.bitfsDemandPollTimer);
          task.bitfsDemandPollTimer = undefined;
          if (isCurrent(task)) setState(previous => ({ ...previous, notice: t("msfile.purchase.quoteTimedOut") }));
          return;
        }
        if (task.bitfsDemandPollBusy || !trade?.getBitfsDemand) return;
        task.bitfsDemandPollBusy = true;
        void trade?.getBitfsDemand(task.hash)
          .then((nextSnapshot) => {
            if (isCurrent(task)) {
              keepPollingAfterDemandExpires = nextSnapshot.downloadReadOnly || nextSnapshot.interrupted || !!nextSnapshot.existingPurchaseSessionId || isBitfsPurchaseActive(nextSnapshot.purchase);
              applySnapshot(nextSnapshot);
            }
          })
          .catch((cause) => {
            if (isCurrent(task)) setState((previous) => ({ ...previous, bitfsDemandError: makeError(cause).message }));
          })
          .finally(() => { task.bitfsDemandPollBusy = false; });
      }, 3_000);
    };
    if (existing) {
      displayAndPoll(existing);
      return;
    }
    const publish = async (): Promise<void> => {
      try {
        const initial = await publishDemand(task.hash);
        displayAndPoll(initial);
      } catch (cause) {
        if (!isCurrent(task)) return;
        // 网络 Publish 超时可能表示“结果未知”。读回 Worker 已在发送前保存的
        // message_id；若它仍有效，继续收集回答而不生成第二条公开需求。
        const prepared = await trade?.getBitfsDemand?.(task.hash).catch(() => undefined);
        if (!isCurrent(task)) return;
        if (prepared?.requestMessageId) {
          displayAndPoll(prepared);
          setState((previous) => ({ ...previous, bitfsDemandError: t("msfile.home.bitfs.publishUnknown", { defaultValue: "需求发布结果暂时未知；正在按原需求编号等待报价。" }) }));
        } else {
          setState((previous) => ({ ...previous, bitfsDemandError: makeError(cause).message }));
        }
      }
    };
    void publish();
  }, [beginSelected, isCurrent, makeError, settingsSnapshot, t, trade]);

  const startBitfsPurchase = useCallback(async (sessionId: string) => {
    const task = taskRef.current;
    if (!trade?.startBitfsPurchase || !task || !isCurrent(task)) return;
    setState(previous => ({ ...previous, bitfsPurchaseError: undefined }));
    try {
      const snapshot = await trade?.startBitfsPurchase(task.hash, sessionId, forcedPriceLimit ?? undefined);
      if (isCurrent(task)) setState(previous => previous.bitfsPurchaseCompleted ? previous
        : { ...previous, bitfsDemand: snapshot, bitfsDemandError: undefined });
    } catch (cause) {
      const error = makeError(cause);
      if (isCurrent(task)) setState(previous => ({ ...previous, bitfsPurchaseError: error }));
    }
  }, [forcedPriceLimit, isCurrent, makeError, trade]);

  const submitQuery = useCallback(async () => {
    // 无论新输入是否合法，先取消并释放旧文件，保证“新查询覆盖旧查询”。
    abandonTask();
    setState({ phase: "validating", hash: seedHashDraft, stats: [] });
    const hash = seedHashDraft;
    if (!isValidMsFileHashHex(hash)) {
      setState({
        phase: "failed",
        hash,
        stats: [],
        error: { code: "msfile_invalid_hash", message: t("msfile.home.errors.invalidHash", { defaultValue: "Seed Hash 必须是 64 位小写十六进制字符。" }) },
      });
      return;
    }
    const activeKey = activeKeyRef.current;
    if (vaultRef.current !== "unlocked" || !activeKey) {
      setState({ phase: "failed", hash, stats: [], error: makeError({ code: "msfile_unavailable" }) });
      return;
    }
    if (configurationState === "unavailable") {
      const code = "msfile_unavailable";
      setState({ phase: "failed", hash, stats: [], error: makeError({ code }) });
      return;
    }
    const task: FetchTask = {
      id: ++taskSequenceRef.current,
      hash,
      activeKey,
      walletSessionToken: walletSessionTokenRef.current,
      supplierGeneration: supplierGenerationRef.current,
      controller: new AbortController(),
      stats: [],
    };
    taskRef.current = task;
    setState({ phase: "stat-loading", hash, stats: [] });
    try {
      const [result, existing] = await Promise.all([
        service.stat({ seedHashHex: hash, signal: task.controller.signal }),
        trade?.getBitfsDemand?.(hash),
      ]);
      if (!isCurrent(task)) return;
      const sources = existing?.completedPurchase
        ? [existing.completedPurchase.localFile, ...result.sources.filter(entry => entry.sourceKind !== "local-bitfs")]
        : result.sources;
      const views = buildStatViews({ ...result, sources }, settingsSnapshot, hash);
      task.stats = views;
      const localAbsent = sources.some((entry) => entry.sourceKind === "local-bitfs" && entry.status === "absent");
      const localAvailable = sources.some((entry) => entry.sourceKind === "local-bitfs" && entry.status === "available");
      if (!localAvailable && existing && (existing.existingPurchaseSessionId || existing.downloadReadOnly || existing.interrupted)) {
        setState({ phase: "supplier-selection", hash, stats: views, bitfsDemand: existing });
        startBitfsDemand(task, existing);
        return;
      }
      if (localAbsent && trade) startBitfsDemand(task);
      const candidates = views.map(candidateOf).filter((candidate): candidate is FileSelection => Boolean(candidate));
      if (candidates.length === 0) {
        setState({
          phase: "supplier-selection",
          hash,
          stats: views,
          notice: localAbsent && trade
            ? t("msfile.home.bitfs.waiting", { defaultValue: "本地没有该文件，已发布 BitFS 需求；正在等待卖家报价。" })
            : t("msfile.home.noCandidate", { defaultValue: "当前没有供应商可以提供这个文件。" }),
        });
        return;
      }
      if (candidates.length === 1) {
        // 唯一候选会立即进入读取流程，但 Stat 结果仍要先写入状态，
        // 这样用户可以看到真实的供应商状态，而不是只看到文件预览。
        setState((previous) => ({ ...previous, stats: views }));
        await beginSelected(task, candidates[0]!);
      } else {
        setState({
          phase: "supplier-selection",
          hash,
          stats: views,
          notice: t("msfile.home.chooseSupplier", { defaultValue: "请选择一个供应商；Seed 与所有 Block 将固定使用同一供应商。" }),
        });
      }
    } catch (cause) {
      if (!isCurrent(task)) return;
      if (task.controller.signal.aborted || isAbortError(cause)) {
        setState({ phase: "cancelled", hash, stats: [] });
      } else {
        failTask(task, cause);
      }
    }
  }, [abandonTask, beginSelected, configurationState, failTask, isCurrent, makeError, seedHashDraft, service, settingsSnapshot, startBitfsDemand, t, trade]);

  const selectSupplier = useCallback((sourceId: string) => {
    const task = taskRef.current;
    if (!task || !isCurrent(task)) return;
    const selection = task.stats.find((view) => view.entry.sourceId === sourceId)?.selection;
    if (!selection) return;
    void beginSelected(task, selection);
  }, [beginSelected, isCurrent]);

  const createDownloadUrl = useCallback((task: FetchTask): string | undefined => {
    if (task.downloadUrl) return task.downloadUrl;
    if (!task.selected || !task.parts) return undefined;
    const url = createBlobUrl(task.parts, task.selected.mediaType);
    if (url) task.downloadUrl = url;
    return url;
  }, []);

  const triggerDownload = useCallback((task: FetchTask): boolean => {
    if (!isCurrent(task) || !task.selected || !task.parts || typeof document === "undefined") return false;
    const url = createDownloadUrl(task);
    if (!url) return false;
    try {
      const anchor = document.createElement("a");
      anchor.href = url;
      // 本地 Blob 下载使用浏览器的 download 属性；没有伪造 HTTP header。
      anchor.download = task.selected.filename;
      anchor.click();
      return true;
    } catch {
      return false;
    }
  }, [createDownloadUrl, isCurrent]);

  const handleDownload = useCallback(() => {
    const task = taskRef.current;
    if (!task || !isCurrent(task) || !task.selected) return;
    if (!task.selected.previewDecision.canBlobDownload) {
      setState((previous) => ({ ...previous, phase: "ready-to-download", notice: t("msfile.home.download.tooLarge", { defaultValue: "超过 256 MiB 的文件需要后续流式下载支持，当前不会读取。" }) }));
      return;
    }
    if (task.parts) {
      if (!triggerDownload(task)) {
        failTask(task, { code: "msfile_download_error" });
      }
      return;
    }
    setState((previous) => ({ ...previous, phase: "downloading", error: undefined }));
    void readFile(task, "download").then(() => {
      if (!isCurrent(task) || !task.parts) return;
      if (!triggerDownload(task)) {
        failTask(task, { code: "msfile_download_error" });
      }
    });
  }, [failTask, isCurrent, readFile, t, triggerDownload]);

  const handlePreviewDecodeError = useCallback(() => {
    const task = taskRef.current;
    if (!task || !isCurrent(task)) return;
    if (task.previewUrl && task.previewUrl !== task.downloadUrl) revokeUrl(task.previewUrl);
    task.previewUrl = undefined;
    setState((previous) => ({
      ...previous,
      phase: "download-ready",
      preview: undefined,
      notice: t("msfile.home.preview.unconfirmed", { defaultValue: "浏览器无法确认该内容可安全解码，已降级为下载。" }),
    }));
  }, [isCurrent, revokeUrl, t]);

  const cancel = useCallback(() => {
    const task = taskRef.current;
    const hash = task?.hash ?? state.hash;
    if (task && trade?.cancelBitfsDemand) {
      void trade?.cancelBitfsDemand(task.hash).catch(() => undefined);
    }
    abandonTask();
    setState({ phase: "cancelled", hash, stats: [] });
  }, [abandonTask, state.hash, trade]);

  const hasEnabledSupplier = settingsSnapshot?.suppliers.some((supplier) => supplier.enabled) ?? false;
  const busy = isBusyPhase(state.phase);
  const canSubmit = vault === "unlocked" && Boolean(lifecycle.activePublicKeyHex);
  const mediaTaskId = taskRef.current?.id;
  const mediaTaskToken = mediaTaskId === undefined ? undefined : `${widgetInstanceId}:${String(mediaTaskId)}`;
  const hasTaskResult = Boolean(taskRef.current) && state.phase !== "failed" && state.phase !== "cancelled";
  const candidateCount = state.stats.filter((view) => Boolean(view.selection)).length;
  const hasRetryableStat = state.stats.some((view) => view.entry.status === "discovering" || view.entry.status === "network-error");
  const fileSummary = state.selected ?? state.stats.find(view => view.selection)?.selection;
  const summaryQuote = state.bitfsDemand?.quotes[0];
  const localResult = state.stats.find(view => view.entry.sourceKind === "local-bitfs")?.entry;


  return (
    <section className="msfile-home-file" aria-labelledby="msfile-home-file-title">
      <header className="msfile-home-file__header">
        <div>
          <h3 id="msfile-home-file-title">{trade ? t("bitfs.buy.title", { defaultValue: "Buy a file" }) : t("msfile.home.title", { defaultValue: "获取文件" })}</h3>
          <p>{trade ? t("bitfs.buy.description", { defaultValue: "Find sellers by Seed hash and compare signed quotes." }) : t("msfile.home.description", { defaultValue: "Read a file from the wallet or a configured supplier." })}</p>
        </div>
        {hasTaskResult ? <Button variant="ghost" size="sm" onClick={cancel}>{t("msfile.home.cancel", { defaultValue: "取消" })}</Button> : null}
      </header>

      <form className="msfile-home-file__form" onSubmit={(event) => { event.preventDefault(); void submitQuery(); }}>
        <label htmlFor="msfile-home-seed-hash" className="msfile-home-file__label">
          {t("msfile.home.seedHash.label", { defaultValue: "Seed Hash" })}
        </label>
        <div className="msfile-home-file__input-row">
          <input
            id="msfile-home-seed-hash"
            className="msfile-home-file__input"
            value={seedHashDraft}
            onChange={(event) => setSeedHashDraft(event.target.value)}
            aria-describedby="msfile-home-seed-hash-hint"
            aria-invalid={state.error?.code === "msfile_invalid_hash"}
            autoComplete="off"
            spellCheck={false}
            inputMode="text"
          />
          <Button type="submit" disabled={!canSubmit}>{busy ? t("msfile.home.querying", { defaultValue: "处理中…" }) : t("msfile.home.fetch", { defaultValue: "查询文件" })}</Button>
        </div>
        <p id="msfile-home-seed-hash-hint" className="msfile-home-file__hint">
          {t("msfile.home.seedHash.hint", { defaultValue: "只接受 64 位小写 hex；不会自动修改输入。" })}
        </p>
      </form>

      {configurationState === "loading" ? (
        <p className="msfile-home-file__notice">{t("msfile.home.config.loading", { defaultValue: "正在读取 MSFile 配置…" })}</p>
      ) : null}
      {configurationState === "unavailable" ? (
        <div className="msfile-home-file__notice" role="status">
          <p>{t("msfile.home.config.unavailable", { defaultValue: "MSFile 当前不可用，请稍后重试。" })}</p>
          {settingsError || statusResource.error ? (
            <p>{(settingsError ?? statusResource.error)!.message} · <code>{(settingsError ?? statusResource.error)!.code}</code></p>
          ) : null}
          <AppLink to="/settings/msfile">{t("msfile.home.settings", { defaultValue: "打开本地文件设置" })}</AppLink>
        </div>
      ) : null}
      {configurationState === "unconfigured" ? (
        <div className="msfile-home-file__notice" role="status">
          <p>{hasEnabledSupplier
            ? t("msfile.home.config.priceMissing", { defaultValue: "请先保存全局 Seed/Block 金额上限。" })
            : t("msfile.home.config.supplierMissing", { defaultValue: "请先启用至少一个供应商。" })}</p>
          {trade && <p>{t("msfile.home.config.bitfsIndependent", { defaultValue: "BitFS 需求广播不依赖普通 MSFile 供应商；本地缺失时仍可收集 BitFS 报价。" })}</p>}
          <AppLink to="/settings/msfile">{t("msfile.home.settings", { defaultValue: "打开本地文件设置" })}</AppLink>
        </div>
      ) : null}

      {state.error ? (
        <p className="msfile-home-file__error" role="alert">
          {state.error.message} <span className="msfile-home-file__diagnostic">{t("msfile.home.diagnostic", { defaultValue: "诊断代码" })}: <code>{state.error.code}</code></span>
        </p>
      ) : null}
      {state.bitfsPurchaseCompleted ? <p className="msfile-home-file__notice" role="status">{t("msfile.home.bitfs.purchaseCompleted")}</p> : null}
      {state.notice ? <p className="msfile-home-file__notice" role="status">{state.bitfsDemand?.existingPurchaseSessionId || state.bitfsDemand?.purchase ? t("msfile.purchase.taskCreated") : state.bitfsDemand?.quotes.length ? t("msfile.purchase.quotesReceived") : state.notice}</p> : null}

      {state.bitfsDemand || fileSummary ? (
        <section className="msfile-file-summary" aria-label={t("msfile.purchase.summary")}>
          <header className="msfile-section-heading"><div><span className="msfile-file-summary__eyebrow">{t("msfile.purchase.file")}</span><h3>{summaryQuote?.recommendedFilename ?? fileSummary?.filename ?? t("msfile.purchase.searching")}</h3></div><AppLink to="/bitfs/purchases">{t("msfile.purchase.history")}</AppLink></header>
          <dl><div><dt>{t("msfile.purchase.size")}</dt><dd>{summaryQuote ? formatBytes(BigInt(summaryQuote.fileSizeBytes)) : fileSummary ? formatBytes(fileSummary.fileSizeBytes) : t("msfile.purchase.unknown")}</dd></div><div><dt>{t("msfile.purchase.blocks")}</dt><dd>{summaryQuote ? String((BigInt(summaryQuote.fileSizeBytes) + 262143n) / 262144n) : fileSummary ? String((fileSummary.fileSizeBytes + 262143n) / 262144n) : t("msfile.purchase.unknown")}</dd></div><div><dt>{t("msfile.purchase.localStatus")}</dt><dd>{localResult?.status === "available" ? t("msfile.purchase.available") : !localResult ? t("msfile.purchase.notChecked") : localResult.status === "discovering" ? t("msfile.purchase.checking") : t("msfile.purchase.noCompleteFile")}</dd></div></dl>
          <details><summary>{t("msfile.purchase.identifier")}</summary><code>{state.hash}</code></details>
        </section>
      ) : null}
      {state.bitfsDemandError ? <p role="status" className="msfile-home-file__error">{state.bitfsDemandError}</p> : null}
      {state.bitfsDemand?.downloadReadOnly ? <p className="msfile-home-file__notice">
        {t("msfile.purchase.otherTab")}      </p> : null}
      {state.bitfsDemand?.interrupted ? <div className="msfile-home-file__notice">
        <p>{t("msfile.purchase.stopped")}</p>
        {trade?.resumeBitfsDownload ? <button type="button" onClick={() => {
          const task = taskRef.current;
          if (task && isCurrent(task)) startBitfsDemand(task, undefined, true);
        }}>{t("msfile.purchase.continue")}</button> : null}
      </div> : null}
      {state.bitfsDemand && !state.bitfsDemand.downloadReadOnly && !state.bitfsDemand.interrupted && priceRange && forcedPriceLimit !== null ? (
        <section className="msfile-price-filter" aria-label={t("msfile.purchase.priceFilter")}>
          <label htmlFor="msfile-home-bitfs-price-limit">{t("msfile.purchase.priceLimit")} <strong>{forcedPriceLimit} sats</strong></label>
          <input id="msfile-home-bitfs-price-limit" aria-label={t("msfile.purchase.filePriceLimit")} type="range" min={0} max={1000} step={1}
            value={bitfsSliderTickForPrice(priceRange, BigInt(forcedPriceLimit))}
            onChange={event => setForcedPriceDraft({ seedHashHex: state.hash, value: bitfsPriceAtSliderTick(priceRange, Number(event.target.value)).toString(), dirty: true })} />
          <span>{priceRange.min.toString()}–{priceRange.max.toString()} {t("msfile.purchase.priceUnit")}</span>
          <p>{t("msfile.purchase.priceHint")}</p>
        </section>
      ) : null}
      {state.bitfsPurchaseError ? <p className="msfile-home-file__error" role="alert">{state.bitfsPurchaseError.message} <span className="msfile-home-file__diagnostic">{t("msfile.home.diagnostic")}: <code>{state.bitfsPurchaseError.code}</code></span></p> : null}
      {trade && state.bitfsDemand ? <MsFilePurchasePanel key={JSON.stringify([state.hash, lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.activePublicKeyHex])}
        service={trade} demand={state.bitfsDemand} maximumPrice={forcedPriceLimit} onPurchase={startBitfsPurchase} /> : null}

      {state.stats.length > 0 ? (
        <details className="msfile-home-file__suppliers" open={state.phase === "supplier-selection" && candidateCount > 1}>
          <summary>{t("msfile.home.suppliers", { defaultValue: "文件来源与查询状态" })}</summary>
          <ul>
            {state.stats.map((view) => (
              <li key={view.entry.sourceId} className={view.selection ? "is-candidate" : ""}>
                <div className="msfile-home-file__supplier-head">
                  <strong>{view.entry.sourceKind === "local-bitfs" ? t("msfile.purchase.localFile") : view.supplierName}</strong>
                  <code title={view.entry.sourceId}>{view.entry.sourceKind === "local-bitfs" ? "local" : shortHex(view.entry.supplierPublicKeyHex)}</code>
                  <span className={`msfile-home-file__status msfile-home-file__status--${view.entry.status}`}>
                    {view.entry.status === "available" ? t("msfile.home.status.available", { defaultValue: "可获取" })
                      : view.entry.status === "quoted" ? t("msfile.home.status.quoted", { defaultValue: "有报价" })
                        : view.entry.status === "absent" ? t("msfile.home.status.absent", { defaultValue: "没有文件" })
                          : view.entry.status === "discovering" ? t("msfile.home.status.discovering", { defaultValue: "发现中" })
                            : t("msfile.home.status.networkError", { defaultValue: "暂时不可用" })}
                  </span>
                </div>
                {view.selection ? (
                  <>
                    <dl className="msfile-home-file__metadata">
                      <div><dt>{t("msfile.home.fileName", { defaultValue: "文件名" })}</dt><dd>{view.selection.filename}</dd></div>
                      <div><dt>{t("msfile.home.fileSize", { defaultValue: "文件大小" })}</dt><dd>{formatBytes(view.selection.fileSizeBytes)}</dd></div>
                      <div><dt>{t("msfile.home.mediaType", { defaultValue: "媒体类型" })}</dt><dd><code>{view.selection.mediaType || "(unknown)"}</code></dd></div>
                    </dl>
                    {view.entry.status === "quoted" ? (
                      <p className="msfile-home-file__quote">
                        {t("msfile.home.quote", { defaultValue: "报价" })}: Seed {view.entry.minSeedPriceSatoshis}–{view.entry.maxSeedPriceSatoshis} sats · Block {view.entry.minFullBlockPriceSatoshis}–{view.entry.maxFullBlockPriceSatoshis} sats
                      </p>
                    ) : null}
                    {candidateCount > 1 && state.phase === "supplier-selection" ? (
                      <Button size="sm" onClick={() => selectSupplier(view.entry.sourceId)}>
                        {t("msfile.home.selectSupplier", { defaultValue: "选择此供应商" })}
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <p className="msfile-home-file__supplier-detail">
                    {view.entry.status === "discovering"
                      ? <>{t("msfile.home.discoveringDetail", { defaultValue: "供应商正在发现该 Seed，可稍后重试。" })} {t("msfile.home.discoveringRetry", { defaultValue: "可重试状态：约 {{ms}} ms 后重试。", ms: view.entry.retryAfterMs })}</>
                      : view.entry.status === "network-error"
                        ? t("msfile.home.networkDetail", { defaultValue: "供应商暂时不可用；这不是 absent。" })
                          : t("msfile.home.absentDetail", { defaultValue: "该供应商没有此文件。" })}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {state.selected ? (
        <section className="msfile-home-file__selected" aria-label={t("msfile.home.selectedFile", { defaultValue: "已选择文件" })}>
          <div className="msfile-home-file__selected-head">
            <strong>{t("msfile.purchase.preview")}</strong>
            <span>{state.selected.filename} · {state.selected.supplierName}</span>
          </div>
          {(state.selected.previewDecision.kind === "audio" || state.selected.previewDecision.kind === "video") &&
          mediaTaskToken !== undefined &&
          state.selected.fileSizeBytes > 0n &&
          state.selected.fileSizeBytes <= MAX_BROWSER_MEDIA_FILE_SIZE &&
          state.phase !== "failed" && state.phase !== "cancelled" &&
          // 媒体 Session 需要完整生效并发：设置快照缺席时不猜测缺省，不建 Session。
          settingsSnapshot ? (
            <MsFileMediaPlayer
              key={`${state.hash}:${state.selected.sourceId}`}
              seedHashHex={state.hash}
              sourceId={state.selected.sourceId}
              fileSizeBytes={state.selected.fileSizeBytes}
              declaredMediaType={state.selected.mediaType}
              filename={state.selected.filename}
              kind={state.selected.previewDecision.kind}
              taskToken={mediaTaskToken}
              mediaBlockReadConcurrency={settingsSnapshot.mediaBlockReadConcurrency}
              globalSeedReadConcurrency={settingsSnapshot.globalSeedReadConcurrency}
              globalBlockReadConcurrency={settingsSnapshot.globalBlockReadConcurrency}
              globalStatConcurrency={settingsSnapshot.globalStatConcurrency}
              canBlobDownload={state.selected.previewDecision.canBlobDownload}
              onDownload={handleDownload}
              t={t}
            />
          ) : null}
          {state.progress && (state.phase === "seed-reading" || state.phase === "block-reading" || state.phase === "assembling" || state.phase === "preview-ready" || state.phase === "download-ready") ? (
            <div className="msfile-home-file__progress" aria-live="polite">
              <span>{t("msfile.home.progress.blocks", { defaultValue: "已读取 Block：{{done}} / {{total}}", done: state.progress.verifiedBlocks, total: state.progress.totalBlocks })}</span>
              <span>{t("msfile.home.progress.bytes", { defaultValue: "已读取字节：{{done}}（卖家声明：{{total}}）", done: formatBytes(state.progress.verifiedBytes), total: formatBytes(state.progress.totalBytes) })}</span>
            </div>
          ) : null}

          {state.preview?.kind === "text" ? (
            <pre className="msfile-home-file__text-preview" aria-label={t("msfile.home.preview.text", { defaultValue: "文本预览" })}>{state.preview.text}</pre>
          ) : null}
          {state.preview?.kind === "html" && state.preview.url ? (
            <div className="msfile-home-file__html-preview">
              <p className="msfile-home-file__safe-notice">{t("msfile.home.preview.htmlSafe", { defaultValue: "安全静态预览：脚本、网络、表单和导航已禁用。" })}</p>
              <iframe
                title={t("msfile.home.preview.htmlTitle", { defaultValue: "HTML 安全静态预览" })}
                src={state.preview.url}
                sandbox=""
                referrerPolicy="no-referrer"
              />
            </div>
          ) : null}
          {state.preview?.kind === "pdf" && state.preview.url ? (
            <iframe
              className="msfile-home-file__pdf-preview"
              title={t("msfile.home.preview.pdfTitle", { defaultValue: "PDF 预览" })}
              src={state.preview.url}
              sandbox=""
              referrerPolicy="no-referrer"
            />
          ) : null}
          {state.preview?.kind === "image" && state.preview.url ? (
            <img className="msfile-home-file__image-preview" src={state.preview.url} alt={state.selected.filename} onError={handlePreviewDecodeError} />
          ) : null}
          {(state.phase === "ready-to-download" || state.phase === "download-ready" || state.phase === "preview-ready") &&
          (state.selected.previewDecision.kind !== "audio" && state.selected.previewDecision.kind !== "video" ||
            state.selected.fileSizeBytes > MAX_BROWSER_MEDIA_FILE_SIZE) ? (
            <div className="msfile-home-file__actions">
              {state.selected.previewDecision.canBlobDownload ? (
                <Button onClick={handleDownload}>{t("msfile.home.download", { defaultValue: "下载" })}</Button>
              ) : null}
              {state.phase === "ready-to-download" && !state.selected.previewDecision.canBlobDownload ? (
                <p className="msfile-home-file__hint">{t("msfile.home.download.tooLarge", { defaultValue: "超过 256 MiB 的文件需要后续流式下载支持，当前不会读取。" })}</p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {state.phase === "cancelled" ? <p className="msfile-home-file__hint" role="status">{t("msfile.home.cancelled", { defaultValue: "文件获取已取消。" })}</p> : null}
      {state.hash && (state.phase === "failed" || (state.phase === "supplier-selection" && candidateCount === 0 && hasRetryableStat)) ? (
        <Button variant="secondary" onClick={() => void submitQuery()}>{t("msfile.home.retry", { defaultValue: "重试" })}</Button>
      ) : null}
    </section>
  );
}
