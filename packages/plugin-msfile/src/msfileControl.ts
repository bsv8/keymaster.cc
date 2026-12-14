import type { BorrowedModuleFileStore, CoordinatorClientRequest, CoordinatorMsFileControl, CoordinatorResponse } from "@keymaster/contracts";
import { isValidMsFileHashHex } from "@keymaster/contracts";
import { collectorForOwner, type CollectorHostDeps } from "./collector/collectorHost.js";
import { MsFileServiceError } from "./msfileErrors.js";
import type { MsFileServiceImpl } from "./msfileService.js";
import { inspectLocalMsFileSeed, listMsFileSeeds } from "./storage/msfileSeedStore.js";

const FILE_WRITES = new Set<CoordinatorMsFileControl["type"]>([
  "settings.global.update",
  "settings.global.reset",
  "settings.readConcurrency.update",
  "settings.readConcurrency.reset",
  "supplier.upsert",
  "supplier.delete",
  "app-policy.update",
  "app-policy.clear",
  "approval.resolve",
  "collector.notify-stored",
  "collector.config.update",
  "collector.description.set",
]);

export function isMsfileMutationControl(control: CoordinatorMsFileControl): boolean {
  return FILE_WRITES.has(control.type);
}

export function createMsfileControl(deps: {
  session(): { vaultStatus: string; sessionEpoch: string; activePublicKeyHex?: string };
  service(): MsFileServiceImpl | undefined;
  ensureService(): Promise<MsFileServiceImpl>;
  files(): BorrowedModuleFileStore;
  content(): BorrowedModuleFileStore;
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
    const supplierGenerationNow = () => deps.service() === service ? service.describeState().supplierGeneration : -1;
    let value: unknown;
    switch (control.type) {
      case "settings.get": value = await service.getSettingsSnapshot(); break;
      case "settings.readConcurrency.get": value = await service.getReadConcurrencySettings(); break;
      case "settings.readConcurrency.update": await service.updateReadConcurrencySettings(control.input); value = null; break;
      case "settings.readConcurrency.reset": await service.resetReadConcurrencySettings(); value = null; break;
      case "settings.global.update": await service.updateGlobalPriceSettings(control.input); value = null; break;
      case "settings.global.reset": await service.resetGlobalPriceSettings(control.keys); value = null; break;
      case "supplier.upsert":
        if (control.expectedGeneration !== null && control.expectedGeneration !== supplierGenerationNow()) {
          return { requestId: request.requestId, sessionEpoch: deps.session().sessionEpoch, ack: { status: "validation-error", message: "MSFile supplier generation changed" } };
        }
        await service.upsertSupplier(control.supplier); value = null; break;
      case "supplier.delete":
        if (control.expectedGeneration !== null && control.expectedGeneration !== supplierGenerationNow()) {
          return { requestId: request.requestId, sessionEpoch: deps.session().sessionEpoch, ack: { status: "validation-error", message: "MSFile supplier generation changed" } };
        }
        await service.deleteSupplier(control.supplierPublicKeyHex); value = null; break;
      case "supplier.probe": value = await service.probeSupplier(control.supplierPublicKeyHex); break;
      case "app-policy.update": await service.updateAppPriceOverride(control.input); value = null; break;
      case "app-policy.clear": await service.clearAppPriceOverride(control.key); value = null; break;
      case "app-authorizations.list": value = await service.listAppAuthorizations(); break;
      case "approvals.pending": value = service.listPendingApprovals(); break;
      case "approval.resolve": await service.resolveApproval(control.approvalId, control.decision); value = null; break;
      case "collector.notify-stored":
      case "collector.config.get":
      case "collector.config.update":
      case "collector.status":
      case "collector.health":
      case "collector.description.set": {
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
      files: deps.files(),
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
        assertCollectorFileName(control.fileName);
        assertCollectorSize(control.fileSizeBytes);
        if (typeof control.mediaType !== "string" || control.mediaType.length < 1) {
          throw new Error("采集上报的媒体类型不能为空");
        }
        await service.notifyStored({
          seedHashHex: control.seedHashHex,
          fileName: control.fileName,
          mediaType: control.mediaType,
          fileSizeBytes: control.fileSizeBytes,
        });
        return null;
      }
      case "collector.config.get":
        return service.getConfig();
      case "collector.config.update": {
        const config = await service.updateConfig(control.input);
        if ("enabled" in control.input && config.enabled) await collectorBackfill(service);
        return null;
      }
      case "collector.status":
        return service.getStatus();
      case "collector.health": {
        if (typeof control.endpoint !== "string") throw new Error("采集服务地址必须为字符串");
        return service.testHealth(control.endpoint, signal);
      }
      case "collector.description.set": {
        assertCollectorHash(control.seedHashHex);
        if (typeof control.description !== "string" || new TextEncoder().encode(control.description).byteLength > 2048) {
          throw new Error("介绍必须为 0..2048 UTF-8 字节");
        }
        await service.setDescription(control.seedHashHex, control.description);
        return null;
      }
    }
  }

  function assertCollectorHash(seedHashHex: string): void {
    if (!isValidMsFileHashHex(seedHashHex)) throw new Error("Seed Hash 必须是 64 位小写十六进制字符");
  }

  function assertCollectorFileName(fileName: string): void {
    if (typeof fileName !== "string") throw new Error("文件名必须为字符串");
    const bytes = new TextEncoder().encode(fileName).byteLength;
    if (bytes < 1 || bytes > 255 || fileName === "." || fileName === ".." || fileName.includes("/") || fileName.includes("\\")) {
      throw new Error("文件名必须为 1..255 字节的 basename");
    }
  }

  function assertCollectorSize(fileSizeBytes: string): void {
    if (typeof fileSizeBytes !== "string" || !/^(0|[1-9][0-9]*)$/.test(fileSizeBytes)) {
      throw new Error("文件长度必须为十进制规范字符串");
    }
  }

  /**
   * 首次启用时补齐：已有且完整（种子与块齐备）的文件入队。
   * 启用前已存在的购买/下载文件无法区分来源，会一并入队一次；
   * 存储分离后该歧义消除。失败不抛错，交由每小时调度补齐。
   */
  async function collectorBackfill(service: { notifyStored(input: { seedHashHex: string; fileName: string; mediaType: string; fileSizeBytes: string }): Promise<void> }): Promise<void> {
    try {
      const store = deps.content();
      const entries = await listMsFileSeeds({ store });
      for (const entry of entries) {
        if (!entry.meta) continue;
        const descriptor = await inspectLocalMsFileSeed({ store, seedHashHex: entry.seedHashHex });
        if (!descriptor) continue;
        await service.notifyStored({
          seedHashHex: entry.seedHashHex,
          fileName: descriptor.meta.fileName,
          mediaType: descriptor.meta.mediaType,
          fileSizeBytes: descriptor.meta.fileSizeBytes,
        });
      }
    } catch {
      // 后台补齐失败不阻塞配置更新。
    }
  }

  return (request: Extract<CoordinatorClientRequest, { kind: "msfile.control" }>, signal?: AbortSignal) => {
    if (!isMsfileMutationControl(request.control)) return run(request, signal);
    const next = writes.then(() => run(request, signal));
    writes = next.then(() => undefined, () => undefined);
    return next;
  };
}
