import { BITFS_WINDOW_CAPABILITY, type BitfsWindowService } from "./bitfs/windowService.js";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  MSFILE_BITFS_BUYER_LIMITS,
  msFileBitfsBuyerSettingsDefault,
  msFileDefaultSellerSettings,
  normalizeMsFileBitfsBuyerSettings,
  normalizeMsFileSellerSettings,
  type BsvNetwork,
  type MsFileArbitrationConnectionStatus,
  type MsFileArbitrationService,
  type MsFileBitfsBuyerSettings,
  type MsFileSellerRuntimeStatus,
  type MsFileSellerSettings,
  type BitfsSettingsSnapshot,
} from "@keymaster/contracts";
import { useOptionalPluginCapability } from "webloom-framework/react";
import { usePluginI18n, useOptionalResourceSelector, useWalletState } from "@keymaster/runtime";
import { Button, PageHeader } from "@keymaster/ui";
import { ArbitrationPanel } from "./ArbitrationPanel.js";
import { useMsFileResources } from "./MsFileResourceContext.js";

type BitfsBuyerSettingsDraft = Omit<MsFileBitfsBuyerSettings, "maxConcurrentDownloads" | "refundDelayBlocks" | "poolBlocks" | "streamSeedPoolBlocks" | "schedulerTotalSeats" | "schedulerSeatsPerSeller" | "schedulerFloatingSeats" | "schedulerRequestTimeoutMs"> & {
  maxConcurrentDownloads: string;
  refundDelayBlocks: string;
  poolBlocks: string;
  streamSeedPoolBlocks: string;
  schedulerTotalSeats: string;
  schedulerSeatsPerSeller: string;
  schedulerFloatingSeats: string;
  schedulerRequestTimeoutMs: string;
};

/** 卖方状态缺省文案；正式界面优先使用 i18n 资源。 */
const SELLER_RUNTIME_STATUS_LABELS: Record<MsFileSellerRuntimeStatus, string> = {
  "waiting-unlock": "等待解锁",
  "waiting-dependency": "等待依赖就绪",
  "indexing": "正在建立本地索引",
  "configuration-error": "配置不完整",
  "ready": "可以接单",
  "selling": "正在销售",
  "degraded": "依赖暂不可用",
};

export function BitfsSettings() {
  const { t } = usePluginI18n();
  const service = useOptionalPluginCapability(BITFS_WINDOW_CAPABILITY);
  const walletState = useWalletState();
  // 缺省值按钱包网络查询；身份未知时不猜测网络，显示切换中。
  const network = walletState.snapshot().activeKeyIdentity?.bsvNetwork;
  const walletNetwork: BsvNetwork | undefined = network === "main" || network === "test" ? network : undefined;
  return (
    <div className="msfile-settings-page">
      <PageHeader
        title={t("bitfs.settings.title", { defaultValue: "BitFS" })}
        description={t("bitfs.settings.description", {
          defaultValue: "Configure selling prices and automatic buying for BitFS files."
        })}
      />
      {service && walletNetwork ? <BitfsSettingsForm key={walletNetwork} service={service} network={walletNetwork} /> : (
        <p className="msfile-settings__unavailable">
          {service
            ? t("background.settings.switching", { defaultValue: "钱包切换中，请稍候。" })
            : t("bitfs.settings.unavailable", { defaultValue: "BitFS is unavailable." })}
        </p>
      )}
    </div>
  );
}

function ArbitrationServiceRow({ endpoint, service }: { endpoint: MsFileArbitrationService; service: BitfsWindowService }) {
  const { t } = usePluginI18n();
  const request = useRef<AbortController>();
  const [info, setInfo] = useState<MsFileArbitrationConnectionStatus>();
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    setTesting(false);
    setInfo(undefined);
    setError("");
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [service]);

  async function test() {
    if (request.current || !service.testArbitrationService) return;
    const controller = new AbortController();
    request.current = controller;
    setTesting(true);
    setInfo(undefined);
    setError("");
    try {
      const result = await service.testArbitrationService(endpoint, controller.signal);
      if (!controller.signal.aborted) setInfo(result);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request.current === controller) {
        request.current = undefined;
        setTesting(false);
      }
    }
  }

  return <div className="msfile-settings__arbitration-service">
    <div className="msfile-settings__section-actions">
      <strong>{endpoint.name}</strong>
      <Button variant="secondary" size="sm" type="button" disabled={testing || !service.testArbitrationService} onClick={() => void test()}>
        {t(testing ? "msfile.settings.arbitration.testing" : "msfile.settings.arbitration.test")}
      </Button>
    </div>
    <p><code>{endpoint.publicKeyHex}</code></p>
    <p><code>{endpoint.address}</code></p>
    {info?.connected && <p role="status">{t("msfile.settings.arbitration.success")}</p>}
    {error && <p role="alert">{t("msfile.settings.arbitration.failure", { error })}</p>}
  </div>;
}

