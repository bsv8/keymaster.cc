// BMAP v1 发布解释器：钱包按会话作者构造占位脚本；批准后按完整交易模板摘要附签，
// 签名写入后由冻结计划验证恢复一致。链上布局与签名域见 MAP 发布签名 v1。
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { buildMapPublicationScript, MAP_SIGNATURE_PLACEHOLDER } from "@keymaster/contracts/signing";
import type { MapPublicationOutput } from "keymaster-connect/protocol";
import { parseRecipientOutput } from "./ordinary.js";
import { assertFrozenMatchesBuilt, invalidPaymentRequest, type BuiltPayment, type PaymentInterpreter, type PaymentInterpretation } from "./types.js";

export interface BmapPlan {
  data: MapPublicationOutput["data"];
  authorPublicKeyHex: string;
  scriptHex: string;
}

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * 对冻结计划的模板摘要生成协议签名：校验摘要绑定与格式，规范 low-S。
 * 实际密钥操作由钱包 Vault 回调执行；本模块不批准、不记账、不广播。
 */
export async function signBmapTemplateDigest(
  plan: BmapPlan,
  digestHex: string,
  expectedDigestHex: string | undefined,
  signDigest: (digest: Uint8Array) => Promise<Uint8Array>,
): Promise<string> {
  if (expectedDigestHex && expectedDigestHex.toLowerCase() !== digestHex.toLowerCase()) {
    throw new Error("MAP template digest mismatch");
  }
  if (!/^[0-9a-f]{64}$/iu.test(digestHex)) throw new Error("Invalid MAP template digest");
  void plan;
  let signature = await signDigest(hexToBytes(digestHex));
  if (signature.length !== 64) throw new Error("Invalid MAP signature");
  let s = BigInt("0x" + bytesToHex(signature.subarray(32)));
  if (s > CURVE_ORDER / 2n) {
    s = CURVE_ORDER - s;
    const sBytes = new Uint8Array(32);
    let remaining = s;
    for (let index = 31; index >= 0; index--) { sBytes[index] = Number(remaining & 0xffn); remaining >>= 8n; }
    signature = new Uint8Array([...signature.subarray(0, 32), ...sBytes]);
  }
  return bytesToHex(signature);
}

export const bmapInterpreter: PaymentInterpreter = {
  id: "bmap",
  matches(outputs) {
    return outputs.length === 1 && outputs[0]?.type === "data" && outputs[0].protocol === "bmap";
  },
  build(outputs, ctx) {
    const output = outputs[0] as MapPublicationOutput;
    if (!output || output.type !== "data" || output.protocol !== "bmap" || output.version !== 1 || output.amount !== 0) {
      throw invalidPaymentRequest("BMAP publication output is unsupported");
    }
    const authorPublicKeyHex = ctx.walletPublicKeyHex.toLowerCase();
    const scriptHex = bytesToHex(buildMapPublicationScript(output.data, authorPublicKeyHex, MAP_SIGNATURE_PLACEHOLDER));
    const plan: BmapPlan = { data: output.data, authorPublicKeyHex, scriptHex };
    return { interpreterId: "bmap", outputs: [{ amount: 0, scriptHex }], plan };
  },
  parse(preview, ctx, built) {
    assertFrozenMatchesBuilt(preview, built);
    const business = preview.outputs.filter(output => output.role === "business");
    const plan = built.plan as BmapPlan | undefined;
    const outputs = business.map((output, index) => {
      if (plan && index === 0 && output.valueSats === "0" && output.scriptHex.toLowerCase() === plan.scriptHex.toLowerCase()) {
        return { vout: output.vout, kind: "map" as const, known: true, scriptHex: output.scriptHex.toLowerCase(), amountSats: output.valueSats };
      }
      return parseRecipientOutput(output.scriptHex, output.valueSats, output.vout, ctx);
    });
    const isMap = Boolean(plan) && business.length === 1 && outputs[0]?.kind === "map";
    const unknownReasons = outputs.filter(output => !output.known).map(output => `输出 ${output.vout}：${output.unknownReason ?? "未知"}`);
    if (!business.length) unknownReasons.push("缺少业务输出");
    if (!isMap && outputs.some(output => output.kind === "map")) unknownReasons.push("MAP 占位与其他业务输出混合：不认定为规范 MAP 发布");
    return {
      identified: isMap,
      autoEligibleByProtocol: isMap,
      hasData: true,
      signing: "wallet-sign",
      businessType: isMap ? "map-publication" : "unknown",
      ...(isMap && plan ? {
        summaryKind: plan.data.type === "reply" ? "MAP 回复发布" : plan.data.format.startsWith("application/") ? "MAP 数据引用发布" : "MAP 文章发布",
        mapData: { type: plan.data.type, format: plan.data.format, content: plan.data.content, ...("father" in plan.data && plan.data.father ? { father: plan.data.father } : {}) },
      } : {}),
      outputs,
      unknownReasons,
    };
  },
};
