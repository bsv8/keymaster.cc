// 付款协议解释器共享类型：每个协议模块独立实现 validate/build/parse/explain/sign/verify 职责，
// 只产出事实与计划，不批准付款、不记账、不广播。
import type { P2pkhConnectPaymentPreview } from "@keymaster/contracts";
import type { PaymentPayOutput } from "keymaster-connect/protocol";

export type PaymentSigningRequirement = "none" | "existing-proof" | "wallet-sign";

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

/**
 * 整笔解释结论：识别完整性、协议自动资格、含数据、附签需求四项独立事实，
 * 由统一授权层结合数据发布开关与双额度做一次决定（见 applicationPermissions）。
 */
export interface DomainQuoteFacts {
  name: string;
  amount: number;
  stopHeight: number;
  years: number;
  buyerPublicKeyHex: string;
  publisherAddress: string;
  publisherPublicKeyHex?: string;
  verified: boolean;
}

export interface DomainOrderFacts {
  orderId: string;
}

export interface PaymentInterpretation {
  identified: boolean;
  autoEligibleByProtocol: boolean;
  hasData: boolean;
  signing: PaymentSigningRequirement;
  businessType: PaymentBusinessType;
  summaryKind?: string;
  mapData?: { type: string; format: string; content: string; father?: string };
  /** 结构化业务事实（独立于是否验签通过，供审批/历史复用）。 */
  domainQuote?: DomainQuoteFacts;
  domainOrder?: DomainOrderFacts;
  outputs: IdentifiedPaymentOutput[];
  unknownReasons: string[];
}

/** 兼容旧名称：返回值已拆为四项独立事实，禁止再用单布尔表达自动资格。 */
export type PaymentIdentification = PaymentInterpretation;

export interface InterpreterContext {
  network: "main" | "test";
  walletPublicKeyHex: string;
  origin: string;
  /** 钱包域名服务配置中与可信 origin 匹配的可信发布者公钥；未配置时 undefined（仅域名报价）。 */
  trustedPublisherPublicKeyHex?: string;
  /** 钱包可信来源的当前链尖高度（仅域名报价有效期检查）；未取得时 undefined，报价必须停放。 */
  currentHeight?: number;
}

/** 已具体化的业务输出（钱包内部：金额 sat + 完整脚本）。 */
export interface ConcreteBusinessOutput {
  amount: number;
  scriptHex: string;
}

export interface BuiltPayment {
  interpreterId: string;
  outputs: ConcreteBusinessOutput[];
  /** 协议模块计划（模块私有形状，例如 MAP 占位脚本与模板数据）。 */
  plan?: unknown;
}

export interface PaymentInterpreter {
  readonly id: string;
  /** typed 请求组合是否归本解释器。 */
  matches(outputs: PaymentPayOutput[]): boolean;
  /** validate + build：校验字段与组合，构造具体脚本；非法请求抛 invalid_request（code）。 */
  build(outputs: PaymentPayOutput[], ctx: InterpreterContext): BuiltPayment;
  /** parse + explain：对冻结预览解析并生成可展示事实。 */
  parse(preview: P2pkhConnectPaymentPreview, ctx: InterpreterContext, built: BuiltPayment): PaymentInterpretation;
}

/** 协议非法/冲突的拒绝错误（进入人工审批的门槛之外，直接拒绝整笔）。 */
export function invalidPaymentRequest(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = "invalid_request";
  return error;
}

/** 内部一致性失败（冻结交易与计划不符、可信高度不可用等）：停止执行，不降级人工。 */
export function internalPaymentFailure(message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = "internal_error";
  return error;
}

/**
 * 冻结预览与构造计划的逐项一致性：业务输出数量、顺序、金额与完整脚本必须与
 * 结构化请求构造结果完全一致；任何偏差直接停止执行（不降级人工）。
 */
export function assertFrozenMatchesBuilt(preview: P2pkhConnectPaymentPreview, built: BuiltPayment): void {
  const business = preview.outputs.filter(output => output.role === "business");
  if (business.length !== built.outputs.length) {
    throw internalPaymentFailure("Frozen payment outputs differ from the approved plan");
  }
  for (let i = 0; i < business.length; i++) {
    if (business[i]!.valueSats !== String(built.outputs[i]!.amount) ||
      business[i]!.scriptHex.toLowerCase() !== built.outputs[i]!.scriptHex.toLowerCase()) {
      throw internalPaymentFailure("Frozen payment outputs differ from the approved plan");
    }
  }
}