function BitfsSettingsForm({ service, network }: { service: BitfsWindowService; network: BsvNetwork }) {
  const sellerDefaults = msFileDefaultSellerSettings(network);
  const buyerDefaults = msFileBitfsBuyerSettingsDefault(network);
  const { t } = usePluginI18n();
  const reader = useMsFileResources();
  const settingsChanged = useOptionalResourceSelector<unknown, number>(
    reader, "bitfs.status", [], snapshot => snapshot.revision, 0,
  );
  const [snapshot, setSnapshot] = useState<BitfsSettingsSnapshot | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initialSellerRef = useRef<MsFileSellerSettings | null>(null);
  const initialBuyerRef = useRef<MsFileBitfsBuyerSettings | null>(null);
  const [sellerDraft, setSellerDraft] = useState<MsFileSellerSettings>({
    ...sellerDefaults,
    supportedArbiterPublicKeys: [],
  });
  const [sellerArbitersDraft, setSellerArbitersDraft] = useState("");
  const [bitfsBuyerDraft, setBitfsBuyerDraft] = useState<BitfsBuyerSettingsDraft>({
    ...buyerDefaults,
    maxConcurrentDownloads: String(buyerDefaults.maxConcurrentDownloads),
    refundDelayBlocks: String(buyerDefaults.refundDelayBlocks),
    poolBlocks: String(buyerDefaults.poolBlocks),
    streamSeedPoolBlocks: String(buyerDefaults.streamSeedPoolBlocks),
    schedulerTotalSeats: String(buyerDefaults.schedulerTotalSeats),
    schedulerSeatsPerSeller: String(buyerDefaults.schedulerSeatsPerSeller),
    schedulerFloatingSeats: String(buyerDefaults.schedulerFloatingSeats),
    schedulerRequestTimeoutMs: String(buyerDefaults.schedulerRequestTimeoutMs),
  });

  const reload = useCallback(async () => {
    try {
      const nextSnapshot = await service.getSettingsSnapshot();
      setSnapshot(nextSnapshot);
      // 固定仲裁方只参与运行，比较和编辑都使用用户可修改的公钥。
      const fixed = new Set(nextSnapshot.arbitrationServices.map(service => service.publicKeyHex));
      const editableKeys = nextSnapshot.sellerSettings.supportedArbiterPublicKeys.filter(key => !fixed.has(key));
      initialSellerRef.current = { ...nextSnapshot.sellerSettings, supportedArbiterPublicKeys: editableKeys };
      setSellerDraft(initialSellerRef.current);
      setSellerArbitersDraft(editableKeys.join("\n"));
      const buyerSettings = await service.getBitfsBuyerSettings?.() ?? { ...buyerDefaults };
      initialBuyerRef.current = { ...buyerSettings };
      setBitfsBuyerDraft({
        ...buyerSettings,
        maxConcurrentDownloads: String(buyerSettings.maxConcurrentDownloads),
        refundDelayBlocks: String(buyerSettings.refundDelayBlocks),
        poolBlocks: String(buyerSettings.poolBlocks),
        streamSeedPoolBlocks: String(buyerSettings.streamSeedPoolBlocks),
        schedulerTotalSeats: String(buyerSettings.schedulerTotalSeats),
        schedulerSeatsPerSeller: String(buyerSettings.schedulerSeatsPerSeller),
        schedulerFloatingSeats: String(buyerSettings.schedulerFloatingSeats),
        schedulerRequestTimeoutMs: String(buyerSettings.schedulerRequestTimeoutMs),
      });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [service]);

  useEffect(() => {
    void reload();
  }, [reload, settingsChanged]);

  async function saveSellerSettings() {
    setError(null);
    setStatusMessage(null);
    const candidate = normalizeMsFileSellerSettings(network, {
      ...sellerDraft,
      supportedArbiterPublicKeys: sellerArbitersDraft.split("\n").map((value) => value.trim().toLowerCase()).filter(Boolean),
    });
    if (!candidate) {
      setError(t("msfile.settings.sellerInvalid"));
      return;
    }
    // 仅提交用户明确修改的字段：与打开页面时的生效值逐字段比较，未改不动。
    const initial = initialSellerRef.current;
    const patch: Partial<MsFileSellerSettings> = {};
    if (initial) {
      for (const key of Object.keys(candidate) as (keyof MsFileSellerSettings)[]) {
        const a = JSON.stringify((candidate as unknown as Record<string, unknown>)[key]);
        const b = JSON.stringify((initial as unknown as Record<string, unknown>)[key]);
        if (a !== b) (patch as unknown as Record<string, unknown>)[key] = (candidate as unknown as Record<string, unknown>)[key];
      }
      if (Object.keys(patch).length === 0) return;
    } else return;
    try {
      await service.updateSellerSettings(patch);
      await reload();
      setStatusMessage("卖方设置已保存。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  async function saveBitfsBuyerSettings() {
    setError(null);
    setStatusMessage(null);
    const candidate = normalizeMsFileBitfsBuyerSettings(network, {
      ...bitfsBuyerDraft,
      maxConcurrentDownloads: Number(bitfsBuyerDraft.maxConcurrentDownloads),
      refundDelayBlocks: Number(bitfsBuyerDraft.refundDelayBlocks),
      poolBlocks: Number(bitfsBuyerDraft.poolBlocks),
      streamSeedPoolBlocks: Number(bitfsBuyerDraft.streamSeedPoolBlocks),
      schedulerTotalSeats: Number(bitfsBuyerDraft.schedulerTotalSeats),
      schedulerSeatsPerSeller: Number(bitfsBuyerDraft.schedulerSeatsPerSeller),
      schedulerFloatingSeats: Number(bitfsBuyerDraft.schedulerFloatingSeats),
      schedulerRequestTimeoutMs: Number(bitfsBuyerDraft.schedulerRequestTimeoutMs),
    });
    if (!candidate) {
      setError(t("msfile.settings.buyerInvalid"));
      return;
    }
    if (!service.updateBitfsBuyerSettings) {
      setError(t("msfile.settings.buyerUnavailable"));
      return;
    }
    const initial = initialBuyerRef.current;
    const patch: Partial<MsFileBitfsBuyerSettings> = {};
    if (initial) {
      for (const key of Object.keys(candidate) as (keyof MsFileBitfsBuyerSettings)[]) {
        const a = JSON.stringify((candidate as unknown as Record<string, unknown>)[key]);
        const b = JSON.stringify((initial as unknown as Record<string, unknown>)[key]);
        if (a !== b) (patch as unknown as Record<string, unknown>)[key] = (candidate as unknown as Record<string, unknown>)[key];
      }
      if (Object.keys(patch).length === 0) return;
    } else return;
    try {
      await service.updateBitfsBuyerSettings(patch);
      initialBuyerRef.current = { ...candidate };
      setBitfsBuyerDraft({
        ...candidate,
        maxConcurrentDownloads: String(candidate.maxConcurrentDownloads),
        refundDelayBlocks: String(candidate.refundDelayBlocks),
        poolBlocks: String(candidate.poolBlocks),
        streamSeedPoolBlocks: String(candidate.streamSeedPoolBlocks),
        schedulerTotalSeats: String(candidate.schedulerTotalSeats),
        schedulerSeatsPerSeller: String(candidate.schedulerSeatsPerSeller),
        schedulerFloatingSeats: String(candidate.schedulerFloatingSeats),
        schedulerRequestTimeoutMs: String(candidate.schedulerRequestTimeoutMs),
      });
      setStatusMessage("BitFS 买方设置已保存。已开始的购买沿用任务创建时固定的调度设置。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const sellerStatus = snapshot?.sellerRuntimeStatus ?? "waiting-dependency";
  return (
    <section className="msfile-settings" aria-label={t("bitfs.settings.title", { defaultValue: "BitFS" })}>
      {error && <p className="msfile-settings__feedback is-error" role="alert">{error}</p>}
      {statusMessage && <p className="msfile-settings__feedback is-success" role="status">{statusMessage}</p>}
      <section className="msfile-settings__section" id="msfile-selling" aria-labelledby="msfile-selling-title">
        <header className="msfile-settings__section-header">
          <div>
            <h2 id="msfile-selling-title">{t("msfile.settings.section.seller", { defaultValue: "出售本地文件" })}</h2>
            <p>{t("msfile.settings.section.seller.desc", { defaultValue: "设置 BitFS 本地文件的售价和交易条件。" })}</p>
          </div>
          <span className={`msfile-settings__status is-${sellerStatus}`}>
            {t(`msfile.settings.seller.status.${sellerStatus}`, {
              defaultValue: SELLER_RUNTIME_STATUS_LABELS[sellerStatus]
            })}
          </span>
        </header>
        <div className="msfile-settings__callout">
          <p>{t("msfile.settings.seller.degraded", {
            defaultValue: "“依赖暂不可用”表示 BitFS 卖方协议或 Window 传输尚未就绪，此时不会对外报价。"
          })}</p>
        </div>
        <div className="msfile-settings__form-grid">
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-seed-price">{t("msfile.settings.seller.seedPrice", { defaultValue: "单个 Seed 售价（聪）" })}</label>
            <input
              id="msfile-seller-seed-price"
              className="msfile-settings__control"
              inputMode="numeric"
              value={sellerDraft.seedPriceSatoshis}
              onChange={(event) => setSellerDraft((current) => ({ ...current, seedPriceSatoshis: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-block-price">{t("msfile.settings.seller.blockPrice", { defaultValue: "完整 256 KiB Block 售价（聪）" })}</label>
            <input
              id="msfile-seller-block-price"
              className="msfile-settings__control"
              inputMode="numeric"
              value={sellerDraft.fullBlockPriceSatoshis}
              onChange={(event) => setSellerDraft((current) => ({ ...current, fullBlockPriceSatoshis: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-max-blocks">{t("msfile.settings.seller.maxBlocksPerBatch", { defaultValue: "静态文件每批最多出售的块数（1–64）" })}</label>
            <input id="msfile-seller-max-blocks" className="msfile-settings__control" type="number" min={1} max={64}
              value={sellerDraft.maxBlocksPerBatch}
              onChange={(event) => setSellerDraft((current) => ({ ...current, maxBlocksPerBatch: Number(event.target.value) }))} />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-streamseed-max-blocks">{t("msfile.settings.seller.streamSeedMaxBlocksPerBatch", { defaultValue: "StreamSeed 每批最多出售的块数（1–64）" })}</label>
            <input id="msfile-seller-streamseed-max-blocks" className="msfile-settings__control" type="number" min={1} max={64}
              value={sellerDraft.streamSeedMaxBlocksPerBatch}
              onChange={(event) => setSellerDraft((current) => ({ ...current, streamSeedMaxBlocksPerBatch: Number(event.target.value) }))} />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-quote-lifetime">{t("msfile.settings.seller.quoteLifetime", { defaultValue: "报价有效时间（秒，30–86400）" })}</label>
            <input
              id="msfile-seller-quote-lifetime"
              className="msfile-settings__control"
              type="number"
              min={30}
              max={86400}
              value={sellerDraft.quoteLifetimeSeconds}
              onChange={(event) => setSellerDraft((current) => ({ ...current, quoteLifetimeSeconds: Number(event.target.value) }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-max-sales">{t("msfile.settings.seller.maxSales", { defaultValue: "同时销售会话上限（1–16）" })}</label>
            <input
              id="msfile-seller-max-sales"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={16}
              value={sellerDraft.maxConcurrentSales}
              onChange={(event) => setSellerDraft((current) => ({ ...current, maxConcurrentSales: Number(event.target.value) }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-seller-min-refund-blocks">{t("msfile.settings.seller.minRefundDelayBlocks", { defaultValue: "接受买方费用池的最低剩余区块数" })}</label>
            <input
              id="msfile-seller-min-refund-blocks"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={499_999_999}
              step={1}
              value={sellerDraft.minRefundDelayBlocks}
              onChange={(event) => setSellerDraft((current) => ({ ...current, minRefundDelayBlocks: Number(event.target.value) }))}
            />
            <p>{t("msfile.settings.seller.minRefundDelayBlocksHint", { defaultValue: "收到开池请求时检查。剩余区块数低于此值就拒绝开池；已签出的开池响应仍按原证据恢复。" })}</p>
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-payment-timeout">{t("msfile.settings.paymentWait")}</label>
            <input id="msfile-payment-timeout" type="number" min={1} max={86400} value={sellerDraft.paymentTimeoutSeconds}
              onChange={event => setSellerDraft(current => ({ ...current, paymentTimeoutSeconds: Number(event.target.value) }))} />
            <p>{t("msfile.settings.paymentWaitHelp")}</p>
          </div>
          <div className="msfile-settings__field is-wide">
            <strong>{t("msfile.settings.fixedArbitrator")}</strong>
            {(snapshot?.arbitrationServices ?? []).map(endpoint => (
              <ArbitrationServiceRow key={JSON.stringify([endpoint.publicKeyHex, endpoint.address])} endpoint={endpoint} service={service} />
            ))}
            {snapshot?.arbitrationServices.length === 0 && <p>{t("msfile.settings.arbitratorMissing")}</p>}
          </div>
          <div className="msfile-settings__field is-wide">
            <label htmlFor="msfile-seller-arbiters">{t("msfile.settings.seller.arbiters", { defaultValue: "额外接受的仲裁方压缩公钥（每行一个）" })}</label>
            <textarea
              id="msfile-seller-arbiters"
              className="msfile-settings__control"
              rows={4}
              value={sellerArbitersDraft}
              onChange={(event) => setSellerArbitersDraft(event.target.value)}
            />
          </div>
        </div>
        <div className="msfile-settings__section-actions">
          <Button disabled={!snapshot} onClick={() => void saveSellerSettings()}>{t("msfile.settings.seller.save", { defaultValue: "保存卖方设置" })}</Button>
        </div>
      </section>
      <ArbitrationPanel service={service} role="seller" />

      <section className="msfile-settings__section" id="msfile-buying" aria-labelledby="msfile-buying-title">
        <header className="msfile-settings__section-header">
          <div>
            <h2 id="msfile-buying-title">{t("msfile.settings.bitfsBuyer.title", { defaultValue: "BitFS 买方自动购买" })}</h2>
            <p>
              {t("msfile.settings.bitfsBuyer.hint", { defaultValue: "自动购买默认关闭。启用后只在完整 Block 单价不高于下方上限时自动开始；该上限按单块计算，不限制文件总价。强制下载仍由每个文件任务单独决定；单文件卖家数决定同时参与传输的费用池数量。" })}
            </p>
          </div>
        </header>
        <div className="msfile-settings__form-grid">
          <label className="msfile-settings__checkbox is-wide">
            <input
              type="checkbox"
              checked={bitfsBuyerDraft.buyerAutoPurchaseEnabled}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, buyerAutoPurchaseEnabled: event.target.checked }))}
            />
            <span>{t("msfile.settings.bitfsBuyer.enabled", { defaultValue: "允许合格报价自动开始购买" })}</span>
          </label>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-maxBlockPrice">{t("msfile.settings.bitfsBuyer.maxBlockPrice", { defaultValue: "自动购买完整 Block 最高价（聪）" })}</label>
            <input
              id="msfile-buyer-maxBlockPrice"
              className="msfile-settings__control"
              inputMode="numeric"
              value={bitfsBuyerDraft.maxFullBlockPriceSatoshis}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, maxFullBlockPriceSatoshis: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-concurrency">{t("msfile.settings.bitfsBuyer.concurrency", { defaultValue: "同时购买文件任务数（1–16）" })}</label>
            <input
              id="msfile-buyer-concurrency"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.maxConcurrentDownloads}
              value={bitfsBuyerDraft.maxConcurrentDownloads}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, maxConcurrentDownloads: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-poolBlocks">{t("msfile.settings.bitfsBuyer.poolBlocks", { defaultValue: "静态文件每批最多购买的块数（1–64）" })}</label>
            <input
              id="msfile-buyer-poolBlocks"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.poolBlocks}
              value={bitfsBuyerDraft.poolBlocks}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, poolBlocks: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-streamSeedPoolBlocks">{t("msfile.settings.bitfsBuyer.streamSeedPoolBlocks", { defaultValue: "StreamSeed 每批最多购买的块数（1–64）" })}</label>
            <input id="msfile-buyer-streamSeedPoolBlocks" className="msfile-settings__control" type="number" min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.poolBlocks} value={bitfsBuyerDraft.streamSeedPoolBlocks}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, streamSeedPoolBlocks: event.target.value }))} />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-seatsPerSeller">{t("msfile.settings.bitfsBuyer.schedulerSeatsPerSeller", { defaultValue: "调度器：每个卖家的并行下载席位（1–16）" })}</label>
            <input
              id="msfile-buyer-seatsPerSeller"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.schedulerSeatsPerSeller}
              value={bitfsBuyerDraft.schedulerSeatsPerSeller}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, schedulerSeatsPerSeller: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-totalSeats">{t("msfile.settings.bitfsBuyer.schedulerTotalSeats", { defaultValue: "调度器：任务内总席位（2–16）" })}</label>
            <input
              id="msfile-buyer-totalSeats"
              className="msfile-settings__control"
              type="number"
              min={2}
              max={MSFILE_BITFS_BUYER_LIMITS.schedulerTotalSeats}
              value={bitfsBuyerDraft.schedulerTotalSeats}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, schedulerTotalSeats: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-floatingSeats">{t("msfile.settings.bitfsBuyer.schedulerFloatingSeats", { defaultValue: "调度器：浮动位（未测速卖家上限）" })}</label>
            <input
              id="msfile-buyer-floatingSeats"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.schedulerTotalSeats - 1}
              value={bitfsBuyerDraft.schedulerFloatingSeats}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, schedulerFloatingSeats: event.target.value }))}
            />
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-schedulerRequestTimeoutMs">{t("msfile.settings.bitfsBuyer.schedulerRequestTimeoutMs", { defaultValue: "调度器：请求停摆超时（毫秒，100–60000）" })}</label>
            <input
              id="msfile-buyer-schedulerRequestTimeoutMs"
              className="msfile-settings__control"
              type="number"
              min={100}
              max={MSFILE_BITFS_BUYER_LIMITS.schedulerRequestTimeoutMs}
              step={1}
              value={bitfsBuyerDraft.schedulerRequestTimeoutMs}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, schedulerRequestTimeoutMs: event.target.value }))}
            />
            <p>{t("msfile.settings.bitfsBuyer.schedulerRequestTimeoutMsHint", { defaultValue: "连续这么久没有新字节即判停摆。仅用于新建任务，已开始的购买沿用创建时的值。" })}</p>
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-schedulerMode">{t("msfile.settings.bitfsBuyer.schedulerMode", { defaultValue: "下载调度器" })}</label>
            <select
              id="msfile-buyer-schedulerMode"
              className="msfile-settings__control"
              value={bitfsBuyerDraft.schedulerMode}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, schedulerMode: event.target.value as MsFileBitfsBuyerSettings["schedulerMode"] }))}
            >
              <option value="on">{t("msfile.settings.bitfsBuyer.schedulerMode.on", { defaultValue: "开启（下载策略器）" })}</option>
              <option value="off">{t("msfile.settings.bitfsBuyer.schedulerMode.off", { defaultValue: "关闭（停止新购买）" })}</option>
            </select>
          </div>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-buyer-refundDelayBlocks">{t("msfile.settings.bitfsBuyer.refundDelayBlocks", { defaultValue: "费用池退款等待区块数" })}</label>
            <input
              id="msfile-buyer-refundDelayBlocks"
              className="msfile-settings__control"
              type="number"
              min={1}
              max={MSFILE_BITFS_BUYER_LIMITS.refundDelayBlocks}
              step={1}
              value={bitfsBuyerDraft.refundDelayBlocks}
              onChange={(event) => setBitfsBuyerDraft((current) => ({ ...current, refundDelayBlocks: event.target.value }))}
            />
            <p>{t("msfile.settings.bitfsBuyer.refundDelayBlocksHint", { defaultValue: "从开池时的区块高度起计算。仅影响新费用池，已开池的退款到期高度保持不变。" })}</p>
          </div>
        </div>
        <div className="msfile-settings__section-actions">
          <Button onClick={() => void saveBitfsBuyerSettings()}>
            {t("msfile.settings.bitfsBuyer.save", { defaultValue: "保存 BitFS 买方设置" })}
          </Button>
        </div>
      </section>

    </section>
  );
}
