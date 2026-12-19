// packages/contracts/src/settingsDefaults.ts
// 统一设置缺省值目录的产品访问入口。
//
// 职责：
//   - 从随产品发布的 `keymaster-settings.json` 提供类型化只读访问；
//   - 缺省值来源唯一，业务代码不得再独立定义相同业务缺省值；
//   - 本模块只读缺省值，不接触用户设置文件，不做持久化写入；
//   - 用户设置缺席时由调用方按字段回退到本模块返回值（`?? 缺省`），
//     不得将合并后的生效对象整体回写。
//
// 来源：
//   同目录的 `keymaster-settings.json` 为唯一维护源，
//   通过 `ops/keymaster-settings/sync.mjs` 同步到 CLI 副本。
//   顶层按 `main` / `test` 完整分开保存，即使当前值相同也各存一份，
//   便于将来网络缺省值分化时无需重构源结构。
//   例外：`display`（外观、语言）是浏览器/标签页作用域，与钱包网络无关，
//   因此独立顶层存放，不按网络重复。调用方不得为它们传递钱包网络。
//   WOC `baseUrl` 锁定只读且与服务相关，不作为用户设置纳入统一缺省值；
//   需要内置服务地址时直接查询服务目录（`builtinServices`），不得复制到设置缺省值。
//   Sat 缺省供应商地址同样以服务目录为准，本目录仅保留选择 ID。

import defaults from "./keymaster-settings.json";
import type { BsvNetwork } from "./networkIdentity.js";

export type SettingsNetwork = BsvNetwork;

export interface VaultSettingsDefaults {
  autoLockTimeoutMs: number;
}

export interface BackgroundSettingsDefaults {
  defaultIntervalMs: number;
  taskDefaults: Record<string, number>;
}

export interface ChainFeeSettingsDefaults {
  defaultPolicy: "automatic";
}

export interface WocSettingsDefaults {
  requestsPerSecond: number;
}

export interface MsFileReadConcurrencyDefaults {
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
}

export interface MsFileBuyerDefaults {
  maxFullBlockPriceSatoshis: string;
  maxConcurrentDownloads: number;
  refundDelayBlocks: number;
  poolBlocks: number;
  streamSeedPoolBlocks: number;
  schedulerTotalSeats: number;
  schedulerSeatsPerSeller: number;
  schedulerFloatingSeats: number;
  schedulerRequestTimeoutMs: number;
  schedulerMode: "off" | "on";
}

export interface MsFileSchedulerDefaults {
  maxFullBlockPriceSatoshis: string;
  poolBlocks: number;
  totalSeats: number;
  floatingSeats: number;
  requestTimeoutMs: number;
}

export interface MsFileSellerDefaults {
  seedPriceSatoshis: string;
  fullBlockPriceSatoshis: string;
  maxBlocksPerBatch: number;
  streamSeedMaxBlocksPerBatch: number;
  quoteLifetimeSeconds: number;
  paymentTimeoutSeconds: number;
  supportedArbiterPublicKeys: string[];
  maxConcurrentSales: number;
  minRefundDelayBlocks: number;
}

type NetworkDefaults = (typeof defaults)["main"];

