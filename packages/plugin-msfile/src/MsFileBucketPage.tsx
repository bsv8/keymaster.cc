import { BITFS_WINDOW_CAPABILITY, MSFILE_LOCAL_SOURCE_ID, normalizeMsFileSatoshiAmount, sameWalletSession } from "@keymaster/contracts";
import type { BitfsWindowService, MsFileFileEntry, MsFileLocationEntry, MsFileSourceOption, MsFileSourceType } from "@keymaster/contracts";
import { disposeMsFileMediaSessionNow } from "./msfileMediaResource.js";
import { MsFileMediaPlayer } from "./MsFileMediaPlayer.js";
import { MsFileHomeFileWidget } from "./MsFileHomeFileWidget.js";
import type { FileStatus } from "./msfile/public/fileStatus.js";
import { useMsFileResources } from "./MsFileResourceContext.js";
// packages/plugin-msfile/src/MsFileBucketPage.tsx
// 本浏览器文件页面：上半部分以页签切换「直接上传」与「通过种子获取」，
// 下半部分平铺管理共享系统仓文件（按 Seed Hash 定位，无目录/路径）。
// 两页签保持挂载，切换不中断任一边的进行中操作；不提供文件区切换。
//
// 边界：
//   - 组件通过桶服务和本地媒体资源读取，不接触 Coordinator、Provider 或
//     浏览器持久化；列表与搜索全部走服务端分页，不全量加载文件记录；
//   - 上传/读取都使用可取消的 AbortController；锁、切 Key、卸载会终止
//     在途任务并释放 Blob URL；
//   - 白名单音视频按 Range 读取，其他预览和下载保留整文件大小限制。

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import type { MsFileSeedMeta, MsFileSeedStoreProgress } from "./msfile/public/types.js";
import { isMsFileSeedStoreError } from "./storage/msfileSeedStore.js";
import {
  MSFILE_BUCKET_SERVICE_CAPABILITY,
  createBrowserMsFileSeedSource,
  type MsFileBucketInfo,
  type MsFileBucketService,
} from "./msfileBucketService.js";
import { useOptionalPluginCapability } from "webloom-framework/react";
import { usePluginI18n, useResourceViewSelector } from "@keymaster/runtime";
import { Button, EmptyState, Modal, TextInput } from "@keymaster/ui";
import { Download, Eye, File as FileIcon, Tag } from "lucide-react";
import {
  createMsFileIsolatedHtmlBlobUrl,
  decodeMsFileUtf8,
  decideMsFileHomePreview,
  firstMsFileBytes,
  hasMsFilePreviewSignature,
  isMsFileHomePreviewMime,
  type MsFileHomePreviewKind,
} from "./filePreviewPolicy.js";

const BUCKET_LIFECYCLE_RESOURCE_ID = "msfile.home.lifecycle";
const PROGRESS_THROTTLE_MS = 120;
const DOWNLOAD_URL_REVOKE_MS = 60_000;
const PAGE_LIMIT = 100;
const ROW_HEIGHT = 38;
const VIEWPORT_HEIGHT = 456;

type BucketLifecycleResource = import("@keymaster/contracts").VaultLifecycleSnapshot;

interface BucketError {
  code: string;
  message: string;
}

type ListPhase = "idle" | "loading" | "ready" | "failed";
type UploadPhase = "idle" | "reading" | "uploading" | "done" | "failed" | "cancelled";
type BusyAction = "preview" | "download" | "verify" | "edit";

interface UploadFailure {
  fileName: string;
  message: string;
}

interface UploadState {
  phase: UploadPhase;
  total: number;
  completed: number;
  currentName?: string;
  currentPhase?: "hashing" | "storing";
  progress?: MsFileSeedStoreProgress;
  failures: UploadFailure[];
}

interface PreviewState {
  seedHashHex: string;
  kind: MsFileHomePreviewKind;
  url?: string;
  text?: string;
  media?: {
    taskToken: string;
    fileSizeBytes: bigint;
    filename: string;
    declaredMediaType: string;
    settings: Pick<FileStatus, "mediaBlockReadConcurrency" | "globalSeedReadConcurrency" | "globalBlockReadConcurrency">;
  };
}

interface BusyState {
  action: BusyAction;
  key: string;
  progress?: MsFileSeedStoreProgress;
}

interface PendingUpload {
  file: File;
  fileName: string;
}

const INITIAL_UPLOAD_STATE: UploadState = { phase: "idle", total: 0, completed: 0, failures: [] };

function readFileEntry(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readDirectoryEntries(directory: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = directory.createReader();
  const entries: FileSystemEntry[] = [];
  return new Promise((resolve, reject) => {
    const readBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(entries);
          return;
        }
        entries.push(...batch);
        readBatch();
      }, reject);
    };
    readBatch();
  });
}

async function collectEntryFiles(entry: FileSystemEntry, out: Array<{ file: File; fileName: string }>): Promise<void> {
  if (entry.isFile) {
    const file = await readFileEntry(entry as FileSystemFileEntry);
    // 文件夹只取各文件自身名称，不保留相对层级。
    out.push({ file, fileName: file.name });
    return;
  }
  if (!entry.isDirectory) return;
  const children = await readDirectoryEntries(entry as FileSystemDirectoryEntry);
  for (const child of children) await collectEntryFiles(child, out);
}

/** 拖入文件/文件夹只取各文件自身名称。 */
async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<Array<{ file: File; fileName: string }>> {
  const entries: FileSystemEntry[] = [];
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== "file") continue;
    const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    return Array.from(dataTransfer.files).map((file) => ({ file, fileName: file.name }));
  }
  const files: Array<{ file: File; fileName: string }> = [];
  for (const entry of entries) await collectEntryFiles(entry, files);
  return files;
}

/** 搜索行自带的独立售价（仓引擎按行附加）；契约字段合入前保持可选读取。 */
function sellerPriceOf(entry: MsFileFileEntry): { seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | undefined {
  const priced = entry as MsFileFileEntry & { sellerSeedPriceSatoshis?: string; sellerFullBlockPriceSatoshis?: string };
  return priced.sellerSeedPriceSatoshis !== undefined && priced.sellerFullBlockPriceSatoshis !== undefined
    ? { seedPriceSatoshis: priced.sellerSeedPriceSatoshis, fullBlockPriceSatoshis: priced.sellerFullBlockPriceSatoshis }
    : undefined;
}

function shortHex(value: string): string {
  return value.length <= 20 ? value : `${value.slice(0, 10)}…${value.slice(-6)}`;
}

function formatBytes(value: string): string {
  const bytes = BigInt(value);
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let index = 0;
  let divisor = 1n;
  while (index < units.length - 1 && bytes >= divisor * 1024n) {
    divisor *= 1024n;
    index += 1;
  }
  if (index === 0) return `${bytes} B`;
  const tenths = (bytes * 10n) / divisor;
  return `${tenths / 10n}.${tenths % 10n} ${units[index]}`;
}

/** 尺寸过滤使用 MiB 输入；返回仓搜索用的字节下界（含）/上界（不含）十进制字符串。 */
function sizeBounds(minSizeMiB: string, maxSizeMiB: string): { minSizeBytes?: string; maxSizeBytes?: string } {
  const parse = (value: string): number | null => {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    const bytes = numeric * 1024 * 1024;
    return bytes <= Number.MAX_SAFE_INTEGER ? bytes : null;
  };
  const min = parse(minSizeMiB);
  const max = parse(maxSizeMiB);
  return {
    // 「大于」为严格大于：下界（含）取 floor+1；
    ...(min === null ? {} : { minSizeBytes: String(Math.floor(min) + 1) }),
    // 「小于」为严格小于：上界（不含）取 ceil。
    ...(max === null ? {} : { maxSizeBytes: String(Math.ceil(max)) }),
  };
}

function isCancellation(cause: unknown): boolean {
  return (isMsFileSeedStoreError(cause) && cause.code === "cancelled")
    || (cause instanceof DOMException && cause.name === "AbortError");
}

function metaOf(entry: MsFileFileEntry): MsFileSeedMeta {
  return {
    seedHashHex: entry.seedHashHex,
    fileName: entry.fileName,
    description: entry.description,
    mediaType: entry.mediaType,
    fileSizeBytes: entry.fileSizeBytes,
    blockCount: entry.blockCount,
    seedSizeBytes: entry.seedSizeBytes,
    storedAt: entry.storedAt,
    sourceType: entry.sourceType,
    sourcePublicKeyHex: entry.sourcePublicKeyHex,
    createdAt: entry.createdAt,
  };
}

/** 只渲染可视区与少量缓冲行，渲染量与已加载行数无关。 */
function WindowedRows({ files, renderRow }: { files: MsFileFileEntry[]; renderRow: (file: MsFileFileEntry) => React.ReactNode }) {
  const [scrollTop, setScrollTop] = useState(0);
  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 6);
  const count = Math.ceil(VIEWPORT_HEIGHT / ROW_HEIGHT) + 12;
  const visible = files.slice(start, start + count);
  return (
    <div
      className="msfile-bucket__tree-scroll"
      style={{ height: VIEWPORT_HEIGHT }}
      data-msfile-bucket="tree-scroll"
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <div className="msfile-bucket__tree-spacer" style={{ height: files.length * ROW_HEIGHT }}>
        {visible.map((file, index) => (
          <div
            key={file.seedHashHex}
            className="msfile-bucket__tree-row-slot"
            style={{ top: (start + index) * ROW_HEIGHT, height: ROW_HEIGHT }}
          >
            {renderRow(file)}
          </div>
        ))}
      </div>
    </div>
  );
}

function BucketPageUnavailable() {
  const { t } = usePluginI18n();
  return (
    <section className="msfile-bucket msfile-bucket--unavailable" data-msfile-bucket="unavailable">
      <h3>{t("msfile.bucket.title", { defaultValue: "本浏览器文件" })}</h3>
      <p className="msfile-bucket__hint">{t("msfile.bucket.unavailable", { defaultValue: "MSFile 当前不可用，请稍后重试。" })}</p>
    </section>
  );
}

