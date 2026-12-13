import { BITFS_WINDOW_CAPABILITY, type BitfsWindowService } from "../windowService.js";
import { useCallback, useEffect, useRef, useState } from "react";
import {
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
import { useMsFileResources } from "../../MsFileResourceContext.js";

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

export function useBitfsSettings() {
  const { t } = usePluginI18n();
  const service = useOptionalPluginCapability(BITFS_WINDOW_CAPABILITY);
  const walletState = useWalletState();
  // 缺省值按钱包网络查询；身份未知时不猜测网络，显示切换中。
  const network = walletState.snapshot().activeKeyIdentity?.bsvNetwork;
  const walletNetwork: BsvNetwork | undefined = network === "main" || network === "test" ? network : undefined;
  return { t, service, walletNetwork };
}

export function useArbitrationService({ endpoint, service }: { endpoint: MsFileArbitrationService; service: BitfsWindowService }) {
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

  return { endpoint, t, testing, canTest: !!service.testArbitrationService, test, info, error };
}

export function useBitfsSettingsForm({ service, network }: { service: BitfsWindowService; network: BsvNetwork }) {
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
  function editSeller(field: keyof MsFileSellerSettings, value: string) {
    setSellerDraft(current => ({
      ...current, [field]: typeof current[field] === "number" ? Number(value) : value,
    }));
  }

  function editBuyer(field: keyof BitfsBuyerSettingsDraft, value: string | boolean) {
    setBitfsBuyerDraft(current => ({ ...current, [field]: value }));
  }

  return {
    service, t, error, statusMessage, sellerStatus, sellerStatusLabel: SELLER_RUNTIME_STATUS_LABELS[sellerStatus],
    snapshot, sellerDraft, sellerArbitersDraft, bitfsBuyerDraft,
    editSeller, setSellerArbitersDraft, editBuyer, saveSellerSettings, saveBitfsBuyerSettings,
  };
}
