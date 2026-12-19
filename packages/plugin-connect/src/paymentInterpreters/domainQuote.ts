// 域名注册报价解释器：按规范字节重建报价脚本；可信发布者公钥来自钱包域名服务配置
// （绝不取 App 请求携带值），已配置时验签与收款绑定，任一不符直接拒绝；未配置时
// 结构已识别但证据不足，转人工并明确警告发布者身份及报价未经验证。
import { ens_normalize } from "@adraffy/ens-normalize";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type { DomainRegistrationQuoteData, DomainRegistrationQuoteOutput, P2pkhPaymentOutput } from "keymaster-connect/protocol";
import { p2pkhHash160, p2pkhScriptHex, parseRecipientOutput } from "./ordinary.js";
import { assertFrozenMatchesBuilt, internalPaymentFailure, invalidPaymentRequest, type BuiltPayment, type PaymentInterpreter } from "./types.js";

export const DOMAIN_REGISTRATION_QUOTE_PROTOCOL = "keymaster.domain.registration-quote";

export function requireQuoteHeight(snapshot: import("@keymaster/contracts").ChainHeightSnapshot | undefined, network: "main" | "test"): number {
  if (!snapshot?.available || snapshot.network !== network) {
    throw internalPaymentFailure("Chain height is unavailable for registration quote");
  }
  return snapshot.height;
}

export interface DomainQuotePlan {
  data: DomainRegistrationQuoteData;
  /** 可信公钥已配置且验签、收款绑定全部通过。 */
  verified: boolean;
  /** 本次构造实际使用的可信发布者公钥（审批绑定与提交复核依据）；未配置为 null。 */
  publisherPublicKeyHex: string | null;
  /** 输出 0 的发布者收款地址（结构化事实与最终核对）。 */
  publisherAddress: string;
}

function quoteInteger(value: number): number[] {
  if (!Number.isSafeInteger(value) || value < 1) throw invalidPaymentRequest("Invalid quote integer");
  const output: number[] = [];
  let rest = value;
  while (rest >= 128) {
    output.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  output.push(rest);
  return output;
}

/** 规范报价数据字节（不含签名）：kmd | 0x01 | amount | stopHeight | years | buyer | name。 */
export function domainQuoteDataBytes(data: DomainRegistrationQuoteData): Uint8Array {
  return Uint8Array.from([
    0x6b, 0x6d, 0x64, 0x01,
    ...quoteInteger(data.amount),
    ...quoteInteger(data.stopHeight),
    data.years,
    ...hexToBytes(data.buyerPublicKeyHex),
    ...new TextEncoder().encode(data.name),
  ]);
}

/** 规范报价脚本：00 6a <最短单次 push: 数据+64 字节签名>。 */
export function domainQuoteScriptHex(data: DomainRegistrationQuoteData): string {
  const payload = Uint8Array.from([...domainQuoteDataBytes(data), ...hexToBytes(data.signature)]);
  const size = payload.length;
  const push = size <= 75 ? Uint8Array.of(size) : size <= 255 ? Uint8Array.of(0x4c, size) : Uint8Array.of(0x4d, size & 0xff, size >> 8);
  return `006a${bytesToHex(Uint8Array.from([...push, ...payload]))}`;
}

/** 名称必须是域名协议规范化规则下的单标签原样（与 keymaster-domain-protocol normalizeName 同口径）。 */
function assertQuoteName(name: string): void {
  const size = (value: string) => new TextEncoder().encode(value).length;
  if (!name || name.includes(".") || size(name) > 255) {
    throw invalidPaymentRequest("Invalid registration quote name");
  }
  let normalized: string;
  try {
    normalized = ens_normalize(name);
  } catch {
    throw invalidPaymentRequest("Invalid registration quote name");
  }
  if (!normalized || normalized.includes(".") || size(normalized) > 255 || normalized !== name) {
    throw invalidPaymentRequest("Invalid registration quote name");
  }
}

function readQuoteLeb128(bytes: Uint8Array, offset: number): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  for (;;) {
    if (pos >= bytes.length) return null;
    const byte = bytes[pos++]!;
    value += BigInt(byte % 128) << shift;
    if (byte < 128) return { value, next: pos };
    shift += 7n;
    if (shift > 63n) return null;
  }
}

