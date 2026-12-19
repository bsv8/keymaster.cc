// 普通收款解释器：p2pkh / p2pk / multisig 类型化输出的构造与冻结预览解析。
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { interpretLockingScript } from "keymaster-connect/script";
import type { MultisigPaymentOutput, P2pkPaymentOutput, P2pkhPaymentOutput, PaymentPayOutput, RecipientPaymentOutput } from "keymaster-connect/protocol";
import { assertFrozenMatchesBuilt, invalidPaymentRequest, type BuiltPayment, type IdentifiedPaymentOutput, type InterpreterContext, type PaymentInterpreter, type PaymentInterpretation } from "./types.js";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58Check 解码为 hash160；版本字节必须匹配当前网络，校验和错误即拒绝。 */
export function p2pkhHash160(address: string, network: "main" | "test"): Uint8Array {
  if (!address || address.length < 26 || address.length > 35) throw invalidPaymentRequest("Invalid P2PKH address");
  let num = 0n;
  for (const ch of address) {
    const index = BASE58_ALPHABET.indexOf(ch);
    if (index < 0) throw invalidPaymentRequest("Invalid P2PKH address");
    num = num * 58n + BigInt(index);
  }
  let leadingZeros = 0;
  while (leadingZeros < address.length && address[leadingZeros] === "1") leadingZeros++;
  const bodyHex = num === 0n ? "" : num.toString(16).padStart(num.toString(16).length + (num.toString(16).length % 2), "0");
  const body = bodyHex ? hexToBytes(bodyHex) : new Uint8Array();
  const bytes = new Uint8Array(leadingZeros + body.length);
  bytes.set(body, leadingZeros);
  const expectedVersion = network === "main" ? 0x00 : 0x6f;
  if (bytes.length !== 25 || bytes[0] !== expectedVersion) throw invalidPaymentRequest("P2PKH address network mismatch");
  const checksum = sha256(sha256(bytes.subarray(0, 21)));
  for (let i = 0; i < 4; i++) if (bytes[21 + i] !== checksum[i]) throw invalidPaymentRequest("Invalid P2PKH address checksum");
  return bytes.subarray(1, 21);
}

export function p2pkhScriptHex(output: P2pkhPaymentOutput, network: "main" | "test"): string {
  return `76a914${bytesToHex(p2pkhHash160(output.address, network))}88ac`;
}

function assertCompressedPoint(publicKeyHex: string): void {
  try {
    secp256k1.Point.fromHex(publicKeyHex);
  } catch {
    throw invalidPaymentRequest("Invalid compressed public key");
  }
}

export function p2pkScriptHex(output: P2pkPaymentOutput): string {
  assertCompressedPoint(output.publicKey);
  return `21${output.publicKey}ac`;
}

export function multisigScriptHex(output: MultisigPaymentOutput): string {
  for (const key of output.publicKeys) assertCompressedPoint(key);
  const m = (0x50 + output.threshold).toString(16).padStart(2, "0");
  const n = (0x50 + output.publicKeys.length).toString(16).padStart(2, "0");
  return `${m}${output.publicKeys.map(key => `21${key}`).join("")}${n}ae`;
}

export function recipientScriptHex(output: RecipientPaymentOutput, network: "main" | "test"): string {
  if (output.type === "p2pkh") return p2pkhScriptHex(output, network);
  if (output.type === "p2pk") return p2pkScriptHex(output);
  return multisigScriptHex(output);
}

function isRecipient(output: PaymentPayOutput): output is RecipientPaymentOutput {
  return output.type !== "data";
}

/** 对冻结预览的单个收款输出做脚本解析（第一层事实，供各协议模块复用）。 */
export function parseRecipientOutput(
  scriptHex: string,
  valueSats: string,
  vout: number,
  ctx: InterpreterContext,
): IdentifiedPaymentOutput {
  const amount = Number(valueSats);
  const interpreted = (() => {
    try {
      return Number.isSafeInteger(amount) && amount >= 0 ? interpretLockingScript(scriptHex, amount) : null;
    } catch {
      return null;
    }
  })();
  const base = { vout, scriptHex: scriptHex.toLowerCase(), amountSats: valueSats };
  if (interpreted?.kind === "p2pkh" || interpreted?.kind === "p2pk") {
    return { ...base, kind: interpreted.kind, known: true };
  }
  if (interpreted?.kind === "multisig") {
    if (interpreted.publicKeysHex.some(key => key.toLowerCase() === ctx.walletPublicKeyHex.toLowerCase())) {
      return { ...base, kind: "multisig", known: false, unknownReason: "包含本钱包参与的多签，无法从脚本认定业务类型" };
    }
    return { ...base, kind: "multisig", known: true };
  }
  if (interpreted?.kind === "op_return") {
    return { ...base, kind: "op-return", known: false, unknownReason: "无法识别的数据输出" };
  }
  return { ...base, kind: "unknown", known: false, unknownReason: "未知锁定脚本" };
}

export const ordinaryInterpreter: PaymentInterpreter = {
  id: "ordinary",
  matches(outputs) {
    return outputs.length > 0 && outputs.every(isRecipient);
  },
  build(outputs, ctx) {
    const built: BuiltPayment = {
      interpreterId: "ordinary",
      outputs: outputs.map(output => ({
        amount: (output as RecipientPaymentOutput).amount,
        scriptHex: recipientScriptHex(output as RecipientPaymentOutput, ctx.network),
      })),
    };
    return built;
  },
  parse(preview, ctx, built) {
    assertFrozenMatchesBuilt(preview, built);
    const business = preview.outputs.filter(output => output.role === "business");
    const outputs: IdentifiedPaymentOutput[] = business.map(output => parseRecipientOutput(output.scriptHex, output.valueSats, output.vout, ctx));
    const unknownReasons = outputs.filter(output => !output.known).map(output => `输出 ${output.vout}：${output.unknownReason ?? "未知"}`);
    if (!business.length) unknownReasons.push("缺少业务输出");
    const identified = business.length > 0 && outputs.every(output => output.known);
    if (!identified && business.length > 0 && outputs.every(output => output.known)) unknownReasons.push("业务输出组合不是已支持的交易类型");
    return {
      identified,
      autoEligibleByProtocol: identified,
      hasData: false,
      signing: "none",
      businessType: identified ? "ordinary-payment" : "unknown",
      outputs,
      unknownReasons,
    };
  },
};
