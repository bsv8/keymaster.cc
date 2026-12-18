// 通用签名信封（钱包构造、确定性编码）。App 只能提交业务内容，不能选择编码或摘要。
import { CONNECT_ENVELOPE_DOMAIN, CONNECT_ENVELOPE_PURPOSES, decodeConnectEnvelope as decode } from "keymaster-connect/signing";
import { cborEncode, type CborValue } from "./cbor.js";
export { CONNECT_ENVELOPE_DOMAIN, CONNECT_ENVELOPE_PURPOSES };
export { verifyConnectEnvelopeSignature } from "keymaster-connect/signing";
export type ConnectEnvelopePurpose = (typeof CONNECT_ENVELOPE_PURPOSES)[number];

export interface ConnectEnvelope {
  purpose: ConnectEnvelopePurpose;
  appPublicKeyHex: string;
  origin: string;
  walletPublicKeyHex: string;
  network: "main" | "test";
  requestId: string;
  nonceHex: string;
  iat: number;
  exp: number;
  /** identity: [fixedText, projection]; login-proof: [challengeHex]; intent: [contentType, contentHash, text] */
  fields: CborValue[];
}

export function buildConnectEnvelope(input: ConnectEnvelope): Uint8Array {
  return cborEncode([
    CONNECT_ENVELOPE_DOMAIN,
    input.purpose,
    input.appPublicKeyHex.toLowerCase(),
    input.origin,
    input.walletPublicKeyHex.toLowerCase(),
    input.network,
    input.requestId,
    input.nonceHex.toLowerCase(),
    input.iat,
    input.exp,
    ...input.fields,
  ]);
}

/** 严格解码：字段集合、类型、规范编码与原始字节必须完全一致，否则返回 null。 */
export function decodeConnectEnvelope(bytes: Uint8Array): ConnectEnvelope | null {
  return decode(bytes) as ConnectEnvelope | null;
}
