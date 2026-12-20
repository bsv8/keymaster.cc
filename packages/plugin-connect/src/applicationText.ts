import type { I18nValues, ProtocolCommandRecord, ProtocolMethod } from "@keymaster/contracts";
import { APPLICATION_OPERATION_LABELS } from "@keymaster/contracts";
import { requiresApplicationApproval } from "./applicationPermissions.js";

type Translate = (key: string, values?: I18nValues) => string;

export function operationText(t: Translate, method: ProtocolMethod): string {
  return APPLICATION_OPERATION_LABELS[method] ? t(`connect.operation.${method}`) : t("connect.center.operation");
}

export function paymentNeedsVerification(command: ProtocolCommandRecord): boolean {
  return Boolean(command.paymentStatus &&
    !["accepted", "already_known", "not_signed", "failed"].includes(command.paymentStatus));
}

export function commandStatusText(t: Translate, command: ProtocolCommandRecord): string {
  if (command.paymentStatus) {
    if (["accepted", "already_known"].includes(command.paymentStatus)) return t("connect.payment.execution.accepted");
    if (command.paymentStatus === "not_signed" && command.failureReason === "insufficient_balance") return t("connect.payment.execution.insufficient");
    if (command.paymentStatus === "not_signed") return t("connect.payment.execution.notSigned");
    if (command.paymentStatus === "failed") return t("connect.payment.execution.failed");
    return t("connect.payment.execution.unresolved");
  }
  if (command.status === "timed_out" || command.failureReason === "request_timeout" || command.phase === "timed_out") {
    return t("connect.status.timed_out");
  }
  const phase = ["approved", "rejected", "failed", "executing", "queued", "confirming", "waiting_unlock_manual", "waiting_unlock_auto"]
    .includes(command.phase) ? command.phase : "pending";
  return t(`connect.status.${phase}`);
}

export function commandApprovalText(t: Translate, command: ProtocolCommandRecord): string | undefined {
  if (command.manualApprovedAt) return t("connect.permission.manual");
  if (command.autoApproved) {
    return requiresApplicationApproval(command.method)
      ? t("connect.permission.automatic", { permission: t(`connect.permission.${command.method}`) })
      : t("connect.permission.connection");
  }
  return command.phase === "rejected" ? t("connect.permission.rejected") : undefined;
}
