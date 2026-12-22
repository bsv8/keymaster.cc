import type { SqliteDomainClient, P2pkhPaymentLookupResult } from "@keymaster/contracts";
import type { FundingIdentity } from "./p2pkhUtxoManager.js";
import type { SubmissionPlan } from "./p2pkhSubmissionRuntime.js";
import { calcTxidFromRawTxHex } from "./p2pkhSigner.js";
import { createP2pkhDatabaseRepository } from "./storage/p2pkhDatabaseRepository.js";

// 已签 Connect 付款的资金责任：paymentId -> signed_payments 行 + raw_txs 原文
// + responsibility_inputs 输入关系，三者在 putSigned 的同一事务提交。广播前
// 先落盘；未知结果只能按相同字节查询或重发，不能重签。
export interface SignedPaymentExact {
  version: 1;
  plan: SubmissionPlan & { paymentId: string; allocationId: string };
  rawTxHex: string;
  txid: string;
  status: "unknown" | "accepted" | "already_known" | "failed";
}

function validateRow(row: SignedPaymentExact): void {
  if (row.version !== 1 || !row.plan?.paymentId || !row.plan.allocationId ||
      !Array.isArray(row.plan.inputs) || !row.plan.inputs.length || !["unknown", "accepted", "already_known", "failed"].includes(row.status) ||
      calcTxidFromRawTxHex(row.rawTxHex) !== row.txid) throw new Error("Invalid signed staged payment record");
}

export function createSignedPaymentOutbox(connection: SqliteDomainClient) {
  const repository = createP2pkhDatabaseRepository(connection);
  function sameOwner(row: SignedPaymentExact, scope: FundingIdentity): boolean {
    return row.plan.ownerPublicKeyHex === scope.ownerPublicKeyHex && row.plan.network === scope.network;
  }

  return {
    async putSigned(plan: SubmissionPlan, rawTxHex: string, txid: string) {
      if (!plan.paymentId || !plan.allocationId || !plan.mapPublication) throw new Error("Incomplete signed staged payment plan");
      if (calcTxidFromRawTxHex(rawTxHex) !== txid) throw new Error("Invalid signed staged payment record");
      const row: SignedPaymentExact = { version: 1, plan: { ...plan, paymentId: plan.paymentId, allocationId: plan.allocationId },
        rawTxHex, txid, status: "unknown" };
      validateRow(row);
      const { rawTxHex: _raw, ...record } = row;
      await repository.putSignedPayment(record, rawTxHex);
      return row;
    },
    async get(scope: FundingIdentity & { paymentId: string }) {
      const stored = await repository.getSignedPayment(scope.paymentId);
      if (!stored) return undefined;
      const rawTxHex = await repository.getRawTx(stored.network, stored.txid);
      if (rawTxHex === undefined) throw new Error("Invalid signed staged payment record");
      const row: SignedPaymentExact = { ...structuredClone(stored.record), rawTxHex };
      validateRow(row);
      if (row.txid !== stored.txid || row.plan.allocationId !== stored.allocationId) {
        throw new Error("Invalid signed staged payment record");
      }
      if (!sameOwner(row, scope)) throw new Error("Staged payment owner changed");
      return row;
    },
    async resolve(paymentId: string, status: Exclude<SignedPaymentExact["status"], "unknown">) {
      await repository.resolveSignedPayment(paymentId, status);
    },
    async restoredProtectedInputs(scope: FundingIdentity) {
      return repository.restoredSignedProtectedInputs(scope);
    },
  };
}

export function signedPaymentStatus(row: SignedPaymentExact): P2pkhPaymentLookupResult {
  return { status: row.status === "already_known" ? "accepted" : row.status, txid: row.txid, allocationId: row.plan.allocationId };
}
