import type { PluginDatabaseConnection } from "@keymaster/contracts";
import type { P2pkhLocalInputClaim, P2pkhProtocolSubmission } from "./p2pkhContracts.js";
import { createP2pkhDatabaseRepository } from "./storage/p2pkhDatabaseRepository.js";

// 钱包协议 WAL：提交行在 protocol_submissions，输入 claim 在 local_claims，
// 原文在 raw_txs（预签时与提交行同一事务写入）。putProtocolSubmission 先校验
// 身份不可变（canonicalTxid/publicKeyHex/network 与已存记录一致），再以行
// revision CAS 推进，并快照该 submission 在 local_claims 中的 claim 行。
const statuses = new Set<string>(["prepared", "broadcast-pending-woc", "woc-observed-unconfirmed", "woc-confirmed", "woc-dropped", "rejected", "unknown", "provider-inconsistent"]);
const txidPattern = /^[a-f0-9]{64}$/u;

function assertValidSubmission(row: P2pkhProtocolSubmission): void {
  if (!row || typeof row.id !== "string" || !txidPattern.test(row.canonicalTxid)
    || !/^(02|03)[a-f0-9]{64}$/u.test(row.publicKeyHex) || !["main", "test"].includes(row.network)
    || !statuses.has(row.status) || !Array.isArray(row.inputs) || !row.inputs.length
    || !Array.isArray(row.localInputClaimIds) || !Array.isArray(row.protectedClaimIds)
    || !row.inputs.every(input => txidPattern.test(input.txid) && Number.isSafeInteger(input.vout) && input.vout >= 0)
    || !row.localInputClaimIds.every(id => typeof id === "string")
    || !row.protectedClaimIds.every(id => typeof id === "string")) {
    throw new Error("Corrupt protocol evidence; spending blocked");
  }
}

function assertValidClaim(claim: P2pkhLocalInputClaim, submission: P2pkhProtocolSubmission): void {
  if (typeof claim.id !== "string" || claim.submissionId !== submission.id || claim.publicKeyHex !== submission.publicKeyHex
    || claim.network !== submission.network || !txidPattern.test(claim.txid)
    || !Number.isSafeInteger(claim.vout) || claim.vout < 0
    || !["active", "isolated", "released", "confirmed"].includes(claim.state)) {
    throw new Error("Corrupt protocol evidence; spending blocked");
  }
}

/** Wallet protocol WAL only; ordinary UTXO and chain data remain in their existing owners. */
export function createWorkerProtocolEvidence(connection: PluginDatabaseConnection) {
  const repository = createP2pkhDatabaseRepository(connection);
  return {
    async getProtocolSubmission(id: string) {
      const row = await repository.getProtocolSubmission(id);
      if (!row) return undefined;
      assertValidSubmission(row);
      if (row.id !== id) throw new Error("Protocol evidence id mismatch");
      return row;
    },
    async listProtocolSubmissions() {
      const rows = await repository.listProtocolSubmissions();
      for (const row of rows) assertValidSubmission(row);
      return rows;
    },
    async listLocalInputClaims() {
      const submissions = await repository.listProtocolSubmissions();
      const out: P2pkhLocalInputClaim[] = [];
      for (const submission of submissions) {
        assertValidSubmission(submission);
        for (const claim of await repository.claimsForSubmission(submission.id)) {
          assertValidClaim(claim, submission);
          out.push(claim);
        }
      }
      return out;
    },
    async tryClaimInputs(input: Parameters<typeof repository.tryClaimInputs>[0]) {
      return repository.tryClaimInputs(input);
    },
    async putProtocolSubmission(row: P2pkhProtocolSubmission, rawHex?: string) {
      assertValidSubmission(row);
      // 与旧实现一致的身份不可变校验（冲突错误信息不变）；rawHex 给定时与提交
      // 行、claim 快照在同一事务写入 raw_txs，键为 canonicalTxid。
      await repository.putProtocolSubmission(row, rawHex);
    },
    async releaseLocalInputClaims(ids: string[]) {
      await repository.releaseLocalInputClaims(ids);
    },
  };
}
