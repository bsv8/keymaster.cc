import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  schedule: definePort<C.BackgroundSyncSettings>("background.scheduleSettings", "后台同步设置"),
  tasks: definePort<C.BackgroundTaskSnapshot[]>("background.taskSnapshots", "后台任务快照"),
  fees: definePort<C.ChainFeeSnapshot|null>("background.chain-fees", "链费率"),
  height: definePort<C.ChainHeightSnapshot|null>("background.chain-height", "当前区块高度"),
} as const;
