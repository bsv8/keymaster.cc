import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  vaultStatus: definePort<C.VaultLifecycleSnapshot["status"]>("bitfs.ui.vault-status", "钱包状态"),
  media: definePort<import("@keymaster/msfile-media/browser").MsFileMediaSnapshot>("bitfs.media.session", "媒体播放会话"),
  status: definePort<import("../../msfile/public/fileStatus.js").FileStatus>("bitfs.status", "文件服务状态和设置"),
  lifecycle: definePort<C.VaultLifecycleSnapshot>("bitfs.lifecycle", "钱包生命周期"),
} as const;
