import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  status: definePort<{status:C.StorageRuntimeControllerStatus;summary:C.StorageRuntimeSummary}>("storage.status", "存储运行状态和用量"),
} as const;
