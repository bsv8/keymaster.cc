import type { CoordinatorClientRequest, CoordinatorMsFileControl, CoordinatorResponse, MsFileVolume, PluginDatabaseConnection } from "@keymaster/contracts";
import { isValidMsFileHashHex } from "@keymaster/contracts";
import { collectorForOwner, type CollectorHostDeps } from "./collector/collectorHost.js";
import { MsFileServiceError } from "./msfileErrors.js";
import type { MsFileServiceImpl } from "./msfileService.js";

const FILE_WRITES = new Set<CoordinatorMsFileControl["type"]>([
  "settings.sellerSystemPrices.update",
  "settings.sellerSystemPrices.reset",
  "settings.sellerFilePrices.update",
  "settings.sellerFilePrices.reset",
  "settings.readConcurrency.update",
  "settings.readConcurrency.reset",
  "collector.notify-stored",
  "collector.config.update",
]);

export function isMsfileMutationControl(control: CoordinatorMsFileControl): boolean {
  return FILE_WRITES.has(control.type);
}

export function createMsfileControl(deps: {
  session(): { vaultStatus: string; sessionEpoch: string; activePublicKeyHex?: string };
  service(): MsFileServiceImpl | undefined;
  ensureService(): Promise<MsFileServiceImpl>;
  database(): PluginDatabaseConnection | (() => Promise<PluginDatabaseConnection> | PluginDatabaseConnection);
  content(): MsFileVolume;
  crypto(owner: string): ReturnType<CollectorHostDeps["crypto"]>;
  settingsService(): import("@keymaster/contracts").SettingsService;
  defaultCollectorEnabled(): boolean;
  defaultCollectorEndpoint(): string;
  diagnosticsEnabled(): boolean;
}) {
  let writes = Promise.resolve();
  const msfileError = (message: string) => new MsFileServiceError("msfile_unavailable", message);
  async function run(
    request: Extract<CoordinatorClientRequest, { kind: "msfile.control" }>,
    signal?: AbortSignal,
  ): Promise<CoordinatorResponse> {
    const response = (ack: CoordinatorResponse["ack"], operationResult?: unknown): CoordinatorResponse =>
      ({ requestId: request.requestId, sessionEpoch: deps.session().sessionEpoch, ack, operationResult });
    signal?.throwIfAborted();
    if (deps.session().vaultStatus !== "unlocked") return response({ status: "locked" });
    if (request.expectedSessionEpoch !== deps.session().sessionEpoch) return response({ status: "stale-epoch" });
    const service = await deps.ensureService();
    signal?.throwIfAborted();
    const { control } = request;
    let value: unknown;
    switch (control.type) {
      case "settings.get": value = await service.getSettingsSnapshot(); break;
      case "settings.readConcurrency.get": value = await service.getReadConcurrencySettings(); break;
      case "settings.readConcurrency.update": await service.updateReadConcurrencySettings(control.input); value = null; break;
      case "settings.readConcurrency.reset": await service.resetReadConcurrencySettings(); value = null; break;
      case "settings.sellerSystemPrices.get": value = await service.getSellerSystemPrices(); break;
      case "settings.sellerSystemPrices.update": await service.updateSellerSystemPrices(control.input); value = null; break;
      case "settings.sellerSystemPrices.reset": await service.resetSellerSystemPrices(); value = null; break;
      case "settings.sellerFilePrices.get": value = await service.getSellerFilePrices(); break;
      case "settings.sellerFilePrices.update": await service.updateSellerFilePrice(control.seedHashHex, control.input); value = null; break;
      case "settings.sellerFilePrices.reset": await service.resetSellerFilePrice(control.seedHashHex); value = null; break;
      case "app-authorizations.list": value = await service.listAppAuthorizations(); break;
      case "collector.notify-stored":
      case "collector.config.get":
      case "collector.config.update":
      case "collector.status":
      case "collector.health": {
        value = await executeMsfileCollectorControl(control, signal);
        break;
      }
      default: return response({ status: "validation-error", message: "Unknown MSFile control" });
    }
    if (signal?.aborted) throw msfileError("MSFile control request was cancelled");
    const session = deps.session();
    if (session.vaultStatus !== "unlocked" || session.sessionEpoch !== request.expectedSessionEpoch || deps.service() !== service) {
      return response({ status: "stale-epoch" });
    }
    return response({ status: "ok" }, value);
  }

  /**
   * 采集上报控制面：队列、配置、状态、介绍。签名经 Vault 受限能力，
   * 调度随会话世代自停；顶层门禁已保证 unlocked，定时器触发前再复核。
   */
  async function executeMsfileCollectorControl(
    control: Extract<CoordinatorMsFileControl, { type: `collector.${string}` }>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const session = deps.session();
    const owner = session.activePublicKeyHex?.trim().toLowerCase();
    if (!owner) throw new Error("请先解锁当前 Key 再使用采集上报");
    const epoch = session.sessionEpoch;
    const service = collectorForOwner(owner, epoch, {
      database: deps.database(),
      volume: deps.content(),
      crypto: () => deps.crypto(owner),
      isAlive: () => {
        const current = deps.session();
        return current.vaultStatus === "unlocked" && current.activePublicKeyHex?.trim().toLowerCase() === owner
          && current.sessionEpoch === epoch;
      },
      settings: deps.settingsService(),
      defaultEnabled: deps.defaultCollectorEnabled(),
      defaultEndpoint: deps.defaultCollectorEndpoint(),
      diagnostics: deps.diagnosticsEnabled(),
    });
    switch (control.type) {
      case "collector.notify-stored": {
        assertCollectorHash(control.seedHashHex);
        // 字段以仓内最新已提交文件为准（显式选取，不回填旧缓存、不带来源/价格/交易信息）。
        const stat = await deps.content().statSeed(control.seedHashHex);
        if (!stat) {
          console.error("MSFile collector notify skipped: file not in shared repository", control.seedHashHex);
          return null;
        }
        await service.notifyStored({
          seedHashHex: stat.seedHashHex,
          fileName: stat.fileName,
          description: stat.description,
          mediaType: stat.mediaType,
          fileSizeBytes: stat.fileSizeBytes,
        });
        return null;
      }
      case "collector.config.get":
        return service.getConfig();
      case "collector.config.update":
        await service.updateConfig(control.input);
        return null;
      case "collector.status":
        return service.getStatus();
      case "collector.health": {
        if (typeof control.endpoint !== "string") throw new Error("采集服务地址必须为字符串");
        return service.testHealth(control.endpoint, signal);
      }
    }
  }

  function assertCollectorHash(seedHashHex: string): void {
    if (!isValidMsFileHashHex(seedHashHex)) throw new Error("Seed Hash 必须是 64 位小写十六进制字符");
  }

  return (request: Extract<CoordinatorClientRequest, { kind: "msfile.control" }>, signal?: AbortSignal) => {
    if (!isMsfileMutationControl(request.control)) return run(request, signal);
    const next = writes.then(() => run(request, signal));
    writes = next.then(() => undefined, () => undefined);
    return next;
  };
}
