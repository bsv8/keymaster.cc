import type { MsFileFileService as MsFileService } from "@keymaster/contracts";
/** Only contract methods cross the capability boundary; implementation references stay private. */
export function createPublicMsFileService(service: MsFileService, assertActive: () => void): MsFileService {
  function call<T>(execute: () => T): T {
    assertActive();
    const result = execute();
    if (result instanceof Promise) return result.then(value => { assertActive(); return value; }) as T;
    assertActive();
    return result;
  }
  return Object.freeze(Object.assign(Object.create(null), {
    status: (...args: Parameters<MsFileService["status"]>) => call(() => service.status(...args)),
    subscribe: (...args: Parameters<MsFileService["subscribe"]>) => call(() => service.subscribe(...args)),
    getSettingsSnapshot: (...args: Parameters<MsFileService["getSettingsSnapshot"]>) => call(() => service.getSettingsSnapshot(...args)),
    getReadConcurrencySettings: (...args: Parameters<MsFileService["getReadConcurrencySettings"]>) => call(() => service.getReadConcurrencySettings(...args)),
    updateReadConcurrencySettings: (...args: Parameters<MsFileService["updateReadConcurrencySettings"]>) => call(() => service.updateReadConcurrencySettings(...args)),
    resetReadConcurrencySettings: (...args: Parameters<MsFileService["resetReadConcurrencySettings"]>) => call(() => service.resetReadConcurrencySettings(...args)),
    updateGlobalPriceSettings: (...args: Parameters<MsFileService["updateGlobalPriceSettings"]>) => call(() => service.updateGlobalPriceSettings(...args)),
    resetGlobalPriceSettings: (...args: Parameters<MsFileService["resetGlobalPriceSettings"]>) => call(() => service.resetGlobalPriceSettings(...args)),
    ...(service.getCollectorConfig ? { getCollectorConfig: (...args: Parameters<NonNullable<MsFileService["getCollectorConfig"]>>) => call(() => service.getCollectorConfig!(...args)) } : {}),
    ...(service.updateCollectorConfig ? { updateCollectorConfig: (...args: Parameters<NonNullable<MsFileService["updateCollectorConfig"]>>) => call(() => service.updateCollectorConfig!(...args)) } : {}),
    ...(service.getCollectorStatus ? { getCollectorStatus: (...args: Parameters<NonNullable<MsFileService["getCollectorStatus"]>>) => call(() => service.getCollectorStatus!(...args)) } : {}),
    ...(service.testCollectorService ? { testCollectorService: (...args: Parameters<NonNullable<MsFileService["testCollectorService"]>>) => call(() => service.testCollectorService!(...args)) } : {}),
    upsertSupplier: (...args: Parameters<MsFileService["upsertSupplier"]>) => call(() => service.upsertSupplier(...args)),
    deleteSupplier: (...args: Parameters<MsFileService["deleteSupplier"]>) => call(() => service.deleteSupplier(...args)),
    probeSupplier: (...args: Parameters<MsFileService["probeSupplier"]>) => call(() => service.probeSupplier(...args)),
    updateAppPriceOverride: (...args: Parameters<MsFileService["updateAppPriceOverride"]>) => call(() => service.updateAppPriceOverride(...args)),
    clearAppPriceOverride: (...args: Parameters<MsFileService["clearAppPriceOverride"]>) => call(() => service.clearAppPriceOverride(...args)),
    listAppAuthorizations: (...args: Parameters<MsFileService["listAppAuthorizations"]>) => call(() => service.listAppAuthorizations(...args)),
    listPendingApprovals: (...args: Parameters<MsFileService["listPendingApprovals"]>) => call(() => service.listPendingApprovals(...args)),
    resolveApproval: (...args: Parameters<MsFileService["resolveApproval"]>) => call(() => service.resolveApproval(...args)),
    abortSession: (...args: Parameters<MsFileService["abortSession"]>) => call(() => service.abortSession(...args)),
    stat: (...args: Parameters<MsFileService["stat"]>) => call(() => service.stat(...args)),
    readSeed: (...args: Parameters<MsFileService["readSeed"]>) => call(() => service.readSeed(...args)),
    readBlock: (...args: Parameters<MsFileService["readBlock"]>) => call(() => service.readBlock(...args)),
    connect: Object.freeze(Object.assign(Object.create(null), {
      stat: (...args: Parameters<MsFileService["connect"]["stat"]>) => call(() => service.connect.stat(...args)),
      readSeed: (...args: Parameters<MsFileService["connect"]["readSeed"]>) => call(() => service.connect.readSeed(...args)),
      readBlock: (...args: Parameters<MsFileService["connect"]["readBlock"]>) => call(() => service.connect.readBlock(...args)),
    } satisfies MsFileService["connect"])),
  } satisfies MsFileService));
}