/** 从实际脚本字节严格反向解析报价（最短单次 push、字段边界与签名槽）。 */
export function parseDomainQuoteScript(scriptHex: string): DomainRegistrationQuoteData | null {
  let bytes: Uint8Array;
  try {
    bytes = hexToBytes(scriptHex);
  } catch {
    return null;
  }
  if (bytes.length < 2 || bytes[0] !== 0x00 || bytes[1] !== 0x6a) return null;
  let pos = 2;
  const opcode = bytes[pos++]!;
  let pushLength: number;
  if (opcode === 0x4c) {
    if (pos >= bytes.length) return null;
    pushLength = bytes[pos++]!;
    if (pushLength <= 75) return null;
  } else if (opcode === 0x4d) {
    if (pos + 1 >= bytes.length) return null;
    pushLength = bytes[pos]! | (bytes[pos + 1]! << 8);
    pos += 2;
    if (pushLength <= 255) return null;
  } else if (opcode <= 75) {
    pushLength = opcode;
  } else {
    return null;
  }
  if (pos + pushLength !== bytes.length) return null;
  const payload = bytes.subarray(pos, pos + pushLength);
  if (payload.length < 4 + 33 + 64) return null;
  if (payload[0] !== 0x6b || payload[1] !== 0x6d || payload[2] !== 0x64 || payload[3] !== 1) return null;
  const amount = readQuoteLeb128(payload, 4);
  if (!amount || amount.value < 1n || amount.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const stop = readQuoteLeb128(payload, amount.next);
  if (!stop || stop.value < 1n || stop.value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const years = payload[stop.next];
  if (years === undefined || years < 1 || years > 100) return null;
  const buyerBytes = payload.subarray(stop.next + 1, stop.next + 34);
  if (buyerBytes.length !== 33 || (buyerBytes[0] !== 0x02 && buyerBytes[0] !== 0x03)) return null;
  const nameBytes = payload.subarray(stop.next + 34, payload.length - 64);
  if (!nameBytes.length) return null;
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
  } catch {
    return null;
  }
  try {
    assertQuoteName(name);
  } catch {
    return null;
  }
  return {
    name,
    amount: Number(amount.value),
    stopHeight: Number(stop.value),
    years,
    buyerPublicKeyHex: bytesToHex(buyerBytes),
    signature: bytesToHex(payload.subarray(payload.length - 64)),
  };
}

function assertCompressedPoint(publicKeyHex: string, label: string): void {
  if (!/^(02|03)[0-9a-f]{64}$/u.test(publicKeyHex)) throw invalidPaymentRequest(`Invalid ${label}`);
  try {
    secp256k1.Point.fromHex(publicKeyHex);
  } catch {
    throw invalidPaymentRequest(`Invalid ${label}`);
  }
}

export const domainQuoteInterpreter: PaymentInterpreter = {
  id: "domain-registration-quote",
  matches(outputs) {
    return outputs.length === 2 && outputs[1]?.type === "data" && outputs[1].protocol === DOMAIN_REGISTRATION_QUOTE_PROTOCOL;
  },
  build(outputs, ctx) {
    const payment = outputs[0] as P2pkhPaymentOutput;
    const quoteOutput = outputs[1] as DomainRegistrationQuoteOutput;
    if (!payment || payment.type !== "p2pkh" || !quoteOutput || quoteOutput.type !== "data" ||
      quoteOutput.protocol !== DOMAIN_REGISTRATION_QUOTE_PROTOCOL || quoteOutput.version !== 1 || quoteOutput.amount !== 0) {
      throw invalidPaymentRequest("Domain registration quote outputs must be [p2pkh payment, data]");
    }
    const data = quoteOutput.data;
    assertQuoteName(data.name);
    if (!Number.isSafeInteger(data.amount) || data.amount < 1 || !Number.isSafeInteger(data.stopHeight) || data.stopHeight < 1 ||
      !Number.isSafeInteger(data.years) || data.years < 1 || data.years > 100 || !/^[0-9a-f]{128}$/u.test(data.signature)) {
      throw invalidPaymentRequest("Invalid registration quote fields");
    }
    assertCompressedPoint(data.buyerPublicKeyHex, "quote buyer public key");
    // 购买方必须为当前付款钱包、报价金额必须等于实际付款：冲突直接拒绝，不进审批。
    if (data.buyerPublicKeyHex.toLowerCase() !== ctx.walletPublicKeyHex.toLowerCase()) {
      throw invalidPaymentRequest("Registration quote buyer does not match the wallet");
    }
    if (payment.amount !== data.amount) {
      throw invalidPaymentRequest("Registration quote amount does not match the payment amount");
    }
    // 有效期：以钱包可信链尖高度判定；不可用时停放（不得自动付款），链尖已达止付高度时拒绝
    // （下一入块高度必然超过有效范围，与域名服务交割规则一致）。
    if (ctx.currentHeight === undefined) {
      throw internalPaymentFailure("Chain height is unavailable for registration quote");
    }
    if (ctx.currentHeight >= data.stopHeight) {
      throw invalidPaymentRequest("Registration quote has expired");
    }
    const paymentScriptHex = p2pkhScriptHex(payment, ctx.network);
    let verified = false;
    if (ctx.trustedPublisherPublicKeyHex) {
      const publisher = ctx.trustedPublisherPublicKeyHex.toLowerCase();
      try {
        secp256k1.Point.fromHex(publisher);
      } catch {
        const error = new Error("Configured publisher public key is invalid") as Error & { code: string };
        error.code = "internal_error";
        throw error;
      }
      const dataBytes = domainQuoteDataBytes(data);
      const valid = secp256k1.verify(hexToBytes(data.signature), sha256(dataBytes), hexToBytes(publisher), { prehash: false, format: "compact", lowS: true });
      if (!valid) throw invalidPaymentRequest("Registration quote signature is invalid");
      // 收款绑定：实际收款地址哈希必须等于可信发布者公钥的 P2PKH 哈希。
      const recipientHash = p2pkhHash160(payment.address, ctx.network);
      const publisherHash = ripemd160(sha256(hexToBytes(publisher)));
      if (bytesToHex(recipientHash) !== bytesToHex(publisherHash)) {
        throw invalidPaymentRequest("Registration quote recipient does not match the publisher");
      }
      verified = true;
    }
    const plan: DomainQuotePlan = {
      data,
      verified,
      publisherPublicKeyHex: ctx.trustedPublisherPublicKeyHex ? ctx.trustedPublisherPublicKeyHex.toLowerCase() : null,
      publisherAddress: payment.address,
    };
    return {
      interpreterId: "domain-registration-quote",
      outputs: [
        { amount: payment.amount, scriptHex: paymentScriptHex },
        { amount: 0, scriptHex: domainQuoteScriptHex(data) },
      ],
      plan,
    };
  },
  parse(preview, ctx, built) {
    assertFrozenMatchesBuilt(preview, built);
    const business = preview.outputs.filter(output => output.role === "business");
    const plan = built.plan as DomainQuotePlan | undefined;
    if (!plan || business.length !== 2) {
      throw internalPaymentFailure("Frozen registration quote does not match the approved plan");
    }
    // 从实际冻结脚本反向解析报价并与计划逐字段核对；再独立验签与收款绑定。
    const parsed = parseDomainQuoteScript(business[1]!.scriptHex);
    if (!parsed || parsed.name !== plan.data.name || parsed.amount !== plan.data.amount ||
      parsed.stopHeight !== plan.data.stopHeight || parsed.years !== plan.data.years ||
      parsed.buyerPublicKeyHex !== plan.data.buyerPublicKeyHex || parsed.signature !== plan.data.signature ||
      domainQuoteScriptHex(parsed) !== business[1]!.scriptHex.toLowerCase()) {
      throw internalPaymentFailure("Frozen registration quote differs from the approved plan");
    }
    let verified = false;
    if (plan.verified) {
      const publisher = ctx.trustedPublisherPublicKeyHex?.toLowerCase();
      if (!publisher || publisher !== plan.publisherPublicKeyHex) {
        throw internalPaymentFailure("Registration quote publisher changed after planning");
      }
      const valid = secp256k1.verify(hexToBytes(parsed.signature), sha256(domainQuoteDataBytes(parsed)), hexToBytes(publisher), { prehash: false, format: "compact", lowS: true });
      if (!valid) throw internalPaymentFailure("Registration quote signature verification failed on frozen output");
      const recipientScript = business[0]!.scriptHex.toLowerCase();
      const recipientHashHex = /^76a914([0-9a-f]{40})88ac$/u.exec(recipientScript)?.[1];
      if (!recipientHashHex || recipientHashHex !== bytesToHex(ripemd160(sha256(hexToBytes(publisher))))) {
        throw internalPaymentFailure("Registration quote recipient differs from the publisher");
      }
      verified = true;
    }
    const outputs = business.map((output, index) => {
      if (index === 1) {
        return {
          vout: output.vout,
          kind: "domain-quote" as const,
          known: verified,
          scriptHex: output.scriptHex.toLowerCase(),
          amountSats: output.valueSats,
          ...(verified ? {} : { unknownReason: `域名注册报价 ${parsed.name} ${parsed.years} 年 ${parsed.amount} sat（买方 ${parsed.buyerPublicKeyHex.slice(0, 10)}…，截止高度 ${parsed.stopHeight}；发布者身份及报价未经验证）` }),
        };
      }
      return parseRecipientOutput(output.scriptHex, output.valueSats, output.vout, ctx);
    });
    const unknownReasons = outputs.filter(output => !output.known).map(output => `输出 ${output.vout}：${output.unknownReason ?? "未知"}`);
    return {
      identified: true,
      autoEligibleByProtocol: verified,
      hasData: true,
      signing: "existing-proof",
      businessType: "domain-registration-quote",
      summaryKind: "域名注册付款",
      domainQuote: {
        name: parsed.name,
        amount: parsed.amount,
        stopHeight: parsed.stopHeight,
        years: parsed.years,
        buyerPublicKeyHex: parsed.buyerPublicKeyHex,
        publisherAddress: plan.publisherAddress,
        ...(verified ? { publisherPublicKeyHex: plan.publisherPublicKeyHex ?? undefined } : {}),
        verified,
      },
      outputs,
      unknownReasons,
    };
  },
};