import { openMsFileRepository, type MsFileRepositoryStores } from "./storage/msfileRepository.js";
import { createMsFileService, type MsFileServiceImplDeps } from "./msfileService.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

export interface MsFileWorkerServiceDependencies extends Omit<MsFileServiceImplDeps, "repository" | "localSource" | "network"> {
  volumes: ReturnType<typeof import("./storage/msFileVolumes.js").createMsFileVolumes>;
  stores: MsFileRepositoryStores;
  assertFresh(): void;
  /** 售价真值端口（bitfs 域）；由宿主装配注入，缺失时价格读写明确失败。 */
  sellerPricing?: MsFileServiceImplDeps["sellerPricing"];
}

/** Owns service initialization and disposes candidates that cannot become ready. */
export async function createMsFileWorkerService(deps: MsFileWorkerServiceDependencies) {
  const repository = await openMsFileRepository(deps.stores.database, deps.stores);
  deps.assertFresh();
  const service = createMsFileService({ network: repository.getNetwork(), repository, sellerPricing: deps.sellerPricing, arbitrationServices: deps.arbitrationServices, localSource: createMsFileLocalContentSource(deps.volumes.volume), settingsService: deps.stores.settingsService, onSellerSettingsChanged: deps.onSellerSettingsChanged, notifyStateChange: deps.notifyStateChange });
  try {
    await service.waitUntilInitialized();
    deps.assertFresh();
    return service;
  } catch (error) {
    service.dispose();
    throw error;
  }
}
