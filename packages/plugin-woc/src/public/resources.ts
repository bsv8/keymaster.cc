import { CHAIN_HEIGHT_RESOURCE_ID } from "@keymaster/contracts";
import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  height: definePort<C.ChainHeightSnapshot>(CHAIN_HEIGHT_RESOURCE_ID, "当前区块高度"),
  config: definePort<C.WocConfig>("woc.ui.config", "查询服务配置"),
  queue: definePort<C.WocQueueSnapshot>("woc.ui.queue", "请求队列"),
} as const;
