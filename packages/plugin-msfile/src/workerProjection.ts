import type { WindowP2pExecutorConcurrencyConfig } from "@keymaster/contracts/window-p2p";
import { msFileDefaultSellerSettings, msFileReadConcurrencyDefaults, getMsFileBuyerDefaults, normalizeMsFileReadConcurrencySettings, type BsvNetwork, type MsFileReadConcurrencySettings, type CoordinatorMsFileStateEvent } from "@keymaster/contracts";
import { buildWindowP2pConcurrencyConfig } from "./executorTransport.js";
export function createMsFileWorkerProjection(ports: {
  session(): { epoch: string; unlocked: boolean };
  service(): { describeState(): Omit<CoordinatorMsFileStateEvent, "topic" | "type" | "msfileRevision" | "sessionEpoch"> } | undefined;
  /** 当前钱包网络；缺省值查询显式传递。创建可能早于钱包就绪，首次需要缺省时才调用。 */
  network(): BsvNetwork;
  configChanged(): Promise<unknown>; pump(): void; publish(event: CoordinatorMsFileStateEvent): void;
}) {
  let msfileRevision = 0;

  let lastMsFileState: CoordinatorMsFileStateEvent | undefined;

  // 创建可能早于钱包就绪：初始并发缺省不在创建时解析，首次需要时按显式网络查询。
  let msfileReadConcurrencySettings: MsFileReadConcurrencySettings | undefined;
  function concurrency(): MsFileReadConcurrencySettings {
    if (!msfileReadConcurrencySettings) msfileReadConcurrencySettings = msFileReadConcurrencyDefaults(ports.network());
    return msfileReadConcurrencySettings;
  }

  let windowP2pExecutorConfigVersion = 0;

  let windowP2pExecutorConfigSignature: string | undefined;

  let windowP2pExecutorConcurrencyConfig: WindowP2pExecutorConcurrencyConfig | undefined;
  function executorConfig(): WindowP2pExecutorConcurrencyConfig {
    if (!windowP2pExecutorConcurrencyConfig) {
      windowP2pExecutorConcurrencyConfig = buildWindowP2pConcurrencyConfig(concurrency(), windowP2pExecutorConfigVersion);
    }
    return windowP2pExecutorConcurrencyConfig;
  }

  function emitMsFileState(): void {
    msfileRevision += 1;
    const state = ports.service()?.describeState();
    const fallbackConcurrency = concurrency();
    const event: CoordinatorMsFileStateEvent = {
      topic: "msfile.state",
      type: "msfile.state.changed",
      msfileRevision,
      sessionEpoch: ports.session().epoch,
      status: state?.status ?? (ports.session().unlocked ? "unconfigured" : "unavailable"),
      supplierGeneration: state?.supplierGeneration ?? 0,
      globalSettings: state?.globalSettings ?? null,
      mediaBlockReadConcurrency: state?.mediaBlockReadConcurrency ?? fallbackConcurrency.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: state?.globalSeedReadConcurrency ?? fallbackConcurrency.globalSeedReadConcurrency,
      globalBlockReadConcurrency: state?.globalBlockReadConcurrency ?? fallbackConcurrency.globalBlockReadConcurrency,
      globalStatConcurrency: state?.globalStatConcurrency ?? fallbackConcurrency.globalStatConcurrency,
      sellerSettings: state?.sellerSettings ?? { ...msFileDefaultSellerSettings(ports.network()), supportedArbiterPublicKeys: [] },
      buyerMaxFullBlockPriceSatoshis: state?.buyerMaxFullBlockPriceSatoshis ?? getMsFileBuyerDefaults(ports.network()).maxFullBlockPriceSatoshis,
      sellerRuntimeStatus: state?.sellerRuntimeStatus ?? (ports.session().unlocked ? "waiting-dependency" : "waiting-unlock"),
      pendingApprovals: state?.pendingApprovals ?? []
    };
    const nextConcurrency = normalizeMsFileReadConcurrencySettings(event) ?? fallbackConcurrency;
    const nextSignature = JSON.stringify(nextConcurrency);
    if (nextSignature !== windowP2pExecutorConfigSignature) {
      msfileReadConcurrencySettings = nextConcurrency;
      windowP2pExecutorConfigSignature = nextSignature;
      windowP2pExecutorConfigVersion += 1;
      windowP2pExecutorConcurrencyConfig = buildWindowP2pConcurrencyConfig(nextConcurrency, windowP2pExecutorConfigVersion);
      void ports.configChanged().catch(() => undefined);
      ports.pump();
    }
    lastMsFileState = event;
    ports.publish(event);
  }
  return {
    get msfileRevision() { return msfileRevision; }, set msfileRevision(value: typeof msfileRevision) { msfileRevision = value; },
    get lastMsFileState() { return lastMsFileState; }, set lastMsFileState(value: typeof lastMsFileState) { lastMsFileState = value; },
    get msfileReadConcurrencySettings() { return concurrency(); }, set msfileReadConcurrencySettings(value: MsFileReadConcurrencySettings) { msfileReadConcurrencySettings = value; },
    get windowP2pExecutorConfigVersion() { return windowP2pExecutorConfigVersion; }, set windowP2pExecutorConfigVersion(value: typeof windowP2pExecutorConfigVersion) { windowP2pExecutorConfigVersion = value; windowP2pExecutorConcurrencyConfig = undefined; },
    get windowP2pExecutorConfigSignature() { return windowP2pExecutorConfigSignature ?? JSON.stringify(concurrency()); }, set windowP2pExecutorConfigSignature(value: string) { windowP2pExecutorConfigSignature = value; },
    get windowP2pExecutorConcurrencyConfig() { return executorConfig(); }, set windowP2pExecutorConcurrencyConfig(value: WindowP2pExecutorConcurrencyConfig) { windowP2pExecutorConcurrencyConfig = value; },
    emitMsFileState,
  };
}
