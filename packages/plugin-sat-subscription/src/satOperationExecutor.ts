import type { CoordinatorSatOperation, SatSubscriptionAdminService, SatSubscriptionService } from "@keymaster/contracts";
import type { SatSubscriptionHandle } from "./satProvider.js";
export interface SatOperationServices {
  admin: SatSubscriptionAdminService;
  service: SatSubscriptionService;
  handle: Pick<SatSubscriptionHandle, "refreshSubscriptions">;
}
/** Sat owns control dispatch; the caller keeps authentication and the final I/O lease. */
export async function executeSatOperation(operation: CoordinatorSatOperation, runtime: SatOperationServices, afterOwnerSettingsChanged?: () => Promise<void>): Promise<unknown> {
  let value: unknown;
  switch (operation.type) {
    case "ensure":
      value = null;
      break;
    case "admin.getSettings":
      value = await runtime.admin.getSettingsSnapshot();
      break;
    case "admin.reconnectManually":
      await runtime.admin.reconnectManually(operation.supplierId);
      value = null;
      break;
    case "admin.upsertSupplier":
      await runtime.admin.upsertSupplier(operation.config);
      value = null;
      break;
    case "admin.deleteSupplier":
      await runtime.admin.deleteSupplier(operation.supplierId);
      value = null;
      break;
    case "admin.setOwnerSettings":
      await runtime.admin.setOwnerSettings(operation.settings);
      await afterOwnerSettingsChanged?.();
      value = null;
      break;
    case "admin.refreshSubscriptions":
      value = await runtime.handle.refreshSubscriptions(operation.input);
      break;
  }
  return value;
}