function requireNetwork(network: SettingsNetwork): NetworkDefaults {
  if (network !== "main" && network !== "test") {
    throw new TypeError("settings defaults require explicit main/test network");
  }
  return defaults[network];
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function requireNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${path} 必须为安全整数`);
  }
  return value;
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string") {
    throw new Error(`${path} 必须为字符串`);
  }
  return value;
}

/** 校验随产品发布的缺省值目录形状；非法时构建失败，禁止带病发布。 */
export function assertValidSettingsDefaults(input: unknown = defaults): void {
  const root = requireRecord(input, "keymaster-settings");
  const display = requireRecord(root.display, "display");
  const appearance = requireRecord(display.appearance, "display.appearance");
  requireString(appearance.mode, "display.appearance.mode");
  requireString(appearance.accent, "display.appearance.accent");
  const advanced = requireRecord(display.advanced, "display.advanced");
  if (typeof advanced.visible !== "boolean") throw new Error("display.advanced.visible 必须为布尔值");
  const language = requireRecord(display.language, "display.language");
  requireString(language.mode, "display.language.mode");
  requireString(language.language, "display.language.language");
  for (const network of ["main", "test"] as const) {
    const section = requireRecord(root[network], network);
    const vault = requireRecord(section.vault, `${network}.vault`);
    requireNumber(vault.autoLockTimeoutMs, `${network}.vault.autoLockTimeoutMs`);
    const background = requireRecord(section.background, `${network}.background`);
    requireNumber(background.defaultIntervalMs, `${network}.background.defaultIntervalMs`);
    requireRecord(background.taskDefaults, `${network}.background.taskDefaults`);
    const chainFee = requireRecord(section.chainFee, `${network}.chainFee`);
    requireString(chainFee.defaultPolicy, `${network}.chainFee.defaultPolicy`);
    const woc = requireRecord(section.woc, `${network}.woc`);
    requireNumber(woc.requestsPerSecond, `${network}.woc.requestsPerSecond`);
    const msfile = requireRecord(section.msfile, `${network}.msfile`);
    if (typeof msfile.collectorEnabled !== "boolean") throw new Error(`${network}.msfile.collectorEnabled 必须为布尔值`);
    requireRecord(msfile.readConcurrency, `${network}.msfile.readConcurrency`);
    requireRecord(msfile.buyer, `${network}.msfile.buyer`);
    requireRecord(msfile.scheduler, `${network}.msfile.scheduler`);
    requireRecord(msfile.seller, `${network}.msfile.seller`);
    const sat = requireRecord(section.satSubscription, `${network}.satSubscription`);
    requireString(sat.defaultPublishSupplierId, `${network}.satSubscription.defaultPublishSupplierId`);
    const market = requireRecord(section.market, `${network}.market`);
    if (!Array.isArray(market.defaultMarkets)) throw new Error(`${network}.market.defaultMarkets 必须为数组`);
    const connect = requireRecord(section.connect, `${network}.connect`);
    requireString(connect.applicationOpenMode, `${network}.connect.applicationOpenMode`);
    for (const key of ["singleLimitSats", "cumulativeLimitSats"] as const) {
      const value = connect[key];
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value)) {
        throw new Error(`${network}.connect.${key} 必须为非负整数 sat 字符串`);
      }
    }
    if (typeof connect.autoApproveDataPublication !== "boolean") {
      throw new Error(`${network}.connect.autoApproveDataPublication 必须为布尔值`);
    }
    const ai = requireRecord(section.ai, `${network}.ai`);
    requireRecord(ai.defaults, `${network}.ai.defaults`);
    const cli = requireRecord(section.cli, `${network}.cli`);
    requireNumber(cli.feeRateSatoshisPerKb, `${network}.cli.feeRateSatoshisPerKb`);
  }
}

/** 查询指定网络的产品缺省值（深拷贝，调用方不得改写源对象）。网络必须显式传递，禁止默认。 */
export function getSettingsDefaults(network: SettingsNetwork): NetworkDefaults {
  return copy(requireNetwork(network));
}

/** 查询与外观、语言无关的浏览器/标签页级缺省值，不取钱包网络。 */
export function getDisplayDefaults(): (typeof defaults)["display"] {
  return copy((defaults as Record<string, unknown>).display as (typeof defaults)["display"]);
}

export function getVaultDefaults(network: SettingsNetwork): VaultSettingsDefaults {
  return copy(requireNetwork(network).vault);
}

export function getBackgroundDefaults(network: SettingsNetwork): BackgroundSettingsDefaults {
  return copy(requireNetwork(network).background);
}

export function getChainFeeDefaults(network: SettingsNetwork): ChainFeeSettingsDefaults {
  return copy(requireNetwork(network).chainFee) as ChainFeeSettingsDefaults;
}

export function getWocDefaults(network: SettingsNetwork): WocSettingsDefaults {
  return copy(requireNetwork(network).woc);
}

export function getMsFileReadConcurrencyDefaults(network: SettingsNetwork): MsFileReadConcurrencyDefaults {
  return copy(requireNetwork(network).msfile.readConcurrency);
}

export function getMsFileBuyerDefaults(network: SettingsNetwork): MsFileBuyerDefaults {
  return copy(requireNetwork(network).msfile.buyer) as MsFileBuyerDefaults;
}

export function getMsFileSchedulerDefaults(network: SettingsNetwork): MsFileSchedulerDefaults {
  return copy(requireNetwork(network).msfile.scheduler);
}

export function getMsFileSellerDefaults(network: SettingsNetwork): MsFileSellerDefaults {
  return copy(requireNetwork(network).msfile.seller);
}

export function getSatSubscriptionDefaults(network: SettingsNetwork): { defaultPublishSupplierId: string; receiveSupplierIds: string[] } {
  return copy(requireNetwork(network).satSubscription);
}

export function getMarketDefaults(network: SettingsNetwork): { defaultMarkets: Array<{ id: string; name: string; directoryUrl: string; builtIn: boolean }> } {
  return copy(requireNetwork(network).market);
}

export function getConnectDefaults(network: SettingsNetwork): { applicationOpenMode: string; singleLimitSats: string; cumulativeLimitSats: string; autoApproveDataPublication: boolean } {
  return copy(requireNetwork(network).connect);
}

/** 外观缺省与钱包网络无关；禁止传递网络。 */
export function getAppearanceDefaults(): { mode: string; accent: string } {
  return copy(defaults.display.appearance);
}

/** 高级设置可见性缺省与钱包网络无关；禁止传递网络。 */
export function getAdvancedDefaults(): { visible: boolean } {
  return copy(defaults.display.advanced);
}

/** 语言缺省与钱包网络无关；禁止传递网络。 */
export function getLanguageDefaults(): { mode: string; language: string } {
  return copy(defaults.display.language);
}

export function getAiDefaults(network: SettingsNetwork): NetworkDefaults["ai"] {
  return copy(requireNetwork(network).ai);
}

export function getCliDefaults(network: SettingsNetwork): NetworkDefaults["cli"] {
  return copy(requireNetwork(network).cli);
}
