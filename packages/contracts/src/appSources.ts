import type { AppDisplay } from "./appDisplay.js";
export interface AppSourceUrl { display: AppDisplay; url: string; origin: string; verifiedAt?: number }
export interface AppSourceFiles { display: AppDisplay; indexseedhashhex: string; verifiedAt?: number }
/** 已验签 URL 发布条目的钱包侧投影：身份与资料只来自验证过的发布证明，不来自市场目录。 */
export interface AppSourceEntry { appVersion: string; appPublicKeyHex: string; name?: string; description?: string; icon?: string; urls: AppSourceUrl[]; files: AppSourceFiles[] }
