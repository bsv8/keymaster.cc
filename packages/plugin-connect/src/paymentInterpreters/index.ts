// 钱包维护的付款协议注册表：收款按 type、数据按 protocol+version 选择解释器。
// 新增协议须新增模块并在此登记，同时给出字段/组合、编码验证、解释事实、附签边界、
// 自动资格与正反样本；模块不直接批准、记账或广播。
import type { P2pkhConnectPaymentPreview } from "@keymaster/contracts";
import type { PaymentPayOutput } from "keymaster-connect/protocol";
import { bmapInterpreter } from "./bmap.js";
import { domainOrderInterpreter } from "./domainOrder.js";
import { domainQuoteInterpreter } from "./domainQuote.js";
import { ordinaryInterpreter } from "./ordinary.js";
import { invalidPaymentRequest, type BuiltPayment, type InterpreterContext, type PaymentInterpreter, type PaymentInterpretation } from "./types.js";

export const paymentInterpreters: readonly PaymentInterpreter[] = [
  bmapInterpreter,
  domainQuoteInterpreter,
  domainOrderInterpreter,
  ordinaryInterpreter,
];

/** 类型化请求 → 具体脚本与协议计划（独立复验组合与字段，非法直接拒绝）。 */
export function buildPaymentPlan(outputs: PaymentPayOutput[], ctx: InterpreterContext): BuiltPayment {
  const interpreter = paymentInterpreters.find(candidate => candidate.matches(outputs));
  if (!interpreter) throw invalidPaymentRequest("Unsupported payment output combination");
  return interpreter.build(outputs, ctx);
}

/** 冻结预览 → 结构化解释结论（对最终交易独立解析，不回显 App 声明）。 */
export function interpretFrozenPayment(preview: P2pkhConnectPaymentPreview, ctx: InterpreterContext, built: BuiltPayment): PaymentInterpretation {
  const interpreter = paymentInterpreters.find(candidate => candidate.id === built.interpreterId);
  if (!interpreter) throw invalidPaymentRequest("Unknown payment interpreter");
  return interpreter.parse(preview, ctx, built);
}
