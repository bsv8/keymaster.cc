// 域名订单付款解释器：仅凭 16 字节订单标识无法确认续费/购买/卖方，结构已识别但
// 业务证据不足，恒人工确认并警告；不得擅自解释为具体订单业务。
import type { DomainOrderData, DomainOrderOutput } from "keymaster-connect/protocol";
import { parseRecipientOutput, recipientScriptHex } from "./ordinary.js";
import { assertFrozenMatchesBuilt, internalPaymentFailure, invalidPaymentRequest, type BuiltPayment, type PaymentInterpreter } from "./types.js";

export const DOMAIN_ORDER_PROTOCOL = "keymaster.domain.order";

export interface DomainOrderPlan {
  data: DomainOrderData;
}

export const domainOrderInterpreter: PaymentInterpreter = {
  id: "domain-order",
  matches(outputs) {
    return outputs.length === 2 && outputs[1]?.type === "data" && outputs[1].protocol === DOMAIN_ORDER_PROTOCOL;
  },
  build(outputs, ctx) {
    const recipient = outputs[0];
    const orderOutput = outputs[1] as DomainOrderOutput;
    if (!recipient || recipient.type === "data" || !orderOutput || orderOutput.type !== "data" ||
      orderOutput.protocol !== DOMAIN_ORDER_PROTOCOL || orderOutput.version !== 1 || orderOutput.amount !== 0) {
      throw invalidPaymentRequest("Domain order outputs must be [recipient payment, data]");
    }
    if (!/^[0-9a-f]{32}$/u.test(orderOutput.data.orderId)) {
      throw invalidPaymentRequest("Invalid domain order id");
    }
    const plan: DomainOrderPlan = { data: orderOutput.data };
    return {
      interpreterId: "domain-order",
      outputs: [
        { amount: recipient.amount, scriptHex: recipientScriptHex(recipient, ctx.network) },
        { amount: 0, scriptHex: `006a10${orderOutput.data.orderId}` },
      ],
      plan,
    };
  },
  parse(preview, ctx, built) {
    assertFrozenMatchesBuilt(preview, built);
    const business = preview.outputs.filter(output => output.role === "business");
    const plan = built.plan as DomainOrderPlan | undefined;
    if (!plan || business.length !== 2) {
      throw internalPaymentFailure("Frozen domain order does not match the approved plan");
    }
    // 从实际冻结脚本反向解析订单标识并与计划核对。
    const orderId = /^006a10([0-9a-f]{32})$/u.exec(business[1]!.scriptHex.toLowerCase())?.[1];
    if (!orderId || orderId !== plan.data.orderId) {
      throw internalPaymentFailure("Frozen domain order differs from the approved plan");
    }
    const outputs = business.map((output, index) => {
      if (index === 1) {
        return {
          vout: output.vout,
          kind: "domain-order" as const,
          known: false,
          scriptHex: output.scriptHex.toLowerCase(),
          amountSats: output.valueSats,
          unknownReason: "域名订单付款标记，无法确认订单内容与收款业务",
        };
      }
      return parseRecipientOutput(output.scriptHex, output.valueSats, output.vout, ctx);
    });
    const unknownReasons = outputs.filter(output => !output.known).map(output => `输出 ${output.vout}：${output.unknownReason ?? "未知"}`);
    return {
      identified: true,
      autoEligibleByProtocol: false,
      hasData: true,
      signing: "none",
      businessType: "domain-order-payment",
      domainOrder: { orderId },
      outputs,
      unknownReasons,
    };
  },
};