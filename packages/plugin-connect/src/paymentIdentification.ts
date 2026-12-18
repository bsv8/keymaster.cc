// 付款识别（Worker 侧结构化结论）：第一层逐输出解析，第二层整笔业务组合匹配。
// 最终自动资格由第二层决定；单个输出可识别不证明组合合法，未知组合整笔转人工。
// 硬切换：MAP 只认原生 v1（钱包协议计划占位脚本），历史信封证明不再被识别为 MAP。
import { hexToBytes } from "@noble/hashes/utils.js";
import { interpretLockingScript } from "keymaster-connect/script";
import type { P2pkhConnectPaymentPreview } from "@keymaster/contracts";

export type PaymentBusinessType =
  | "ordinary-payment"
  | "map-publication"
  | "domain-registration-quote"
  | "domain-order-payment"
  | "unknown";

export interface IdentifiedPaymentOutput {
  vout: number;
  kind: "p2pkh" | "p2pk" | "multisig" | "map" | "domain-quote" | "domain-order" | "op-return" | "unknown";
  known: boolean;
  scriptHex: string;
  amountSats: string;
  unknownReason?: string;
}

export interface PaymentIdentification {
  /** 类型层是否完整可识别且允许自动（预算额度另行判断）。 */
  known: boolean;
  autoEligible: boolean;
  businessType: PaymentBusinessType;
  summaryKind?: string;
  mapData?: { type: string; format: string; content: string; father?: string };
  outputs: IdentifiedPaymentOutput[];
  unknownReasons: string[];
}

function readQuoteInteger(bytes: Uint8Array, offset: number): { value: bigint; next: number } | null {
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

/** 域名注册报价数据解析（单 push）；发布者公钥不在交易内，签名无法独立核验时只作事实展示。 */
function parseDomainQuote(scriptHex: string): { amount: bigint; stopHeight: bigint; years: number; buyer: string; name: string } | null {
  let data: Uint8Array;
  try {
    data = hexToBytes(scriptHex);
  } catch {
    return null;
  }
  if (data.length < 2 || data[0] !== 0x00 || data[1] !== 0x6a) return null;
  let offset = 2;
  const opcode = data[offset++]!;
  let pushLength: number;
  if (opcode === 0x4c) {
    if (offset >= data.length) return null;
    pushLength = data[offset++]!;
  } else if (opcode === 0x4d) {
    if (offset + 1 >= data.length) return null;
    pushLength = data[offset]! | (data[offset + 1]! << 8);
    offset += 2;
  } else if (opcode === 0x4e) {
    if (offset + 3 >= data.length) return null;
    pushLength = data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24);
    offset += 4;
  } else if (opcode <= 75) {
    pushLength = opcode;
  } else {
    return null;
  }
  if (offset + pushLength !== data.length) return null;
  const payload = data.subarray(offset, offset + pushLength);
  if (payload.length < 4 + 33 + 64) return null;
  if (payload[0] !== 0x6b || payload[1] !== 0x6d || payload[2] !== 0x64 || payload[3] !== 1) return null;
  const amount = readQuoteInteger(payload, 4);
  if (!amount) return null;
  const stop = readQuoteInteger(payload, amount.next);
  if (!stop) return null;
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
  if (!/^[^\s./]+$/u.test(name)) return null;
  return { amount: amount.value, stopHeight: stop.value, years, buyer: Array.from(buyerBytes, b => b.toString(16).padStart(2, "0")).join(""), name };
}

