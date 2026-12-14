import { openMsFileRepository, type MsFileRepositoryStores } from "./storage/msfileRepository.js";
import { createMsFileService, type MsFileServiceImplDeps } from "./msfileService.js";
import { createMsFileLocalContentSource } from "./bitfs/localContentSource.js";

export interface MsFileWorkerServiceDependencies extends Omit<MsFileServiceImplDeps, "repository" | "localSource" | "network"> {
  volumes: ReturnType<typeof import("@keymaster/runtime/msfile-volumes").createMsFileVolumes>;
  stores: MsFileRepositoryStores;
  assertFresh(): void;
}

/** Owns service initialization and disposes candidates that cannot become ready. */
export async function createMsFileWorkerService(deps: MsFileWorkerServiceDependencies) {
  const repository = await openMsFileRepository(deps.stores);
  deps.assertFresh();
  const service = createMsFileService({ network: repository.getNetwork(), repository, transport: deps.transport, arbitrationServices: deps.arbitrationServices, localSource: createMsFileLocalContentSource(deps.volumes.system), appSource: key => createMsFileLocalContentSource(deps.volumes.app(key)), settingsService: deps.stores.settingsService, onSellerSettingsChanged: deps.onSellerSettingsChanged, notifyStateChange: deps.notifyStateChange });
  try {
    await service.waitUntilInitialized();
    deps.assertFresh();
    return service;
  } catch (error) {
    service.dispose();
    throw error;
  }
}
