// 一次性退役清理：彻底硬删旧论坛资金与协议责任（决定 B）。
//
// 只删除可明确归属旧论坛的记录，不触碰 BitFS、普通转账与公共协议账本。
// 幂等：缺失视为已清理；无法确定完整关联的行在删除前抛错，不计成功。
// 数据库版扫描 protocol_submissions / local_claims / raw_txs：论坛归属以
// 记录内 protectedClaimIds 的 `:forum` 后缀为准（与旧文件版同一标记），
// 命中的 submission、其 local_claims、责任输入与无其他引用的原文一并硬删。

import type { PluginDatabaseConnection } from "@keymaster/contracts";
import { createP2pkhDatabaseRepository } from "./storage/p2pkhDatabaseRepository.js";
import type { P2pkhProtocolSubmission } from "./p2pkhContracts.js";

export interface RetiredForumPurgeResult {
  /** 数据库版无 funding 文件表（资金账本归 MSFile 库），恒为空。 */
  deletedFundingFiles: string[];
  /** 被删除的 protocol_submissions 行 id（旧字段名沿用以兼容调用方）。 */
  deletedProtocolFiles: string[];
  deletedSubmissionIds: string[];
  deletedClaimIds: string[];
  keptProtocolFiles: number;
  /** 成功时恒为空；无法确定关联的损坏行会在删除前抛错。 */
  unreadableProtocolFiles: string[];
}

function isForumSubmission(row: P2pkhProtocolSubmission): boolean {
  return (Array.isArray(row.protectedClaimIds) && row.protectedClaimIds.some((id) => typeof id === "string" && id.endsWith(":forum")))
    || (Array.isArray(row.localInputClaimIds) && row.localInputClaimIds.some((id) => typeof id === "string" && id.endsWith(":forum")));
}

function assertValidSubmission(row: P2pkhProtocolSubmission): void {
  const valid = row && typeof row.id === "string" && row.id.length > 0
    && typeof row.canonicalTxid === "string" && /^[a-fA-F0-9]{64}$/u.test(row.canonicalTxid)
    && Array.isArray(row.inputs)
    && row.inputs.every((input) => input && typeof input.txid === "string" && /^[a-fA-F0-9]{64}$/u.test(input.txid)
      && Number.isSafeInteger(input.vout) && input.vout >= 0)
    && Array.isArray(row.protectedClaimIds) && row.protectedClaimIds.every((id) => typeof id === "string")
    && Array.isArray(row.localInputClaimIds) && row.localInputClaimIds.every((id) => typeof id === "string");
  if (!valid) {
    throw new Error(`Forum retirement cannot determine complete association: ${String((row as { id?: unknown } | undefined)?.id ?? "unknown")}`);
  }
}

export async function purgeRetiredForumProtocolData(
  connection: PluginDatabaseConnection,
): Promise<RetiredForumPurgeResult> {
  const repository = createP2pkhDatabaseRepository(connection);
  // 先完整收集再删除：任一行损坏即抛错，论坛行与非论坛行都不被部分删除。
  const submissions = await repository.listProtocolSubmissions();
  for (const row of submissions) assertValidSubmission(row);
  const forumIds = submissions.filter(isForumSubmission).map((row) => row.id);
  const purged = await repository.purgeProtocolSubmissions(forumIds);
  return {
    deletedFundingFiles: [],
    deletedProtocolFiles: [...forumIds],
    deletedSubmissionIds: [...forumIds],
    deletedClaimIds: purged.deletedClaimIds,
    keptProtocolFiles: purged.kept,
    unreadableProtocolFiles: [],
  };
}