export function identifyPayment(
  preview: P2pkhConnectPaymentPreview,
  context: { network: "main" | "test"; walletPublicKeyHex: string; origin: string },
  opts?: { mapPlan?: { data: { type: "post" | "reply"; format: string; content: string; father?: string }; authorPublicKeyHex: string; scriptHex: string } },
): PaymentIdentification {
  const business = preview.outputs.filter(output => output.role === "business");
  const outputs: IdentifiedPaymentOutput[] = [];
  let summaryKind: string | undefined;

  const quote = business.length === 2 ? parseDomainQuote(business[1]!.scriptHex) : null;

  for (const [index, output] of business.entries()) {
    const amount = Number(output.valueSats);
    const interpreted = (() => {
      try {
        return Number.isSafeInteger(amount) && amount >= 0 ? interpretLockingScript(output.scriptHex, amount) : null;
      } catch {
        return null;
      }
    })();
    const base = { vout: output.vout, scriptHex: output.scriptHex.toLowerCase(), amountSats: output.valueSats };
    if (quote && index === 1) {
      outputs.push({ ...base, kind: "domain-quote", known: false, unknownReason: `域名注册报价 ${quote.name} ${quote.years} 年 ${quote.amount.toString()} sat（买方 ${quote.buyer.slice(0, 10)}…，截止高度 ${quote.stopHeight.toString()}；发布者签名无法从交易独立核验）` });
      summaryKind = "域名注册付款";
      continue;
    }
    if (interpreted?.kind === "p2pkh" || interpreted?.kind === "p2pk") {
      outputs.push({ ...base, kind: interpreted.kind, known: true });
      continue;
    }
    if (interpreted?.kind === "multisig") {
      if (interpreted.publicKeysHex.some(key => key.toLowerCase() === context.walletPublicKeyHex.toLowerCase())) {
        outputs.push({ ...base, kind: "multisig", known: false, unknownReason: "包含本钱包参与的多签，无法从脚本认定业务类型" });
      } else {
        outputs.push({ ...base, kind: "multisig", known: true });
      }
      continue;
    }
    // 订单标记：006a10 + 16 字节订单 ID，仅凭标记不能确认业务内容。
    if (/^006a10[0-9a-f]{32}$/u.test(output.scriptHex.toLowerCase())) {
      outputs.push({ ...base, kind: "domain-order", known: false, unknownReason: "域名订单付款标记，无法确认订单内容与收款业务" });
      continue;
    }
    // MAP v1 待签占位仅在钱包持有对应协议计划且脚本完全一致时识别；
    // 原始脚本中的同形占位与历史证明脚本均不得当作本次发布。
    if (opts?.mapPlan && output.valueSats === "0" && output.scriptHex.toLowerCase() === opts.mapPlan.scriptHex.toLowerCase()) {
      outputs.push({ ...base, kind: "map", known: true });
      summaryKind = opts.mapPlan.data.type === "reply" ? "MAP 回复发布" : opts.mapPlan.data.format.startsWith("application/") ? "MAP 数据引用发布" : "MAP 文章发布";
      continue;
    }
    if (interpreted?.kind === "op_return") {
      outputs.push({ ...base, kind: "op-return", known: false, unknownReason: "无法识别的数据输出" });
    } else {
      outputs.push({ ...base, kind: "unknown", known: false, unknownReason: "未知锁定脚本" });
    }
  }

  // 第二层：整笔业务组合匹配。逐输出已知不证明组合合法。
  const kinds = outputs.map(output => output.kind);
  let businessType: PaymentBusinessType = "unknown";
  let autoEligible = false;
  const mapData = preview.mapPublication
    ? { type: preview.mapPublication.data.type, format: preview.mapPublication.data.format, content: preview.mapPublication.data.content, ...("father" in preview.mapPublication.data && preview.mapPublication.data.father ? { father: preview.mapPublication.data.father } : {}) }
    : opts?.mapPlan
      ? { type: opts.mapPlan.data.type, format: opts.mapPlan.data.format, content: opts.mapPlan.data.content, ...("father" in opts.mapPlan.data && opts.mapPlan.data.father ? { father: opts.mapPlan.data.father } : {}) }
      : undefined;
  if (business.length === 1 && kinds[0] === "map") {
    businessType = "map-publication";
    autoEligible = true;
  } else if (business.length > 0 && outputs.every(output => output.known && (output.kind === "p2pkh" || output.kind === "p2pk" || output.kind === "multisig"))) {
    businessType = "ordinary-payment";
    autoEligible = true;
  } else if (business.length === 2 && kinds[0] === "p2pkh" && kinds[1] === "domain-quote" && quote) {
    businessType = "domain-registration-quote";
  } else if (business.length === 2 && kinds[1] === "domain-order" && (kinds[0] === "p2pkh" || kinds[0] === "p2pk" || kinds[0] === "multisig")) {
    businessType = "domain-order-payment";
  }
  if (businessType === "unknown" && outputs.some(output => output.kind === "map")) {
    // MAP 占位与其他业务输出混合：不认定为规范 MAP 发布。
    summaryKind = undefined;
  }

  const unknownReasons: string[] = [];
  for (const output of outputs) {
    if (!output.known) unknownReasons.push(`输出 ${output.vout}：${output.unknownReason ?? "未知"}`);
  }
  if (businessType === "domain-registration-quote" && quote && BigInt(business[0]!.valueSats) !== quote.amount) {
    unknownReasons.push("域名报价金额与首笔付款不一致");
  }
  if (businessType === "unknown" && outputs.every(output => output.known)) {
    unknownReasons.push("业务输出组合不是已支持的交易类型");
  }
  if (!business.length) unknownReasons.push("缺少业务输出");
  return {
    known: autoEligible,
    autoEligible,
    businessType,
    ...(summaryKind ? { summaryKind } : {}),
    ...(mapData ? { mapData } : {}),
    outputs,
    unknownReasons,
  };
}
