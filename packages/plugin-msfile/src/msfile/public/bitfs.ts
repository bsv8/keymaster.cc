import { defineApi } from "webloom-framework";
import type { MsFileBitfsBuyerSettings } from "@keymaster/contracts";

/** BitFS 只操作当前实例的卖方及买方偏好，不能取得 MSFile 实例或文件句柄。 */
export interface BitfsFileSettings {
  getBuyerSettings(): Promise<MsFileBitfsBuyerSettings>;
  sellerReady(): boolean;
  startSeller(signal: AbortSignal): Promise<void>;
}

export const BITFS_FILE_SETTINGS = defineApi<BitfsFileSettings>({
  id: "msfile.bitfs-settings",
  version: "1",
  methods: {
    getBuyerSettings: { allow: ["bitfs"] },
    sellerReady: { allow: ["bitfs"] },
    startSeller: { allow: ["bitfs"] },
  },
});
