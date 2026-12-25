// packages/contracts/src/activeKeyCrypto.ts
// 受控 active key 密码学能力契约。
//
// 设计目标：
//   - 只暴露"可执行的能力"，不暴露 raw key bytes。
//   - capability 以 session 范围存在，调用方只能拿到公开身份和显式操作。
//
// 施工单 001：ECDSA 签名格式显式契约硬切换
//   - 所有 signDigest 调用必须显式指定 format（"der" 或 "compact"）
//   - 没有默认格式；缺少或未知格式一律失败

import type { KeyIdentity } from "./vault.js";

/**
 * ECDSA 签名编码格式枚举。
 *
 * - "der": strict ASN.1 DER ECDSA signature（可变长，通常 70-72 bytes）
 *   用于：P2PKH / fee pool Bitcoin Script
 * - "compact": r(32 bytes) || s(32 bytes)（固定 64 bytes）
 *   用于：Keymaster identity / intent protocol envelope
 */
export type EcdsaSignatureFormat = "der" | "compact";

export type ActiveKeySessionId = string;

export class ActiveKeySessionRevokedError extends Error {
  constructor(message = "Active key session has been revoked") {
    super(message);
    this.name = "ActiveKeySessionRevokedError";
  }
}

export interface ActiveKeyCryptoIdentity extends KeyIdentity {
  sessionId: ActiveKeySessionId;
}

/**
 * signDigest 输入契约（施工单 001 硬切换）。
 *
 * - digest: 已哈希的 32-byte digest，不做隐式二次 hash
 * - format: 必填，显式指定期望的签名编码格式
 */
export interface ActiveKeyCryptoSignDigestInput {
  digest: ArrayBuffer; // 必须恰好 32 bytes
  format: EcdsaSignatureFormat;
  /** 已验证 App 公钥（签名记录归属用；内部交易签名缺省）。 */
  appPublicKeyHex?: string;
}

/**
 * signDigest 输出契约（施工单 001 硬切换）。
 *
 * - format: 回显请求的格式，用于跨 RPC/worker 边界校验
 * - signature: 按 format 编码的签名字节
 */
export interface ActiveKeyCryptoSignDigestResult {
  publicKeyHex: string;
  format: EcdsaSignatureFormat;
  signature: ArrayBuffer;
}

export interface ActiveKeyCryptoDeriveP2pkhAddressResult {
  publicKeyHex: string;
  address: string;
}



export interface ActiveKeyCryptoDeriveCipherSiteKeyInput {
  /** 精确 origin 或入口 URL；Worker 内按 WHATWG 归一为 canonical origin 后派生。 */
  origin: string;
  bsvNetwork: "main" | "test";
  /**
   * 已验证的 App 公钥（钱包 session 快照，不接受业务请求自带）。
   * 存在时按 App 公钥派生且 origin 不进入 KDF；缺省沿用来源派生（过渡行为）。
   */
  appPublicKeyHex?: string;
}

export interface ActiveKeyCryptoDeriveCipherSiteKeyResult {
  publicKeyHex: string;
  /** 32 字节站点密钥；调用方不得持久化裸密钥之外的秘密。 */
  siteKey: ArrayBuffer;
}

export interface ActiveKeyCrypto {
  getIdentity(): ActiveKeyCryptoIdentity;
  /** 软件和硬件都按完整 Connect 正文使用专属签名渠道；网络身份随信封认证。 */
  signConnectEnvelope?(input: {kind: "identity" | "intent"; envelope: ArrayBuffer; content?: ArrayBuffer; appSessionId: string; appPublicKeyHex?: string}): Promise<ActiveKeyCryptoSignDigestResult>;
  /** Worker 钱包解析完整 BitFS 认证文档；涉金额授权仍走支付账本。 */
  signBitfsWire?(input:{kind:number;document:ArrayBuffer},signal?:AbortSignal):Promise<ActiveKeyCryptoSignDigestResult>;
  /** Worker-only application-space signer. The Connect host checks the approved transaction. */
  signApplicationDigests?(domain: string, digests: ArrayBuffer[], format: "der" | "compact", appPublicKeyHex?: string): Promise<ArrayBuffer[]>;
  signDigest(input: ActiveKeyCryptoSignDigestInput): Promise<ActiveKeyCryptoSignDigestResult>;
  deriveP2pkhAddress(): Promise<ActiveKeyCryptoDeriveP2pkhAddressResult>;
  /** 受控 HKDF 站点密钥派生：私钥不出 Worker，调用方只传 origin 与网络。 */
  deriveCipherSiteKey(input: ActiveKeyCryptoDeriveCipherSiteKeyInput): Promise<ActiveKeyCryptoDeriveCipherSiteKeyResult>;
  dispose(reason?: string): void;
}