/** 系统仓出售价格：系统价未设置时回落真全局价；恢复全局价格删除系统层。 */
function SellerPricesSection({ service, onGlobalPricesChange, onSystemPricesChange }: { service: MsFileBucketService; onGlobalPricesChange?: (prices: { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }) => void; onSystemPricesChange?: (prices: { seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | null) => void }) {
  const { t } = usePluginI18n();
  const [seedPrice, setSeedPrice] = useState("");
  const [blockPrice, setBlockPrice] = useState("");
  const [seedError, setSeedError] = useState("");
  const [blockError, setBlockError] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"idle" | "saved" | "restored">("idle");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const systemRef = useRef<{ seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [systemPrices, globalPrices] = await Promise.all([
          service.getSellerSystemPrices(),
          service.getGlobalSellerPrices(),
        ]);
        if (cancelled) return;
        const prices = systemPrices ?? globalPrices;
        systemRef.current = systemPrices;
        setSeedPrice(prices.seedPriceSatoshis);
        setBlockPrice(prices.fullBlockPriceSatoshis);
        onGlobalPricesChange?.(globalPrices);
        onSystemPricesChange?.(systemPrices);
        setReady(true);
      } catch {
        if (!cancelled) setError(t("msfile.bucket.sellerPrices.loadFailed", { defaultValue: "出售价格暂不可用，请稍后重试。" }));
      }
    })();
    return () => { cancelled = true; };
  }, [service]);

  async function savePrices() {
    if (!ready || busy) return;
    const seedValue = normalizeMsFileSatoshiAmount(seedPrice.trim());
    const blockValue = normalizeMsFileSatoshiAmount(blockPrice.trim());
    const invalid = t("msfile.bucket.sellerPrices.invalid", { defaultValue: "请输入规范金额（0 或不带前导零的正整数，聪）。" });
    setSeedError(seedValue === undefined ? invalid : "");
    setBlockError(blockValue === undefined ? invalid : "");
    if (seedValue === undefined || blockValue === undefined) return;
    if (systemRef.current && seedValue === systemRef.current.seedPriceSatoshis && blockValue === systemRef.current.fullBlockPriceSatoshis) return;
    setBusy(true);
    setError("");
    try {
      const prices = { seedPriceSatoshis: seedValue, fullBlockPriceSatoshis: blockValue };
      await service.updateSellerSystemPrices(prices);
      systemRef.current = prices;
      onSystemPricesChange?.(prices);
      setStatus("saved");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function restoreDefaultPrices() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      const prices = await service.getGlobalSellerPrices();
      await service.resetSellerSystemPrices();
      systemRef.current = null;
      setSeedPrice(prices.seedPriceSatoshis);
      setBlockPrice(prices.fullBlockPriceSatoshis);
      onGlobalPricesChange?.(prices);
      onSystemPricesChange?.(null);
      setSeedError("");
      setBlockError("");
      setStatus("restored");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const disabled = !ready || busy;
  return (
    <section className="msfile-bucket__seller-prices" aria-labelledby="msfile-bucket-seller-prices-title">
      <div className="msfile-bucket__seller-prices-head">
        <h4 id="msfile-bucket-seller-prices-title">{t("msfile.bucket.sellerPrices.title", { defaultValue: "出售价格" })}</h4>
        <p>{t("msfile.bucket.sellerPrices.desc", { defaultValue: "设置系统仓的 Seed 与完整 Block 单价（聪）。未设置系统仓价时使用全局价，修改对之后的新报价生效。" })}</p>
      </div>
      <div className="msfile-bucket__seller-prices-fields">
        <TextInput
          id="msfile-seller-seed-price"
          className="msfile-bucket__seller-price-field"
          label={t("msfile.settings.seller.seedPrice", { defaultValue: "单个 Seed 售价（聪）" })}
          inputMode="numeric"
          value={seedPrice}
          disabled={disabled}
          error={seedError}
          onChange={(event) => { setSeedPrice(event.currentTarget.value); setStatus("idle"); }}
        />
        <TextInput
          id="msfile-seller-block-price"
          className="msfile-bucket__seller-price-field"
          label={t("msfile.settings.seller.blockPrice", { defaultValue: "完整 256 KiB Block 售价（聪）" })}
          inputMode="numeric"
          value={blockPrice}
          disabled={disabled}
          error={blockError}
          onChange={(event) => { setBlockPrice(event.currentTarget.value); setStatus("idle"); }}
        />
        <Button onClick={() => void savePrices()} disabled={disabled}>
          {t("msfile.bucket.sellerPrices.save", { defaultValue: "保存价格" })}
        </Button>
        <Button variant="secondary" onClick={() => void restoreDefaultPrices()} disabled={disabled}>
          {t("msfile.bucket.sellerPrices.restoreDefault", { defaultValue: "恢复全局价格" })}
        </Button>
      </div>
      {error ? <p className="msfile-bucket__seller-prices-status" role="alert">{error}</p> : null}
      {status === "saved" ? <p className="msfile-bucket__seller-prices-status" role="status">{t("msfile.bucket.sellerPrices.saved", { defaultValue: "价格已保存。" })}</p> : null}
      {status === "restored" ? <p className="msfile-bucket__seller-prices-status" role="status">{t("msfile.bucket.sellerPrices.restored", { defaultValue: "已恢复全局价格。" })}</p> : null}
    </section>
  );
}

/** 桶展示状态：仓内 status（可用性）× 浏览器实时读写权限派生；只显示可达状态，不宣称永久授权。 */
type BucketDisplayState = "ok" | "needs-write" | "write-denied" | "needs-reauthorize" | "offline";

function bucketDisplayState(bucket: MsFileBucketInfo): BucketDisplayState {
  if (bucket.status === "offline") return "offline";
  if (bucket.status === "permission-lost") return "needs-reauthorize";
  // 实时读权限优先于落库状态：后台扫描尚未把桶置为 permission-lost 时，界面也须立即反映。
  if (bucket.readPermission === "prompt" || bucket.readPermission === "denied") return "needs-reauthorize";
  if (bucket.writePermission === "prompt") return "needs-write";
  if (bucket.writePermission === "denied") return "write-denied";
  return "ok";
}

function BucketsPanel({ service, onChanged }: { service: MsFileBucketService; onChanged?: () => void }) {
  const { t } = usePluginI18n();
  const [buckets, setBuckets] = useState<MsFileBucketInfo[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickerFallback, setPickerFallback] = useState<string | null>(null);
  const canPick = typeof window !== "undefined"
    && typeof (window as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";

  const refreshList = useCallback(async () => {
    if (!service.listBuckets) return;
    try {
      setBuckets(await service.listBuckets());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [service]);

  useEffect(() => { void refreshList(); }, [refreshList]);

  // 权限状态是浏览器实时授予的结果（用户可在浏览器设置中撤销、后台扫描会更新落库状态）：
  // 窗口重新聚焦/可见时以及周期性地重查列表，使状态展示与恢复操作及时跟随真实权限。
  useEffect(() => {
    const refresh = () => { void refreshList(); };
    const onVisibilityChange = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const timer = setInterval(refresh, 30_000);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearInterval(timer);
    };
  }, [refreshList]);

  const authorize = async () => {
    if (!service.authorizeBucket) return;
    setBusy(true);
    setError(null);
    try {
      const picker = (window as unknown as { showDirectoryPicker: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
      const handle = await picker({ mode: "readwrite" });
      await service.authorizeBucket(handle);
      await refreshList();
      onChanged?.();
    } catch (cause) {
      if ((cause as { name?: string })?.name !== "AbortError") {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  const refreshBucket = async (bucketKey: string) => {
    if (!service.refreshBucket) return;
    setBusy(true);
    setError(null);
    try {
      await service.refreshBucket(bucketKey);
      await refreshList();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const reauthorizeBucket = async (bucketKey: string) => {
    if (!service.reauthorizeBucket) return;
    setBusy(true);
    setError(null);
    try {
      const picker = (window as unknown as { showDirectoryPicker: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
      const handle = await picker({ mode: "readwrite" });
      await service.reauthorizeBucket(bucketKey, handle);
      setPickerFallback((current) => (current === bucketKey ? null : current));
      await refreshList();
      onChanged?.();
    } catch (cause) {
      if ((cause as { name?: string })?.name !== "AbortError") {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  /** 优先用已保存的原始句柄在本次点击手势内恢复读写权限（浏览器据此可提供长期授权选项）。 */
  const restoreBucket = async (bucketKey: string) => {
    if (!service.restoreBucketPermission) {
      setPickerFallback(bucketKey);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await service.restoreBucketPermission(bucketKey);
      setPickerFallback(null);
      await refreshList();
      onChanged?.();
    } catch (cause) {
      if ((cause as { name?: string })?.name !== "AbortError") {
        setError(cause instanceof Error ? cause.message : String(cause));
        // 浏览器未授予才回退重新选择目录（原句柄尚在，身份校验可通过）；原句柄已丢失时
        // 重新选择必然无法验证身份，只保留错误提示引导移除后重新登记，不提供无效操作。
        if ((cause as { code?: unknown })?.code !== "bucket-handle-missing") {
          setPickerFallback(bucketKey);
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const removeBucket = async (bucketKey: string) => {
    if (!service.removeBucket) return;
    setBusy(true);
    setError(null);
    try {
      await service.removeBucket(bucketKey);
      await refreshList();
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="msfile-bucket__buckets" aria-labelledby="msfile-buckets-title">
      <header className="msfile-bucket__buckets-header">
        <h4 id="msfile-buckets-title">{t("msfile.bucket.buckets.title", { defaultValue: "授权目录" })}</h4>
        <Button variant="secondary" disabled={!canPick || busy} onClick={() => void authorize()} data-msfile-bucket="authorize">
          {canPick
            ? t("msfile.bucket.buckets.authorize", { defaultValue: "授权目录" })
            : t("msfile.bucket.buckets.unsupported", { defaultValue: "此浏览器不支持目录授权" })}
        </Button>
      </header>
      <p className="msfile-bucket__buckets-hint">{t("msfile.bucket.buckets.hint", { defaultValue: "授权目录中的文件将自动加入系统仓并参与售卖；移除桶不会删除磁盘上的原始文件。" })}</p>
      {buckets.some((bucket) => ["needs-write", "write-denied", "needs-reauthorize"].includes(bucketDisplayState(bucket)))
        ? <p className="msfile-bucket__buckets-hint">{t("msfile.bucket.buckets.restoreHint", { defaultValue: "恢复目录读写权限：为保证钱包在浏览器重启后仍能自动访问该目录，请在浏览器授权窗口中选择「每次访问时都允许」。" })}</p>
        : null}
      {error ? <p role="alert">{error}</p> : null}
      {buckets.length ? (
        <ul className="msfile-bucket__buckets-list">
          {buckets.map((bucket) => {
            const displayState = bucketDisplayState(bucket);
            const stateLabel = displayState === "ok"
              ? t("msfile.bucket.buckets.statusOk", { defaultValue: "正常（可读写）" })
              : displayState === "offline"
                ? t("msfile.bucket.buckets.statusOffline", { defaultValue: "目录离线" })
                : displayState === "needs-write"
                  ? t("msfile.bucket.buckets.statusNeedsWrite", { defaultValue: "需要写入授权" })
                  : displayState === "write-denied"
                    ? t("msfile.bucket.buckets.statusWriteDenied", { defaultValue: "写入权限被拒绝" })
                    : t("msfile.bucket.buckets.statusNeedsReauthorize", { defaultValue: "需要重新授权" });
            const needsRestore = displayState === "needs-write" || displayState === "write-denied" || displayState === "needs-reauthorize";
            return (
              <li key={bucket.bucketKey} data-msfile-bucket-key={bucket.bucketKey}>
                <strong>{bucket.name}</strong>
                <span>{stateLabel}</span>
                <span>{bucket.fileCount}</span>
                <span>{bucket.lastScanAt ? new Date(bucket.lastScanAt).toLocaleString() : ""}</span>
                {needsRestore && service.restoreBucketPermission ? (
                  <Button variant="ghost" disabled={busy} onClick={() => void restoreBucket(bucket.bucketKey)} data-msfile-bucket-restore={bucket.bucketKey}>
                    {displayState === "needs-write"
                      ? t("msfile.bucket.buckets.authorizeWrite", { defaultValue: "授权写入" })
                      : t("msfile.bucket.buckets.reauthorize", { defaultValue: "重新授权" })}
                  </Button>
                ) : null}
                {needsRestore && !service.restoreBucketPermission && service.reauthorizeBucket ? (
                  <Button variant="ghost" disabled={busy || !canPick} onClick={() => void reauthorizeBucket(bucket.bucketKey)}>
                    {t("msfile.bucket.buckets.reauthorize", { defaultValue: "重新授权" })}
                  </Button>
                ) : null}
                {needsRestore && pickerFallback === bucket.bucketKey && service.reauthorizeBucket ? (
                  <Button variant="ghost" disabled={busy || !canPick} onClick={() => void reauthorizeBucket(bucket.bucketKey)}>
                    {t("msfile.bucket.buckets.reselect", { defaultValue: "重新选择目录" })}
                  </Button>
                ) : null}
                <Button variant="ghost" disabled={busy} onClick={() => void refreshBucket(bucket.bucketKey)}>
                  {displayState === "offline"
                    ? t("msfile.bucket.buckets.recheck", { defaultValue: "重新检查" })
                    : t("msfile.bucket.buckets.refresh", { defaultValue: "刷新" })}
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => void removeBucket(bucket.bucketKey)}>
                  {t("msfile.bucket.buckets.remove", { defaultValue: "移除" })}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

export function MsFileBucketPage() {
  const service = useOptionalPluginCapability(MSFILE_BUCKET_SERVICE_CAPABILITY);
  const trade = useOptionalPluginCapability(BITFS_WINDOW_CAPABILITY);
  if (!service) return <BucketPageUnavailable />;
  return <MsFileBucketPageContent service={service} trade={trade} />;
}

function MsFileBucketPageContent({ service, trade }: { service: MsFileBucketService; trade?: BitfsWindowService }) {
  const { t, language } = usePluginI18n();
  const reader = useMsFileResources();
  const vault = useResourceViewSelector<import("@keymaster/contracts").VaultStatus, import("@keymaster/contracts").VaultStatus>(reader, "msfile.ui.vault-status", [], snapshot => snapshot.data ?? "locked");
  const lifecycle = useResourceViewSelector<BucketLifecycleResource, BucketLifecycleResource>(
    reader,
    BUCKET_LIFECYCLE_RESOURCE_ID,
    [],
    (snapshot) => snapshot.data ?? { status: "booting", sessionEpoch: "boot", runGeneration: "boot", vaultLifecycleRevision: 0 },
    (a, b) => sameWalletSession(a, b),
  );

  const fileStatus = useResourceViewSelector<FileStatus, FileStatus | undefined>(
    reader, "msfile.status", [], snapshot => snapshot.data,
  );
  const [files, setFiles] = useState<MsFileFileEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [listPhase, setListPhase] = useState<ListPhase>("idle");
  const [listError, setListError] = useState<BucketError | null>(null);
  const [listLoadingMore, setListLoadingMore] = useState(false);
  const [uploadState, setUploadState] = useState<UploadState>(INITIAL_UPLOAD_STATE);
  const [dragActive, setDragActive] = useState(false);
  const uploadBusy = uploadState.phase === "reading" || uploadState.phase === "uploading";
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [infoLocations, setInfoLocations] = useState<MsFileLocationEntry[]>([]);
  const [infoLocationsLoading, setInfoLocationsLoading] = useState(false);
  const [editFileTarget, setEditFileTarget] = useState<MsFileFileEntry | null>(null);
  const [infoTarget, setInfoTarget] = useState<MsFileFileEntry | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [mediaTypes, setMediaTypes] = useState<string[]>([]);
  const [minSizeMiB, setMinSizeMiB] = useState("");
  const [maxSizeMiB, setMaxSizeMiB] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editDescriptionTouched, setEditDescriptionTouched] = useState(false);
  const [acquireTab, setAcquireTab] = useState<"upload" | "seed">("upload");
  const [seedBusy, setSeedBusy] = useState(false);
  const [filePricesReady, setFilePricesReady] = useState(false);
  const [filePrices, setFilePrices] = useState<Record<string, { seedPriceSatoshis: string; fullBlockPriceSatoshis: string }>>({});
  const [globalPrices, setGlobalPrices] = useState<{ seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | null>(null);
  const [systemPrices, setSystemPrices] = useState<{ seedPriceSatoshis: string; fullBlockPriceSatoshis: string } | null>(null);
  const [pricingFilter, setPricingFilter] = useState<"all" | "priced" | "uniform">("all");
  const [sourceTypeFilter, setSourceTypeFilter] = useState<"" | MsFileSourceType>("");
  const [sourceIdentityFilter, setSourceIdentityFilter] = useState("");
  const [sourceOptions, setSourceOptions] = useState<MsFileSourceOption[]>([]);
  const [pricingTarget, setPricingTarget] = useState<MsFileFileEntry | null>(null);
  const [filePriceSeedDraft, setFilePriceSeedDraft] = useState("");
  const [filePriceBlockDraft, setFilePriceBlockDraft] = useState("");
  const [filePriceSeedError, setFilePriceSeedError] = useState("");
  const [filePriceBlockError, setFilePriceBlockError] = useState("");
  const [filePriceError, setFilePriceError] = useState("");
  const [filePriceBusy, setFilePriceBusy] = useState(false);
  const [infoVerify, setInfoVerify] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [pendingUpload, setPendingUpload] = useState<PendingUpload | null>(null);

  const cursorRef = useRef<string | undefined>(undefined);
  cursorRef.current = nextCursor;
  const listSeqRef = useRef(0);

  /** 来源主体一律直接显示完整公钥（与筛选值一致，不查询名称/域名/编号）。 */
  const resolveSourceLabel = useCallback((publicKeyHex: string): string => publicKeyHex, []);

  const sourceTypeLabel = useCallback((type: MsFileSourceType): string =>
    type === "import"
      ? t("msfile.bucket.source.import", { defaultValue: "导入" })
      : t("msfile.bucket.source.purchase", { defaultValue: "购买" }), [t]);

  const identityOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const option of sourceOptions) {
      if (sourceTypeFilter !== "" && option.sourceType !== sourceTypeFilter) continue;
      seen.set(option.sourcePublicKeyHex.toLowerCase(), option.sourcePublicKeyHex);
    }
    return [...seen.values()];
  }, [sourceOptions, sourceTypeFilter]);

  useEffect(() => {
    if (sourceIdentityFilter !== "" && identityOptions.length > 0
      && !identityOptions.some((key) => key.toLowerCase() === sourceIdentityFilter.toLowerCase())) {
      setSourceIdentityFilter("");
    }
  }, [identityOptions, sourceIdentityFilter]);

  const reloadFilePrices = useCallback(async () => {
    try {
      setFilePrices(await service.getSellerFilePrices());
      setFilePricesReady(true);
    } catch (cause) {
      setFilePricesReady(false);
      setPricingFilter("all");
      console.error("MSFile seller prices unavailable", cause);
      setNotice({ kind: "error", text: t("msfile.bucket.sellerPrices.loadFailed") });
    }
  }, [service, t]);

  useEffect(() => {
    void reloadFilePrices();
  }, [reloadFilePrices]);

  const refreshMediaTypes = useCallback(async () => {
    try {
      setMediaTypes(await service.listMediaTypes());
    } catch (cause) {
      console.error("MSFile media types unavailable", cause);
    }
  }, [service]);

  const refreshSources = useCallback(async () => {
    try {
      setSourceOptions(await service.listSources());
    } catch (cause) {
      console.error("MSFile sources unavailable", cause);
    }
  }, [service]);

  const listControllerRef = useRef<AbortController | null>(null);
  const opControllerRef = useRef<AbortController | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const previewUrlRef = useRef<string | undefined>(undefined);
  const lastProgressAtRef = useRef(0);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    folderInputRef.current?.setAttribute("webkitdirectory", "");
  }, []);

  const bucketError = useCallback((cause: unknown): BucketError => {
    const code = isMsFileSeedStoreError(cause) ? cause.code : "storage";
    const fallback = t("msfile.bucket.error.default", { defaultValue: "本浏览器存储操作失败，请重试。" });
    switch (code) {
      case "invalid-hash": return { code, message: t("msfile.bucket.error.invalidHash", { defaultValue: "Seed Hash 必须是 64 位小写十六进制字符。" }) };
      case "invalid-source": return { code, message: t("msfile.bucket.error.invalidSource", { defaultValue: "该文件无法读取或超过浏览器可处理的大小。" }) };
      case "source-changed": return { code, message: t("msfile.bucket.error.sourceChanged", { defaultValue: "读取过程中源文件发生变化，上传已中止。" }) };
      case "missing-seed": return { code, message: t("msfile.bucket.error.missingSeed", { defaultValue: "种子文件不存在。" }) };
      case "missing-meta": return { code, message: t("msfile.bucket.error.missingMeta", { defaultValue: "元数据缺失，无法还原文件名、类型和大小。" }) };
      case "missing-block": return { code, message: t("msfile.bucket.error.missingBlock", { defaultValue: "文件块缺失，内容不完整。" }) };
      case "invalid-meta": return { code, message: t("msfile.bucket.error.invalidMeta", { defaultValue: "元数据损坏，已按缺失处理。" }) };
      case "invalid-name": return { code, message: t("msfile.bucket.error.invalidName", { defaultValue: "文件名不合法：不能为空且不超过 1024 字节。" }) };
      case "already-exists": return { code, message: t("msfile.bucket.error.alreadyExists", { defaultValue: "文件已存在：相同内容的 Seed Hash 已在系统仓中，本次导入未生效，原文件不变。" }) };
      case "stale-import": return { code, message: t("msfile.bucket.error.staleImport", { defaultValue: "本次导入已过期，请重试。" }) };
      case "not-found": return { code, message: t("msfile.bucket.error.notFound", { defaultValue: "文件不存在，可能已被删除。" }) };
      case "file-changed": return { code, message: t("msfile.bucket.error.fileChanged", { defaultValue: "文件已发生变化，列表已刷新，请重新确认。" }) };
      case "integrity": return { code, message: t("msfile.bucket.error.integrity", { defaultValue: "内容校验失败，已丢弃全部字节。" }) };
      case "cancelled": return { code, message: t("msfile.bucket.error.cancelled", { defaultValue: "操作已取消。" }) };
      default: return { code, message: cause instanceof Error && cause.message && cause.message !== code ? `${fallback}（${cause.message}）` : fallback };
    }
  }, [t]);

  const releasePreview = useCallback(() => {
    const url = previewUrlRef.current;
    previewUrlRef.current = undefined;
    if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try { URL.revokeObjectURL(url); } catch { /* URL 已失效时保持 fail closed */ }
    }
    setPreview(null);
  }, []);

  const canOperate = vault === "unlocked" && Boolean(lifecycle.activePublicKeyHex);

  const loadFiles = useCallback(async (controller: AbortController, replace: boolean) => {
    const sequence = ++listSeqRef.current;
    const bounds = sizeBounds(minSizeMiB, maxSizeMiB);
    if (replace) {
      setListPhase("loading");
      setListError(null);
    } else {
      setListLoadingMore(true);
    }
    try {
      const page = await service.search({
        query: searchQuery,
        ...(typeFilter === "" ? {} : { mediaType: typeFilter }),
        ...bounds,
        ...(pricingFilter === "all" ? {} : { pricing: pricingFilter }),
        ...(sourceTypeFilter === "" ? {} : { sourceType: sourceTypeFilter }),
        ...(sourceIdentityFilter === "" ? {} : { sourcePublicKeyHex: sourceIdentityFilter }),
        limit: PAGE_LIMIT,
        ...(replace ? {} : { cursor: cursorRef.current }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || sequence !== listSeqRef.current) return;
      setFiles((previous) => replace ? page.files : [...previous, ...page.files]);
      setNextCursor(page.nextCursor);
      setListPhase("ready");
      setListError(null);
    } catch (cause) {
      if (controller.signal.aborted || sequence !== listSeqRef.current) return;
      if (!isCancellation(cause)) {
        setListError(bucketError(cause));
        if (replace) setListPhase("failed");
      }
    } finally {
      if (sequence === listSeqRef.current) setListLoadingMore(false);
    }
  }, [bucketError, maxSizeMiB, minSizeMiB, pricingFilter, searchQuery, service, sourceIdentityFilter, sourceTypeFilter, typeFilter]);

  // 筛选变化立即作废旧游标并进入加载态：防抖窗口内不提供基于旧查询的加载更多，
  // 也不会拿新查询配旧游标翻页（计数在新结果返回前隐藏，避免误判就绪）。
  const filterSignature = JSON.stringify([searchQuery, typeFilter, pricingFilter, sourceTypeFilter, sourceIdentityFilter, minSizeMiB, maxSizeMiB]);
  const prevFilterSignatureRef = useRef(filterSignature);
  useEffect(() => {
    if (prevFilterSignatureRef.current !== filterSignature) {
      prevFilterSignatureRef.current = filterSignature;
      cursorRef.current = undefined;
      setNextCursor(undefined);
      setListPhase("loading");
    }
  }, [filterSignature]);

  // 筛选变化（含首次挂载）：重置游标并防抖重查；旧查询结果通过序号丢弃。
  useEffect(() => {
    if (!canOperate) return undefined;
    const controller = new AbortController();
    listControllerRef.current?.abort();
    listControllerRef.current = controller;
    const timer = window.setTimeout(() => { void loadFiles(controller, true); }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [canOperate, loadFiles]);

  const loadMore = useCallback(() => {
    if (!cursorRef.current || listLoadingMore) return;
    const controller = new AbortController();
    listControllerRef.current?.abort();
    listControllerRef.current = controller;
    void loadFiles(controller, false);
  }, [listLoadingMore, loadFiles]);

  /** 所有文件变更后共用：按当前筛选重查第一页并刷新类型/来源选项。 */
  const refreshAfterMutation = useCallback(async () => {
    const controller = new AbortController();
    listControllerRef.current?.abort();
    listControllerRef.current = controller;
    await loadFiles(controller, true);
    void refreshMediaTypes();
    void refreshSources();
  }, [loadFiles, refreshMediaTypes, refreshSources]);

  const handleSeedBusyChange = useCallback((busy: boolean) => {
    setSeedBusy(busy);
  }, []);

  const filtersActive = searchQuery.trim() !== ""
    || typeFilter !== ""
    || pricingFilter !== "all"
    || sourceTypeFilter !== ""
    || sourceIdentityFilter !== ""
    || minSizeMiB.trim() !== ""
    || maxSizeMiB.trim() !== "";

  const clearFilters = useCallback(() => {
    setSearchQuery("");
    setTypeFilter("");
    setPricingFilter("all");
    setSourceTypeFilter("");
    setSourceIdentityFilter("");
    setMinSizeMiB("");
    setMaxSizeMiB("");
  }, []);

  useEffect(() => {
    if (typeFilter !== "" && mediaTypes.length > 0 && !mediaTypes.includes(typeFilter)) setTypeFilter("");
  }, [mediaTypes, typeFilter]);

  // active key / 世代变化或锁定时，放弃在途任务并清空展示内容。
  useEffect(() => {
    if (!canOperate) {
      listControllerRef.current?.abort();
      opControllerRef.current?.abort();
      uploadControllerRef.current?.abort();
      listControllerRef.current = null;
      opControllerRef.current = null;
      uploadControllerRef.current = null;
      listSeqRef.current += 1;
      setFiles([]);
      setNextCursor(undefined);
      setListPhase("idle");
      setListError(null);
      setListLoadingMore(false);
      setUploadState(INITIAL_UPLOAD_STATE);
      setPendingUpload(null);
      dragDepthRef.current = 0;
      setDragActive(false);
      setBusy(null);
      setInfoLocations([]);
      setEditFileTarget(null);
      setInfoTarget(null);
      setSearchQuery("");
      setTypeFilter("");
      setPricingFilter("all");
      setSourceTypeFilter("");
      setSourceIdentityFilter("");
      setMinSizeMiB("");
      setMaxSizeMiB("");
      releasePreview();
      return undefined;
    }
    void refreshMediaTypes();
    void refreshSources();
    return () => {
      listControllerRef.current?.abort();
      opControllerRef.current?.abort();
      uploadControllerRef.current?.abort();
    };
  }, [canOperate, lifecycle.activePublicKeyHex, JSON.stringify([lifecycle.sessionEpoch, lifecycle.runGeneration, lifecycle.walletGeneration]), refreshMediaTypes, refreshSources, releasePreview]);

  useEffect(() => () => releasePreview(), [releasePreview]);

  const handleUploadProgress = useCallback((progress: MsFileSeedStoreProgress) => {
    const terminal = progress.completedBlocks !== undefined
      && progress.totalBlocks !== undefined
      && progress.completedBlocks === progress.totalBlocks;
    const now = Date.now();
    if (!terminal && now - lastProgressAtRef.current < PROGRESS_THROTTLE_MS) return;
    lastProgressAtRef.current = now;
    setUploadState((previous) => previous.phase === "uploading"
      ? { ...previous, currentPhase: progress.phase === "hashing" ? "hashing" : "storing", progress }
      : previous);
  }, []);

  const uploadFiles = useCallback(async (items: Array<{ file: File; fileName: string }>) => {
    if (items.length === 0) return;
    uploadControllerRef.current?.abort();
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    releasePreview();
    setNotice(null);
    lastProgressAtRef.current = 0;
    const failures: UploadFailure[] = [];
    let completed = 0;
    setUploadState({
      phase: "uploading",
      total: items.length,
      completed: 0,
      currentName: items[0]?.fileName,
      currentPhase: "hashing",
      failures,
    });
    for (const item of items) {
      if (controller.signal.aborted) break;
      setUploadState({
        phase: "uploading",
        total: items.length,
        completed,
        currentName: item.fileName,
        currentPhase: "hashing",
        failures: [...failures],
      });
      try {
        await service.upload(createBrowserMsFileSeedSource(item.file), {
          fileName: item.fileName,
          signal: controller.signal,
          onProgress: handleUploadProgress,
        });
        if (controller.signal.aborted) break;
        completed += 1;
      } catch (cause) {
        if (controller.signal.aborted || isCancellation(cause)) break;
        failures.push({ fileName: item.fileName, message: bucketError(cause).message });
      }
    }
    if (uploadControllerRef.current !== controller) return;
    uploadControllerRef.current = null;
    const cancelled = controller.signal.aborted;
    if (completed > 0) {
      await refreshAfterMutation();
      await reloadFilePrices();
    }
    setUploadState({
      phase: cancelled ? "cancelled" : failures.length > 0 ? "failed" : "done",
      total: items.length,
      completed,
      failures,
    });
    if (cancelled) return;
    if (failures.length > 0) {
      if (failures.length > 1) {
        setNotice({
          kind: "error",
          text: t("msfile.bucket.upload.partial", {
            defaultValue: "已上传 {{done}} 个文件，{{failed}} 个文件失败。",
            done: completed,
            failed: failures.length,
          }),
        });
      }
      return;
    }
    setNotice({
      kind: "ok",
      text: items.length === 1
        ? t("msfile.bucket.notice.uploadDone", { defaultValue: "上传完成，种子与文件块已写入本浏览器存储。" })
        : t("msfile.bucket.notice.uploadDoneMany", {
          defaultValue: "上传完成：{{count}} 个文件已写入本浏览器存储。",
          count: completed,
        }),
    });
  }, [bucketError, handleUploadProgress, refreshAfterMutation, reloadFilePrices, releasePreview, service, t]);

  const handleFileChosen = useCallback((file: File) => {
    setPendingUpload({ file, fileName: file.name });
    setNotice(null);
  }, []);

  const confirmPendingUpload = useCallback(() => {
    const pending = pendingUpload;
    if (!pending) return;
    setPendingUpload(null);
    void uploadFiles([{ file: pending.file, fileName: pending.fileName }]);
  }, [pendingUpload, uploadFiles]);

  const cancelUpload = useCallback(() => {
    uploadControllerRef.current?.abort();
    setUploadState((previous) => previous.phase === "uploading"
      ? { ...previous, phase: "cancelled" }
      : previous);
  }, []);

  const handleDragEnter = useCallback((event: DragEvent<HTMLLabelElement>) => {
    if (!canOperate || uploadBusy || !Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }, [canOperate, uploadBusy]);

  const handleDragOver = useCallback((event: DragEvent<HTMLLabelElement>) => {
    if (!canOperate || uploadBusy || !Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  }, [canOperate, uploadBusy]);

  const handleDragLeave = useCallback((event: DragEvent<HTMLLabelElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleDrop = useCallback(async (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (!canOperate || uploadBusy || !Array.from(event.dataTransfer.types).includes("Files")) return;
    setNotice(null);
    setUploadState({ ...INITIAL_UPLOAD_STATE, phase: "reading" });
    try {
      const files = await collectDroppedFiles(event.dataTransfer);
      if (files.length === 0) {
        setUploadState(INITIAL_UPLOAD_STATE);
        setNotice({ kind: "error", text: t("msfile.bucket.upload.empty", { defaultValue: "没有找到可上传的文件。" }) });
        return;
      }
      await uploadFiles(files);
    } catch {
      setUploadState(INITIAL_UPLOAD_STATE);
      setNotice({ kind: "error", text: t("msfile.bucket.upload.folderReadFailed", { defaultValue: "无法读取拖入的文件夹，请重试。" }) });
    }
  }, [canOperate, t, uploadBusy, uploadFiles]);

  const handleFolderChosen = useCallback((files: FileList | null) => {
    if (!files || files.length === 0) return;
    const items = Array.from(files).map((file) => ({ file, fileName: file.name }));
    void uploadFiles(items);
  }, [uploadFiles]);

  const runRead = useCallback(async (
    entry: MsFileFileEntry,
    action: "preview" | "download",
  ) => {
    opControllerRef.current?.abort();
    const controller = new AbortController();
    opControllerRef.current = controller;
    const onProgress = (progress: MsFileSeedStoreProgress) => {
      setBusy((previous) => previous && previous.key === entry.seedHashHex
        ? { ...previous, progress }
        : previous);
    };
    setBusy({ action, key: entry.seedHashHex });
    try {
      const result = await service.read(entry.seedHashHex, { signal: controller.signal, onProgress });
      if (controller.signal.aborted) return undefined;
      return result;
    } catch (cause) {
      if (!controller.signal.aborted && !isCancellation(cause)) {
        setNotice({ kind: "error", text: bucketError(cause).message });
      }
      return undefined;
    } finally {
      if (opControllerRef.current === controller) {
        opControllerRef.current = null;
        setBusy(null);
      }
    }
  }, [bucketError, service]);

  const handleDownload = useCallback(async (entry: MsFileFileEntry) => {
    const meta = metaOf(entry);
    const decision = decideMsFileHomePreview(meta.mediaType, meta.fileSizeBytes);
    if (!decision.canBlobDownload) {
      setNotice({ kind: "error", text: t("msfile.bucket.notice.downloadTooLarge", { defaultValue: "文件超过 256 MiB，当前不会读取。" }) });
      return;
    }
    const result = await runRead(entry, "download");
    if (!result) return;
    try {
      const url = URL.createObjectURL(new Blob(result.parts as unknown as BlobPart[], { type: result.meta.mediaType }));
      const anchor = document.createElement("a");
      anchor.href = url;
      // 下载时按目标系统要求处理导出名（去掉路径分隔与控制字符），不回写原名。
      anchor.download = entry.fileName.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, "_") || entry.seedHashHex;
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch { /* URL 已失效 */ }
      }, DOWNLOAD_URL_REVOKE_MS);
    } catch {
      setNotice({ kind: "error", text: t("msfile.bucket.error.download", { defaultValue: "浏览器无法创建下载文件。" }) });
    }
  }, [runRead, t]);

  const handlePreview = useCallback(async (entry: MsFileFileEntry) => {
    const meta = metaOf(entry);
    const decision = decideMsFileHomePreview(meta.mediaType, meta.fileSizeBytes);
    if ((decision.kind === "audio" || decision.kind === "video") &&
        isMsFileHomePreviewMime(decision.normalizedMediaType) && decision.reason !== "invalid-file-size") {
      const fileSizeBytes = BigInt(meta.fileSizeBytes);
      if (fileSizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        setNotice({ kind: "error", text: t("msfile.bucket.error.invalidSource", { defaultValue: "该文件无法读取或超过浏览器可处理的大小。" }) });
        return;
      }
      if (!fileStatus || fileStatus.error) {
        setNotice({ kind: "error", text: fileStatus?.error?.message ?? t("msfile.bucket.unavailable", { defaultValue: "MSFile 当前不可用，请稍后重试。" }) });
        return;
      }
      const { mediaBlockReadConcurrency, globalSeedReadConcurrency, globalBlockReadConcurrency } = fileStatus;
      releasePreview();
      setNotice(null);
      setPreview({
        seedHashHex: entry.seedHashHex,
        kind: decision.kind,
        media: {
          taskToken: crypto.randomUUID(),
          fileSizeBytes,
          filename: entry.fileName,
          declaredMediaType: decision.normalizedMediaType,
          settings: { mediaBlockReadConcurrency, globalSeedReadConcurrency, globalBlockReadConcurrency },
        },
      });
      return;
    }
    if (!decision.canAutoPreview || !decision.kind) {
      setNotice({
        kind: "error",
        text: decision.reason === "preview-size-limit"
          ? t("msfile.bucket.notice.previewTooLarge", { defaultValue: "超过 32 MiB 的文件不会自动预览，请下载后查看。" })
          : t("msfile.bucket.notice.previewUnsupported", { defaultValue: "该文件类型不会自动预览，请下载后使用。" }),
      });
      return;
    }
    const result = await runRead(entry, "preview");
    if (!result) return;
    const firstBytes = firstMsFileBytes(result.parts);
    if (!hasMsFilePreviewSignature(decision.normalizedMediaType, firstBytes)) {
      setNotice({ kind: "error", text: t("msfile.bucket.notice.previewUnsupported", { defaultValue: "该文件类型不会自动预览，请下载后使用。" }) });
      return;
    }
    releasePreview();
    if (decision.kind === "text") {
      const text = decodeMsFileUtf8(result.parts);
      if (text === undefined) {
        setNotice({ kind: "error", text: t("msfile.bucket.notice.previewUnsupported", { defaultValue: "该文件类型不会自动预览，请下载后使用。" }) });
        return;
      }
      setPreview({ seedHashHex: entry.seedHashHex, kind: "text", text });
      return;
    }
    if (decision.kind === "html") {
      const html = decodeMsFileUtf8(result.parts);
      const url = html === undefined ? undefined : createMsFileIsolatedHtmlBlobUrl(html);
      if (!url) {
        setNotice({ kind: "error", text: t("msfile.bucket.notice.previewUnsupported", { defaultValue: "该文件类型不会自动预览，请下载后使用。" }) });
        return;
      }
      previewUrlRef.current = url;
      setPreview({ seedHashHex: entry.seedHashHex, kind: "html", url });
      return;
    }
    try {
      const url = URL.createObjectURL(new Blob(result.parts as unknown as BlobPart[], { type: result.meta.mediaType }));
      previewUrlRef.current = url;
      setPreview({ seedHashHex: entry.seedHashHex, kind: decision.kind, url });
    } catch {
      setNotice({ kind: "error", text: t("msfile.bucket.notice.previewUnsupported", { defaultValue: "该文件类型不会自动预览，请下载后使用。" }) });
    }
  }, [fileStatus, releasePreview, runRead, t]);

  const handleVerify = useCallback(async (entry: MsFileFileEntry): Promise<{ kind: "ok" | "error"; text: string }> => {
    opControllerRef.current?.abort();
    const controller = new AbortController();
    opControllerRef.current = controller;
    setBusy({ action: "verify", key: entry.seedHashHex });
    try {
      // 桶内校验只查存在性与完整性，不做 hash 计算；内容校验留给下载路径。
      const result = await service.verify(entry.seedHashHex, { signal: controller.signal });
      if (controller.signal.aborted) return { kind: "error", text: "" };
      if (!result.seedPresent) {
        return { kind: "error", text: t("msfile.bucket.notice.seedMissing", { defaultValue: "种子文件已丢失，无法读取内容。" }) };
      }
      if (!result.seedValid) {
        return { kind: "error", text: t("msfile.bucket.notice.verifySeedInvalid", { defaultValue: "种子文件损坏（长度不是 32 的整数倍）。" }) };
      }
      if (!result.metaConsistent) {
        return { kind: "error", text: t("msfile.bucket.notice.verifyMetaMismatch", { defaultValue: "元数据与种子不一致。" }) };
      }
      if (result.missingBlocks > 0) {
        return {
          kind: "error",
          text: t("msfile.bucket.notice.verifyMissingBlocks", { defaultValue: "内容不完整：缺少 {{missing}} 个块文件。", missing: result.missingBlocks }),
        };
      }
      return {
        kind: "ok",
        text: result.metaAvailable
          ? t("msfile.bucket.notice.verifyOk", { defaultValue: "校验通过：种子存在，{{blocks}} 个块文件齐全。", blocks: result.blockCount })
          : t("msfile.bucket.notice.verifySeedOnly", { defaultValue: "校验通过：种子存在，{{blocks}} 个块文件齐全（元数据缺失）。", blocks: result.blockCount }),
      };
    } catch (cause) {
      if (controller.signal.aborted || isCancellation(cause)) return { kind: "error", text: "" };
      return { kind: "error", text: bucketError(cause).message };
    } finally {
      if (opControllerRef.current === controller) {
        opControllerRef.current = null;
        setBusy(null);
      }
    }
  }, [bucketError, service, t]);

  const openInfo = useCallback(async (entry: MsFileFileEntry) => {
    setInfoVerify(null);
    setInfoTarget(entry);
    setInfoLocations([]);
    setInfoLocationsLoading(true);
    try {
      setInfoLocations(await service.listLocations(entry.seedHashHex));
    } catch {
      setInfoLocations([]);
    } finally {
      setInfoLocationsLoading(false);
    }
  }, [service]);

  const openEditFile = useCallback((entry: MsFileFileEntry) => {
    setInfoTarget(null);
    setEditFileTarget(entry);
    setEditDescription(entry.description);
    setEditDescriptionTouched(false);
    setEditError(null);
  }, []);

  const confirmEdit = useCallback(async () => {
    const fileEntry = editFileTarget;
    if (!fileEntry) return;
    if (editDescriptionTouched && new TextEncoder().encode(editDescription).byteLength > 2048) {
      setEditError(t("msfile.bucket.error.descriptionTooLong", { defaultValue: "简介最多为 2048 个 UTF-8 字节。" }));
      return;
    }
    setEditError(null);
    setEditFileTarget(null);
    opControllerRef.current?.abort();
    const controller = new AbortController();
    opControllerRef.current = controller;
    setBusy({ action: "edit", key: fileEntry.seedHashHex });
    try {
      // 注释框未动过则不覆盖已存注释。
      if (editDescriptionTouched) {
        await service.updateDescription(fileEntry.seedHashHex, editDescription);
      }
      if (controller.signal.aborted) return;
      setNotice({ kind: "ok", text: t("msfile.bucket.notice.editDone", { defaultValue: "文件信息已更新。" }) });
      await refreshAfterMutation();
    } catch (cause) {
      if (!controller.signal.aborted && !isCancellation(cause)) setNotice({ kind: "error", text: bucketError(cause).message });
    } finally {
      if (opControllerRef.current === controller) {
        opControllerRef.current = null;
        setBusy(null);
      }
    }
  }, [bucketError, editDescription, editDescriptionTouched, editFileTarget, refreshAfterMutation, service, t]);

  const openPricing = useCallback((entry: MsFileFileEntry) => {
    setPricingTarget(entry);
    setFilePriceError("");
    setFilePriceSeedError("");
    setFilePriceBlockError("");
    const defaults = sellerPriceOf(entry) ?? filePrices[entry.seedHashHex] ?? systemPrices ?? globalPrices;
    setFilePriceSeedDraft(defaults?.seedPriceSatoshis ?? "");
    setFilePriceBlockDraft(defaults?.fullBlockPriceSatoshis ?? "");
  }, [filePrices, globalPrices, systemPrices]);

  const saveFilePrice = useCallback(async () => {
    const entry = pricingTarget;
    if (!entry || filePriceBusy) return;
    const seedValue = normalizeMsFileSatoshiAmount(filePriceSeedDraft.trim());
    const blockValue = normalizeMsFileSatoshiAmount(filePriceBlockDraft.trim());
    const invalid = t("msfile.bucket.sellerPrices.invalid", { defaultValue: "请输入规范金额（0 或不带前导零的正整数，聪）。" });
    setFilePriceSeedError(seedValue === undefined ? invalid : "");
    setFilePriceBlockError(blockValue === undefined ? invalid : "");
    if (seedValue === undefined || blockValue === undefined) return;
    setFilePriceBusy(true);
    setFilePriceError("");
    try {
      await service.updateSellerFilePrice(entry.seedHashHex, { seedPriceSatoshis: seedValue, fullBlockPriceSatoshis: blockValue });
      await reloadFilePrices();
      setPricingTarget(null);
      await refreshAfterMutation();
      setNotice({ kind: "ok", text: t("msfile.bucket.filePrice.saved", { defaultValue: "文件价格已保存。" }) });
    } catch (cause) {
      setFilePriceError(bucketError(cause).message);
    } finally {
      setFilePriceBusy(false);
    }
  }, [bucketError, filePriceBlockDraft, filePriceBusy, filePriceSeedDraft, pricingTarget, refreshAfterMutation, reloadFilePrices, service, t]);

  const restoreUnifiedFilePrice = useCallback(async () => {
    const entry = pricingTarget;
    if (!entry || filePriceBusy) return;
    setFilePriceBusy(true);
    setFilePriceError("");
    try {
      await service.resetSellerFilePrice(entry.seedHashHex);
      await reloadFilePrices();
      setPricingTarget(null);
      await refreshAfterMutation();
      setNotice({ kind: "ok", text: t("msfile.bucket.filePrice.restoredUniform", { defaultValue: "已恢复统一价。" }) });
    } catch (cause) {
      setFilePriceError(bucketError(cause).message);
    } finally {
      setFilePriceBusy(false);
    }
  }, [bucketError, filePriceBusy, pricingTarget, refreshAfterMutation, reloadFilePrices, service, t]);

  const busyLabel = busy === null ? null : (() => {
    const blocks = busy.progress?.completedBlocks;
    const total = busy.progress?.totalBlocks;
    const suffix = blocks !== undefined && total !== undefined ? ` ${blocks}/${total}` : "";
    switch (busy.action) {
      case "preview": return t("msfile.bucket.status.previewing", { defaultValue: "正在读取文件块…" }) + suffix;
      case "download": return t("msfile.bucket.status.downloading", { defaultValue: "正在读取文件块…" }) + suffix;
      case "verify": return t("msfile.bucket.status.verifying", { defaultValue: "正在检查清单和文件块是否齐全…" });
      case "edit": return t("msfile.bucket.status.editing", { defaultValue: "正在保存介绍…" });
      default: return t("msfile.bucket.status.editing", { defaultValue: "正在保存介绍…" });
    }
  })();

  const listLoaded = listPhase === "ready";
  const listEmpty = listLoaded && files.length === 0 && nextCursor === undefined;

  const renderFileRow = (entry: MsFileFileEntry) => {
    const priced = sellerPriceOf(entry) !== undefined || entry.seedHashHex in filePrices;
    return (
      <div
        className="msfile-bucket__tree-row"
        data-msfile-file-row={entry.seedHashHex}
        data-file-id={entry.seedHashHex}
      >
        <FileIcon size={15} className="msfile-bucket__row-icon" aria-hidden="true" />
        <button
          type="button"
          className="msfile-bucket__name-button"
          title={t("msfile.bucket.info.open", { defaultValue: "查看文件信息" })}
          aria-haspopup="dialog"
          onClick={() => { void openInfo(entry); }}
        >
          {entry.fileName}
        </button>
        <span className="msfile-bucket__row-type"><code>{entry.mediaType}</code></span>
        <span className="msfile-bucket__row-size">{formatBytes(entry.fileSizeBytes)}</span>
        <div className="msfile-bucket__row-actions">
          <Button
            variant="ghost"
            size="sm"
            className="msfile-bucket__icon-action"
            disabled={!canOperate || busy !== null}
            aria-label={t("msfile.bucket.action.previewNamed", { defaultValue: "预览 {{name}}", name: entry.fileName })}
            title={t("msfile.bucket.action.preview", { defaultValue: "预览" })}
            onClick={() => { void handlePreview(entry); }}
          >
            <Eye size={15} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="msfile-bucket__icon-action"
            disabled={!canOperate || busy !== null}
            aria-label={t("msfile.bucket.action.downloadNamed", { defaultValue: "下载 {{name}}", name: entry.fileName })}
            title={t("msfile.bucket.action.download", { defaultValue: "下载" })}
            onClick={() => { void handleDownload(entry); }}
          >
            <Download size={15} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={`msfile-bucket__icon-action msfile-bucket__price-action${priced ? " is-priced" : ""}`}
            disabled={!canOperate || busy !== null || !filePricesReady || !globalPrices}
            aria-label={priced
              ? t("msfile.bucket.action.editPriceNamed", { defaultValue: "改价 {{name}}", name: entry.fileName })
              : t("msfile.bucket.action.setPriceNamed", { defaultValue: "单独定价 {{name}}", name: entry.fileName })}
            title={priced
              ? t("msfile.bucket.action.editPrice", { defaultValue: "改价" })
              : t("msfile.bucket.action.setPrice", { defaultValue: "单独定价" })}
            onClick={() => { void openPricing(entry); }}
          >
            <Tag size={15} />
          </Button>
        </div>
      </div>
    );
  };

  const identityFilterLabel = sourceTypeFilter === "import"
    ? t("msfile.bucket.filter.sourceImportBy", { defaultValue: "导入方" })
    : sourceTypeFilter === "purchase"
      ? t("msfile.bucket.filter.sourcePurchaseBy", { defaultValue: "购买方" })
      : t("msfile.bucket.filter.sourceBy", { defaultValue: "来源方" });

  return (
    <section className="msfile-bucket" aria-labelledby="msfile-bucket-title" data-msfile-bucket="page">
      <header className="msfile-bucket__header">
        <div>
          <h3 id="msfile-bucket-title">{t("msfile.bucket.title", { defaultValue: "本浏览器文件" })}</h3>
          <p>{t("msfile.bucket.description", { defaultValue: "按 MasterSeed 格式存入本浏览器的种子与文件块；可直接下载、预览、校验。正式文件请在操作系统中整理，钱包通过扫描同步。" })}</p>
        </div>
      </header>

      <SellerPricesSection service={service} onGlobalPricesChange={setGlobalPrices} onSystemPricesChange={setSystemPrices} />

      <BucketsPanel service={service} onChanged={() => void refreshAfterMutation()} />

      <div className="msfile-bucket__tabbed">
        <div className="msfile-bucket__tabs" role="tablist" aria-label={t("msfile.bucket.tabs.label", { defaultValue: "添加文件方式" })}>
          <button
            type="button"
            role="tab"
            id="msfile-bucket-tab-upload"
            aria-selected={acquireTab === "upload"}
            aria-controls="msfile-bucket-panel-upload"
            className={"msfile-bucket__tab" + (acquireTab === "upload" ? " is-active" : "")}
            onClick={() => setAcquireTab("upload")}
          >
            {t("msfile.bucket.tab.upload", { defaultValue: "直接上传" })}
            {uploadBusy ? <span className="msfile-bucket__tab-dot" aria-hidden="true" /> : null}
          </button>
          <button
            type="button"
            role="tab"
            id="msfile-bucket-tab-seed"
            aria-selected={acquireTab === "seed"}
            aria-controls="msfile-bucket-panel-seed"
            className={"msfile-bucket__tab" + (acquireTab === "seed" ? " is-active" : "")}
            onClick={() => setAcquireTab("seed")}
          >
            {t("msfile.bucket.tab.seed", { defaultValue: "通过种子获取" })}
            {seedBusy ? <span className="msfile-bucket__tab-dot" aria-hidden="true" /> : null}
          </button>
        </div>

        <div className="msfile-bucket__panel" role="tabpanel" id="msfile-bucket-panel-upload" aria-labelledby="msfile-bucket-tab-upload" hidden={acquireTab !== "upload"}>
          <label
            className={
              "msfile-bucket__dropzone"
              + (dragActive ? " is-dragging" : "")
              + (!canOperate || uploadBusy ? " is-disabled" : "")
            }
            htmlFor="msfile-bucket-file"
            data-msfile-bucket="dropzone"
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={(event) => { void handleDrop(event); }}
          >
            <input
              id="msfile-bucket-file"
              className="msfile-bucket__file-input"
              type="file"
              disabled={!canOperate || uploadBusy}
              data-msfile-bucket="file-input"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) handleFileChosen(file);
              }}
            />
            <svg className="msfile-bucket__dropzone-icon" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 16V4" />
              <path d="m7 9 5-5 5 5" />
              <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
            </svg>
            <span className="msfile-bucket__dropzone-title">{t("msfile.bucket.dropzone.title", { defaultValue: "拖拽文件或文件夹到这里" })}</span>
            <span className="msfile-bucket__dropzone-hint">{t("msfile.bucket.dropzone.hint", { defaultValue: "也可以点击选择单个文件" })}</span>
          </label>

          <div className="msfile-bucket__upload-actions">
            <label className="msfile-bucket__folder-button" htmlFor="msfile-bucket-folder">
              {t("msfile.bucket.dropzone.selectFolder", { defaultValue: "选择文件夹" })}
            </label>
            <input
              id="msfile-bucket-folder"
              ref={folderInputRef}
              className="msfile-bucket__file-input"
              type="file"
              disabled={!canOperate || uploadBusy}
              data-msfile-bucket="folder-input"
              onChange={(event) => {
                handleFolderChosen(event.target.files);
                event.target.value = "";
              }}
            />
            <span className="msfile-bucket__hint">{t("msfile.bucket.dropzone.folderHint", { defaultValue: "文件夹内各文件按自身名称平铺导入。" })}</span>
          </div>

          {pendingUpload ? (
            <div className="msfile-bucket__pending-name">
              <label htmlFor="msfile-bucket-upload-name">{t("msfile.bucket.upload.fileName", { defaultValue: "文件名" })}</label>
              <input
                id="msfile-bucket-upload-name"
                className="msfile-bucket__control"
                data-testid="msfile-bucket-upload-name"
                value={pendingUpload.fileName}
                disabled={!canOperate || uploadBusy}
                onChange={(event) => setPendingUpload({ ...pendingUpload, fileName: event.target.value })}
                onKeyDown={(event) => { if (event.key === "Enter") confirmPendingUpload(); }}
              />
              <Button size="sm" disabled={!canOperate || uploadBusy} onClick={confirmPendingUpload}>{t("msfile.bucket.upload.confirm", { defaultValue: "上传" })}</Button>
              <Button variant="ghost" size="sm" disabled={uploadBusy} onClick={() => setPendingUpload(null)}>{t("msfile.bucket.action.cancel", { defaultValue: "取消" })}</Button>
            </div>
          ) : null}

          {uploadState.phase === "reading" ? (
            <p className="msfile-bucket__progress" role="status">
              {t("msfile.bucket.upload.reading", { defaultValue: "正在读取文件夹…" })}
            </p>
          ) : null}
          {uploadState.phase === "uploading" ? (
            <div className="msfile-bucket__upload-status">
              <p className="msfile-bucket__progress" role="status">
                {uploadState.total > 1
                  ? t("msfile.bucket.upload.queue", {
                    defaultValue: "正在上传 {{current}}/{{total}}：{{name}}",
                    current: Math.min(uploadState.completed + uploadState.failures.length + 1, uploadState.total),
                    total: uploadState.total,
                    name: uploadState.currentName ?? "",
                  })
                  : t("msfile.bucket.upload.current", { defaultValue: "正在上传：{{name}}", name: uploadState.currentName ?? "" })}
                {uploadState.currentPhase === "hashing" ? (
                  <span className="msfile-bucket__progress-detail">
                    {t("msfile.bucket.upload.hashing", { defaultValue: "正在计算种子摘要…" })}
                    {uploadState.progress ? ` ${formatBytes(uploadState.progress.completedBytes)} / ${formatBytes(uploadState.progress.totalBytes)}` : ""}
                  </span>
                ) : null}
                {uploadState.currentPhase === "storing" ? (
                  <span className="msfile-bucket__progress-detail">
                    {t("msfile.bucket.upload.storing", { defaultValue: "正在写入文件块…" })}
                    {uploadState.progress?.completedBlocks !== undefined && uploadState.progress.totalBlocks !== undefined
                      ? ` ${uploadState.progress.completedBlocks}/${uploadState.progress.totalBlocks}`
                      : ""}
                    {uploadState.progress ? ` (${formatBytes(uploadState.progress.completedBytes)} / ${formatBytes(uploadState.progress.totalBytes)})` : ""}
                  </span>
                ) : null}
              </p>
              <Button variant="ghost" size="sm" onClick={cancelUpload}>{t("msfile.bucket.upload.cancel", { defaultValue: "取消上传" })}</Button>
            </div>
          ) : null}
          {uploadState.phase === "failed" ? (
            <p className="msfile-bucket__error" role="alert">
              {uploadState.failures.length === 1 && uploadState.total === 1
                ? (uploadState.failures[0]?.message ?? t("msfile.bucket.upload.failed", { defaultValue: "上传失败，请重试。" }))
                : uploadState.failures.length > 0
                  ? t("msfile.bucket.upload.failedList", {
                    defaultValue: "{{count}} 个文件上传失败，例如 {{name}}：{{message}}",
                    count: uploadState.failures.length,
                    name: uploadState.failures[0]?.fileName ?? "",
                    message: uploadState.failures[0]?.message ?? "",
                  })
                  : t("msfile.bucket.upload.failed", { defaultValue: "上传失败，请重试。" })}
            </p>
          ) : null}
          {uploadState.phase === "cancelled" ? (
            <p className="msfile-bucket__hint" role="status">
              {uploadState.completed > 0
                ? t("msfile.bucket.upload.cancelledPartial", {
                  defaultValue: "上传已取消；已存入 {{done}} 个文件，未完成的不进入列表。",
                  done: uploadState.completed,
                })
                : t("msfile.bucket.upload.cancelled", { defaultValue: "上传已取消；未完成的块不会进入列表。" })}
            </p>
          ) : null}
        </div>

        <div className="msfile-bucket__panel" role="tabpanel" id="msfile-bucket-panel-seed" aria-labelledby="msfile-bucket-tab-seed" hidden={acquireTab !== "seed"}>
          <MsFileHomeFileWidget trade={trade} seedTab onBusyChange={handleSeedBusyChange} onPurchaseCompleted={() => void refreshAfterMutation()} />
        </div>
      </div>

      {notice ? (
        <p className={notice.kind === "ok" ? "msfile-bucket__ok" : "msfile-bucket__error"} role={notice.kind === "ok" ? "status" : "alert"}>
          {notice.text}
        </p>
      ) : null}
      {busyLabel ? <p className="msfile-bucket__progress" role="status">{busyLabel}</p> : null}

      <section className="msfile-bucket__stored" aria-labelledby="msfile-bucket-stored-title">
        <header className="msfile-bucket__stored-head">
          <h4 id="msfile-bucket-stored-title">{t("msfile.bucket.stored.title", { defaultValue: "已存储内容" })}</h4>
          {listLoaded ? (
            <span className="msfile-bucket__count">
              {t("msfile.bucket.stored.loadedCount", { defaultValue: "已加载 {{count}} 个文件", count: files.length })}
            </span>
          ) : null}
        </header>
        <div className="msfile-bucket__list-toolbar">
          <div className="msfile-bucket__search">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.6-3.6" />
            </svg>
            <input
              type="search"
              value={searchQuery}
              placeholder={t("msfile.bucket.filter.searchPlaceholder", { defaultValue: "搜索文件名" })}
              aria-label={t("msfile.bucket.filter.searchPlaceholder", { defaultValue: "搜索文件名" })}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>
          <label className="msfile-bucket__filter-field">
            <span className="msfile-bucket__filter-label">{t("msfile.bucket.filter.type", { defaultValue: "类型" })}</span>
            <select
              className="msfile-bucket__filter-select"
              value={typeFilter}
              aria-label={t("msfile.bucket.filter.type", { defaultValue: "类型" })}
              onChange={(event) => setTypeFilter(event.target.value)}
            >
              <option value="">{t("msfile.bucket.filter.allTypes", { defaultValue: "全部类型" })}</option>
              {mediaTypes.map((type) => <option key={type} value={type}>{type}</option>)}
            </select>
          </label>
          <label className="msfile-bucket__filter-field">
            <span className="msfile-bucket__filter-label">{t("msfile.bucket.filter.sourceType", { defaultValue: "来源" })}</span>
            <select
              className="msfile-bucket__filter-select"
              value={sourceTypeFilter}
              aria-label={t("msfile.bucket.filter.sourceType", { defaultValue: "来源" })}
              onChange={(event) => setSourceTypeFilter(event.target.value as "" | MsFileSourceType)}
            >
              <option value="">{t("msfile.bucket.filter.sourceAll", { defaultValue: "全部来源" })}</option>
              <option value="import">{sourceTypeLabel("import")}</option>
              <option value="purchase">{sourceTypeLabel("purchase")}</option>
            </select>
          </label>
          <label className="msfile-bucket__filter-field">
            <span className="msfile-bucket__filter-label">{identityFilterLabel}</span>
            <select
              className="msfile-bucket__filter-select"
              value={sourceIdentityFilter}
              aria-label={identityFilterLabel}
              onChange={(event) => setSourceIdentityFilter(event.target.value)}
            >
              <option value="">{t("msfile.bucket.filter.sourceByAll", { defaultValue: "全部", label: identityFilterLabel })}</option>
              {identityOptions.map((key) => <option key={key} value={key}>{resolveSourceLabel(key)}</option>)}
            </select>
          </label>
          <label className="msfile-bucket__filter-field">
            <span className="msfile-bucket__filter-label">{t("msfile.bucket.filter.pricing", { defaultValue: "定价" })}</span>
            <select
              className="msfile-bucket__filter-select"
              value={pricingFilter}
              aria-label={t("msfile.bucket.filter.pricing", { defaultValue: "定价" })}
              onChange={(event) => setPricingFilter(event.target.value as "all" | "priced" | "uniform")}
            >
              <option value="all">{t("msfile.bucket.filter.pricingAll", { defaultValue: "全部" })}</option>
              <option value="priced">{t("msfile.bucket.filter.pricingPriced", { defaultValue: "单独定价" })}</option>
              <option value="uniform">{t("msfile.bucket.filter.pricingUniform", { defaultValue: "统一价" })}</option>
            </select>
          </label>
          <div className="msfile-bucket__size-filter" role="group" aria-label={t("msfile.bucket.filter.size", { defaultValue: "大小 (MiB)" })}>
            <span className="msfile-bucket__filter-label">{t("msfile.bucket.filter.size", { defaultValue: "大小 (MiB)" })}</span>
            <input
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              value={minSizeMiB}
              placeholder={t("msfile.bucket.filter.minSize", { defaultValue: "大于" })}
              aria-label={t("msfile.bucket.filter.minSizeLabel", { defaultValue: "文件尺寸大于（MiB）" })}
              onChange={(event) => setMinSizeMiB(event.target.value)}
            />
            <input
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              value={maxSizeMiB}
              placeholder={t("msfile.bucket.filter.maxSize", { defaultValue: "小于" })}
              aria-label={t("msfile.bucket.filter.maxSizeLabel", { defaultValue: "文件尺寸小于（MiB）" })}
              onChange={(event) => setMaxSizeMiB(event.target.value)}
            />
          </div>
          {filtersActive ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              {t("msfile.bucket.filter.clear", { defaultValue: "清除筛选" })}
            </Button>
          ) : null}
        </div>
        {listPhase === "loading" && files.length === 0 ? (
          <p className="msfile-bucket__hint" role="status">{t("msfile.bucket.list.loading", { defaultValue: "正在读取本浏览器内的种子…" })}</p>
        ) : null}
        {listPhase === "failed" ? (
          <div className="msfile-bucket__error" role="alert">
            <span>{listError?.message ?? t("msfile.bucket.error.default", { defaultValue: "本浏览器存储操作失败，请重试。" })}</span>
            <Button variant="ghost" size="sm" onClick={() => { void refreshAfterMutation(); }}>{t("msfile.bucket.list.retry", { defaultValue: "重试" })}</Button>
          </div>
        ) : null}
        {listEmpty ? (
          filtersActive ? (
            <EmptyState
              title={t("msfile.bucket.filter.empty", { defaultValue: "没有匹配的文件" })}
              description={t("msfile.bucket.filter.emptyHint", { defaultValue: "调整搜索或过滤条件后再试。" })}
              action={<Button variant="ghost" size="sm" onClick={clearFilters}>{t("msfile.bucket.filter.clear", { defaultValue: "清除筛选" })}</Button>}
            />
          ) : (
            <EmptyState
              title={t("msfile.bucket.list.empty", { defaultValue: "还没有已存储的种子" })}
              description={t("msfile.bucket.list.emptyHint", { defaultValue: "将文件或文件夹拖到上方上传；上传完成后会按 MasterSeed 制作种子文件并写入文件块。" })}
            />
          )
        ) : null}
        {files.length > 0 ? <WindowedRows files={files} renderRow={renderFileRow} /> : null}
        {nextCursor ? (
          <div className="msfile-bucket__more-row">
            <Button variant="secondary" size="sm" disabled={listLoadingMore} onClick={loadMore}>
              {t("msfile.bucket.list.loadMore", { defaultValue: "加载更多" })}
            </Button>
          </div>
        ) : null}
      </section>

      {preview ? (
        <Modal
          open
          data-testid="msfile-bucket-preview"
          title={t("msfile.bucket.preview.title", { defaultValue: "文件预览" })}
          closeButtonLabel={t("msfile.bucket.preview.close", { defaultValue: "关闭预览" })}
          onClose={() => {
            if (preview.media) disposeMsFileMediaSessionNow(preview.media.taskToken);
            releasePreview();
          }}
        >
          {preview.kind === "text" ? <pre className="msfile-bucket__text-preview">{preview.text}</pre> : null}
          {preview.kind === "html" && preview.url ? (
            <iframe title={t("msfile.bucket.preview.htmlTitle", { defaultValue: "HTML 安全静态预览" })} src={preview.url} sandbox="" referrerPolicy="no-referrer" className="msfile-bucket__frame-preview" />
          ) : null}
          {preview.kind === "pdf" && preview.url ? (
            <iframe title={t("msfile.bucket.preview.pdfTitle", { defaultValue: "PDF 预览" })} src={preview.url} sandbox="" className="msfile-bucket__frame-preview" />
          ) : null}
          {preview.kind === "image" && preview.url ? <img className="msfile-bucket__image-preview" src={preview.url} alt="" /> : null}
          {preview.media && (preview.kind === "audio" || preview.kind === "video") ? (
            <MsFileMediaPlayer
              compact
              key={preview.media.taskToken}
              taskToken={preview.media.taskToken}
              seedHashHex={preview.seedHashHex}
              sourceId={MSFILE_LOCAL_SOURCE_ID}
              kind={preview.kind}
              filename={preview.media.filename}
              declaredMediaType={preview.media.declaredMediaType}
              fileSizeBytes={preview.media.fileSizeBytes}
              {...preview.media.settings}
              t={t}
            />
          ) : null}
        </Modal>
      ) : null}

      <Modal
        open={infoTarget !== null}
        data-testid="msfile-bucket-info"
        title={t("msfile.bucket.info.title", { defaultValue: "文件信息" })}
        onClose={() => setInfoTarget(null)}
        closeButtonLabel={t("msfile.bucket.action.close", { defaultValue: "关闭" })}
        footer={(
          <div className="msfile-bucket__modal-actions">
            <Button variant="ghost" size="sm" onClick={() => setInfoTarget(null)}>{t("msfile.bucket.action.close", { defaultValue: "关闭" })}</Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!canOperate || busy !== null || infoTarget === null}
              onClick={() => {
                if (!infoTarget) return;
                void (async () => {
                  const result = await handleVerify(infoTarget);
                  if (result.text) setInfoVerify(result);
                })();
              }}
            >
              {t("msfile.bucket.action.verify", { defaultValue: "校验" })}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!canOperate || busy !== null || !infoTarget}
              onClick={() => { if (infoTarget) openEditFile(infoTarget); }}
            >
              {t("msfile.bucket.action.edit", { defaultValue: "编辑" })}
            </Button>
          </div>
        )}
      >
        {infoTarget ? (
          <dl className="msfile-bucket__info-list">
            <dt>{t("msfile.bucket.info.name", { defaultValue: "文件名" })}</dt>
            <dd>{infoTarget.fileName}</dd>
            <dt>{t("msfile.bucket.info.description", { defaultValue: "简介" })}</dt>
            <dd className="msfile-bucket__info-description">{infoTarget.description || "—"}</dd>
            <dt>{t("msfile.bucket.info.source", { defaultValue: "来源" })}</dt>
            <dd>{sourceTypeLabel(infoTarget.sourceType)} · {resolveSourceLabel(infoTarget.sourcePublicKeyHex)}</dd>
            <dt>{t("msfile.bucket.column.type", { defaultValue: "类型" })}</dt>
            <dd><code>{infoTarget.mediaType}</code></dd>
            <dt>{t("msfile.bucket.column.size", { defaultValue: "大小" })}</dt>
            <dd>{formatBytes(infoTarget.fileSizeBytes)}</dd>
            <dt>{t("msfile.bucket.info.blocks", { defaultValue: "块数" })}</dt>
            <dd>{String(infoTarget.blockCount)}</dd>
            <dt>{t("msfile.bucket.info.storedAt", { defaultValue: "存入时间" })}</dt>
            <dd>{new Date(infoTarget.createdAt).toLocaleString(language())}</dd>
            <dt>{t("msfile.bucket.info.seedHash", { defaultValue: "Seed Hash" })}</dt>
            <dd><code className="msfile-bucket__info-hash">{infoTarget.seedHashHex}</code></dd>
            <dt>{t("msfile.bucket.info.pricing", { defaultValue: "定价" })}</dt>
            <dd>{(() => {
              if (!filePricesReady) return "—";
              const override = sellerPriceOf(infoTarget) ?? filePrices[infoTarget.seedHashHex];
              if (override) return t("msfile.bucket.info.pricingPriced", { defaultValue: "单独定价（种子 {{seed}} 聪 / 完整块 {{block}} 聪）", seed: override.seedPriceSatoshis, block: override.fullBlockPriceSatoshis });
              if (systemPrices) return t("msfile.bucket.info.pricingBucketValues", { defaultValue: "系统仓价（种子 {{seed}} 聪 / 完整块 {{block}} 聪）", seed: systemPrices.seedPriceSatoshis, block: systemPrices.fullBlockPriceSatoshis });
              if (globalPrices) return t("msfile.bucket.info.pricingGlobalValues", { defaultValue: "全局价（种子 {{seed}} 聪 / 完整块 {{block}} 聪）", seed: globalPrices.seedPriceSatoshis, block: globalPrices.fullBlockPriceSatoshis });
              return t("msfile.bucket.info.pricingUniform", { defaultValue: "统一价" });
            })()}</dd>
            <dt>{t("msfile.bucket.info.status", { defaultValue: "状态" })}</dt>
            <dd><span>{t("msfile.bucket.info.statusReady", { defaultValue: "正常" })}</span></dd>
            <dt>{t("msfile.bucket.info.locations", { defaultValue: "物理位置" })}</dt>
            <dd>{infoLocationsLoading
              ? "…"
              : infoLocations.length
                ? infoLocations.map((location) => (
                  <span key={`${location.bucketKey}\n${location.relativePath}`} className="msfile-bucket__info-location">
                    {location.bucketName} · <code>{location.relativePath}</code>
                  </span>
                ))
                : "—"}</dd>
          </dl>
        ) : null}
        {infoVerify ? <p className="msfile-bucket__verify-result" role={infoVerify.kind === "ok" ? "status" : "alert"}>{infoVerify.text}</p> : null}
      </Modal>

      <Modal
        open={pricingTarget !== null}
        data-testid="msfile-bucket-file-price"
        title={t("msfile.bucket.filePrice.title", { defaultValue: "文件价格" })}
        onClose={() => setPricingTarget(null)}
        closeButtonLabel={t("msfile.bucket.action.close", { defaultValue: "关闭" })}
        footer={(
          <div className="msfile-bucket__modal-actions">
            <span className="msfile-bucket__pricing-footer-note">
              {pricingTarget && (sellerPriceOf(pricingTarget) ?? filePrices[pricingTarget.seedHashHex])
                ? t("msfile.bucket.filePrice.notePriced", { defaultValue: "恢复统一价后使用系统统一价。" })
                : t("msfile.bucket.filePrice.noteUniform", { defaultValue: "保存后成为单独定价。" })}
            </span>
            {pricingTarget && (sellerPriceOf(pricingTarget) ?? filePrices[pricingTarget.seedHashHex]) ? (
              <Button variant="secondary" size="sm" disabled={filePriceBusy} onClick={() => { void restoreUnifiedFilePrice(); }}>
                {t("msfile.bucket.filePrice.restoreUniform", { defaultValue: "恢复统一价" })}
              </Button>
            ) : null}
            <Button variant="ghost" size="sm" disabled={filePriceBusy} onClick={() => setPricingTarget(null)}>{t("msfile.bucket.action.cancel", { defaultValue: "取消" })}</Button>
            <Button size="sm" disabled={filePriceBusy} onClick={() => { void saveFilePrice(); }}>{t("msfile.bucket.action.save", { defaultValue: "保存" })}</Button>
          </div>
        )}
      >
        {pricingTarget ? (
          <>
            <p className="msfile-bucket__pricing-file">
              {pricingTarget.fileName} · <code title={pricingTarget.seedHashHex}>{shortHex(pricingTarget.seedHashHex)}</code>
            </p>
            <TextInput
              id="msfile-seller-file-seed-price"
              label={t("msfile.settings.seller.seedPrice", { defaultValue: "单个 Seed 售价（聪）" })}
              inputMode="numeric"
              value={filePriceSeedDraft}
              disabled={filePriceBusy}
              error={filePriceSeedError}
              onChange={(event) => setFilePriceSeedDraft(event.currentTarget.value)}
            />
            <TextInput
              id="msfile-seller-file-block-price"
              label={t("msfile.settings.seller.blockPrice", { defaultValue: "完整 256 KiB Block 售价（聪）" })}
              inputMode="numeric"
              value={filePriceBlockDraft}
              disabled={filePriceBusy}
              error={filePriceBlockError}
              onChange={(event) => setFilePriceBlockDraft(event.currentTarget.value)}
            />
            {filePriceError ? <p className="msfile-bucket__verify-result" role="alert">{filePriceError}</p> : null}
          </>
        ) : null}
      </Modal>

      <Modal
        open={editFileTarget !== null}
        title={t("msfile.bucket.action.editTitle", { defaultValue: "编辑介绍" })}
        onClose={() => setEditFileTarget(null)}
        closeButtonLabel={t("msfile.bucket.action.cancel", { defaultValue: "取消" })}
        footer={(
          <div className="msfile-bucket__modal-actions">
            <Button variant="secondary" size="sm" onClick={() => setEditFileTarget(null)}>{t("msfile.bucket.action.cancel", { defaultValue: "取消" })}</Button>
            <Button size="sm" onClick={() => { void confirmEdit(); }}>{t("msfile.bucket.action.save", { defaultValue: "保存" })}</Button>
          </div>
        )}
      >
        <p>{t("msfile.bucket.action.editBody", { defaultValue: "修改此文件的注释。文件名请在操作系统中修改，钱包将在扫描时同步。" })}</p>
        <div className="msfile-bucket__field">
          <label htmlFor="msfile-bucket-edit-description">{t("msfile.bucket.action.editDescription", { defaultValue: "简介" })}</label>
          <textarea
            id="msfile-bucket-edit-description"
            className="msfile-bucket__control"
            rows={3}
            value={editDescription}
            onChange={(event) => { setEditDescription(event.target.value); setEditDescriptionTouched(true); }}
          />
          <p className="msfile-bucket__hint">{t("msfile.bucket.action.editDescriptionSyncHint", { defaultValue: "启用采集后，文件名和注释会同步到搜索服务器；在操作系统中改名或修改备注后会重新上报。" })}</p>
        </div>
        {editError ? <p className="msfile-bucket__error" role="alert">{editError}</p> : null}
      </Modal>
    </section>
  );
}
