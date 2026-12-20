import type { ConnectPaymentStatus } from "@keymaster/contracts";

/** 仅将明确的未签名选币错误转为公开原因码。诊断详情和金额留在钱包。 */
export function paymentFailureReason(status: ConnectPaymentStatus, reason?: string) {
  if (reason === "cancelled" || reason === "input-conflict") return reason;
  if (status === "not_signed" && /^(?:UtmError: )?(?:no-utxos|insufficient)(?:$|: )/u.test(reason ?? "")) {
    return "insufficient_balance";
  }
  return "payment-unresolved";
}
