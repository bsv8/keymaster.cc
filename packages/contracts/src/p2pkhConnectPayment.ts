// Connect v1 payment facts shared by the protocol adapter, Worker transfer
// service and Vault review. These are internal DTOs, not a second approval
// system: they only carry the frozen payment plan between trusted components.

import type { ConnectPaymentOutput } from "./protocol.js";
import type { MapPublicationData } from "keymaster-connect/protocol";

/** MAP v1 原生附签计划（钱包内部）：业务字段与作者由已验证会话确定，App 不指定摘要或位置。 */
export interface P2pkhMapPublicationPlan {
  data: MapPublicationData;
  authorPublicKeyHex: string;
}

/** Facts the protocol handler hands to the P2PKH service before coin selection. */
export interface P2pkhConnectPaymentFacts {
  /** MAP v1 协议计划。 */
  mapPublication?: P2pkhMapPublicationPlan;
  paymentId: string;
  clientRequestId: string;
  /** 业务输出；顺序即链上顺序，找零由钱包追加。 */
  outputs: ConnectPaymentOutput[];
  /** Verified App identity facts used for the Vault risk statement. */
  appId: string;
  appName: string;
  origin: string;
  /** Verified App publisher. */
  publisherPublicKeyHex: string;
}

/** Local Worker completion; the signed exact is persisted before any dispatch. */
export interface P2pkhConnectCompletion {
  /** 对已批准计划的 MAP 模板摘要签名；返回 128 个小写十六进制签名。 */
  signMapPublication?(digestHex: string): Promise<string>;
  persistSigned(txid: string): Promise<void>;
}

/** Frozen facts returned with a payment preview and persisted by the manager. */
export interface P2pkhConnectPaymentPreview {
  paymentId: string;
  clientRequestId: string;
  /** Manager plan digest; binds Vault cancellation proof to the frozen plan. */
  planDigest: string;
  /** MAP v1 模板摘要（十六进制）；普通付款无此字段。 */
  mapDigest?: string;
  mapPublication?: P2pkhMapPublicationPlan;
  appId: string;
  appName: string;
  origin: string;
  publisherPublicKeyHex: string;
  /** 业务输出总额（字符串 sat，不含矿工费与找零）。 */
  businessTotalSats: string;
  changeAmountSats: string;
  feeSats: string;
  changeScriptHex: string | null;
  outputs: Array<{ vout: number; scriptHex: string; valueSats: string; role: "business" | "change" }>;
}

/**
 * 普通命令历史中的付款摘要：只保留金额、协议标识、计划摘要与
 * 脚本摘要，不保存脚本正文。运行中的完整预览与终止后的历史
 * 摘要严格分开，不得为精简历史删除签名/恢复所必需的业务材料
 * （那些仍在付款账本与交易记录中）。
 */
export interface P2pkhConnectPaymentPreviewSummary {
  paymentId: string;
  clientRequestId: string;
  planDigest: string;
  mapDigest?: string;
  appId: string;
  appName: string;
  origin: string;
  publisherPublicKeyHex: string;
  businessTotalSats: string;
  changeAmountSats: string;
  feeSats: string;
  totalSpendSats: string;
  changeScriptSha256?: string;
  outputs: Array<{ vout: number; valueSats: string; role: "business" | "change"; scriptSha256: string }>;
}
