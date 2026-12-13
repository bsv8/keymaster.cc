// packages/plugin-sat-subscription/src/defaults.ts
// SatSubscription 缺省供应商。
//
// 设计缘由：
//   - main/test 由已解锁钱包身份决定，不由构建模式决定；
//   - dev 可显式注入临时网关；不改变钱包链网络，不持久化临时默认值；
//   - 缺省供应商是「出口」：当前 owner 新消息默认从它发布；
//   - 入口不做单一化——所有被选为接收方的供应商都会侦听；
//   - 用户清空供应商列表后，下次启动重新回到缺省供应商，
//     因此产品永远有一个可用出口。

import { builtinServices, getSatSubscriptionDefaults, type BsvNetwork, type SatSupplierConfigV1 } from "@keymaster/contracts";
import type { SatSubscriptionStateSnapshot } from "./satState.js";
import { multiaddr } from "@multiformats/multiaddr";
import { hexToBytes, peerIdFromPublicKeyBytes } from "bitcoin-libp2p/identity";

/** 缺省供应商对应的网络选择。 */
export type SatDefaultNetwork = "mainnet" | "testnet";

function satDefaultNetworkToBsv(network: SatDefaultNetwork): BsvNetwork {
  return network === "testnet" ? "test" : "main";
}

/** 缺省供应商本地编号；网络必须显式传递，禁止默认。值唯一来源于统一缺省值目录 `satSubscription.defaultPublishSupplierId`。 */
export function satDefaultSupplierId(network: BsvNetwork): string {
  return getSatSubscriptionDefaults(network).defaultPublishSupplierId;
}

/** 缺省供应商显示名称；网络必须显式传递，禁止默认。 */
export function satDefaultSupplierName(network: BsvNetwork): string {
  return getSatSubscriptionDefaults(network).defaultPublishSupplierId;
}

/** 是否为任一网络的内置缺省供应商 ID；两个网络显式查询，不猜测。 */
export function isDefaultSatSupplierId(supplierId: string): boolean {
  return supplierId === getSatSubscriptionDefaults("main").defaultPublishSupplierId
    || supplierId === getSatSubscriptionDefaults("test").defaultPublishSupplierId;
}
/** 缺省供应商身份公钥；testnet / mainnet 共用同一把网关公钥。 */
export const SAT_DEFAULT_SUPPLIER_PUBLIC_KEY_HEX =
  builtinServices("main").satSupplier.publicKeyHex;

/** 缺省供应商可拨号地址；按网络区分。 */
export const SAT_DEFAULT_SUPPLIER_MULTIADDRS: Readonly<Record<SatDefaultNetwork, readonly string[]>> =
  Object.freeze({
    mainnet: Object.freeze([...builtinServices("main").satSupplier.multiaddrs]),
    testnet: Object.freeze([...builtinServices("test").satSupplier.multiaddrs]),
  });

/** 判断设置输入是否试图伪装、覆盖或禁用编译内置 Supplier。ID 按双网络显式判定，不猜测。 */
export function isBuiltInDefaultSupplierConfig(config: SatSupplierConfigV1): boolean {
  const addresses = new Set([
    ...SAT_DEFAULT_SUPPLIER_MULTIADDRS.mainnet,
    ...SAT_DEFAULT_SUPPLIER_MULTIADDRS.testnet,
  ]);
  return isDefaultSatSupplierId(config.supplierId)
    || config.supplierPublicKeyHex === SAT_DEFAULT_SUPPLIER_PUBLIC_KEY_HEX
    || config.supplierPublicKeyHex === builtinServices("test").satSupplier.publicKeyHex
    || config.multiaddrs.some((address) => addresses.has(address));
}

/** 构造指定网络的缺省供应商配置。 */
export function createDefaultSatSupplierConfig(network: SatDefaultNetwork, devJson?: string): SatSupplierConfigV1 {
  if (network !== "mainnet" && network !== "testnet") throw new Error("SatSubscription 缺省需要明确的钱包网络");
  const supplierId = satDefaultSupplierId(satDefaultNetworkToBsv(network));
  const value: unknown = devJson === undefined
    ? builtinServices(network === "mainnet" ? "main" : "test").satSupplier
    : JSON.parse(devJson);
  if (!value || typeof value !== "object" || !("publicKeyHex" in value) || !("multiaddrs" in value)
    || typeof value.publicKeyHex !== "string" || !/^(02|03)[0-9a-f]{64}$/u.test(value.publicKeyHex)
    || !Array.isArray(value.multiaddrs) || value.multiaddrs.length === 0) throw new Error("dev 网关需要 publicKeyHex 和非空 multiaddrs");
  const peer = peerIdFromPublicKeyBytes(hexToBytes(value.publicKeyHex)).toString();
  const addresses = value.multiaddrs.map((address: unknown) => {
    if (typeof address !== "string") throw new Error("dev 网关地址必须是字符串");
    const parsed = multiaddr(address);
    const components = parsed.getComponents();
    const last = components[components.length - 1];
    if (last?.name !== "p2p" || last.value !== peer) throw new Error("dev 网关地址与公钥身份不一致");
    return parsed.toString();
  });
  const name = "name" in value ? value.name : "dev 网关";
  if (typeof name !== "string" || !name.trim()) throw new Error("dev 网关名称无效");
  return { supplierId, name, supplierPublicKeyHex: value.publicKeyHex, multiaddrs: addresses, enabled: true };
}

/**
 * 把缺省供应商注入运行时快照。
 *
 * 规则：
 *   - bsv8 是编译内置能力，永远只在内存中出现，不由 setting.json 配置；
 *   - setting.json 只提供用户新增 Supplier 和新增 Supplier 的当前选择；
 *   - 缺少默认发布选择时使用 bsv8，接收入口总是包含 bsv8，再追加用户选择的
 *     已启用 Supplier；
 *   - owner 公钥缺失时不注入任何配置（调用方应先绑定 owner）。
 *
 * 结果只作为运行时初始快照；Repository 保存时会再次过滤 bsv8 和默认值。
 */
export function applyDefaultSatSupplier(
  snapshot: SatSubscriptionStateSnapshot,
  network: SatDefaultNetwork,
  devJson?: string,
): SatSubscriptionStateSnapshot {
  if (!snapshot.ownerPublicKeyHex) return snapshot;
  const supplier = createDefaultSatSupplierConfig(network, devJson);
  const supplierId = supplier.supplierId;
  const customSuppliers = snapshot.suppliers.filter((item) => item.supplierId !== supplierId);
  const customById = new Map(customSuppliers.map((item) => [item.supplierId, item]));
  const previousSettings = snapshot.ownerSettings;
  const customDefault = previousSettings?.defaultPublishSupplierId
    && previousSettings.defaultPublishSupplierId !== supplierId
    && customById.get(previousSettings.defaultPublishSupplierId)?.enabled === true
    ? previousSettings.defaultPublishSupplierId
    : null;
  const customReceive = (previousSettings?.receiveSupplierIds ?? [])
    .filter((id) => id !== supplierId)
    .filter((id) => customById.get(id)?.enabled === true);
  return {
    ...snapshot,
    suppliers: [supplier, ...customSuppliers],
    ownerSettings: {
      ownerPublicKeyHex: snapshot.ownerPublicKeyHex,
      defaultPublishSupplierId: customDefault ?? supplier.supplierId,
      receiveSupplierIds: [supplier.supplierId, ...new Set(customReceive)]
    }
  };
}
