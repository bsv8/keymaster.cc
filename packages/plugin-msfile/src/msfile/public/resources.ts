import { definePort } from "webloom-framework";
import type * as C from "@keymaster/contracts";

export const resourcePorts = {
  vaultStatus: definePort<C.VaultLifecycleSnapshot["status"]>("msfile.ui.vault-status", "钱包状态"),
  media: definePort<import("@keymaster/msfile-media/browser").MsFileMediaSnapshot>("msfile.media.session", "媒体播放会话"),
  status: definePort<import("../../msfile/public/fileStatus.js").FileStatus>("msfile.status", "文件服务状态和设置"),
  lifecycle: definePort<C.VaultLifecycleSnapshot>("msfile.home.lifecycle", "钱包生命周期"),
} as const;
