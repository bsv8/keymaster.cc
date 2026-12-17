import type { MsFileBitfsFundingPoolSnapshot } from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import type { BitfsFundingLedger } from "./funding.js";
import { createBitfsSessionJournal } from "./sessionJournal.js";
import { BITFS_FUNDING_ACCOUNTS_STORE } from "./database.js";
import { resolveConnection, type ConnectionProvider } from "../storage/rowStore.js";
import { bitfsSessionNeedsFundingRecovery, readBitfsHiddenHistory } from "./purchaseRetention.js";

/** 独立费用池读模型：枚举资金账户元数据行，不依赖购买历史是否存在。 */
export async function listBitfsFundingPools(input: { database: ConnectionProvider; ledger: BitfsFundingLedger; owner: string; network: "main" | "test" }): Promise<MsFileBitfsFundingPoolSnapshot[]> {
  const { database, ledger, owner } = input;
  const result: MsFileBitfsFundingPoolSnapshot[] = [];
  const sessions = createBitfsSessionJournal(database);
  const connection = await resolveConnection(database);
  const accountRows = await connection.run([BITFS_FUNDING_ACCOUNTS_STORE], "readonly", (tx) =>
    idbRequest(tx.objectStore(BITFS_FUNDING_ACCOUNTS_STORE).getAll() as IDBRequest<Array<{ network: "main" | "test"; seedHashHex: string }>>));
  for (const row of accountRows) {
    const network = row.network, seed = row.seedHashHex;
    const account = await ledger.getAccount({ ownerPublicKeyHex: owner, seedHashHex: seed, network, nowMs: Date.now() });
    const deleted = await readBitfsHiddenHistory(database, seed);
    for (const pool of account.pools) {
      const session = await sessions.get(pool.poolId);
      const opening = account.utxos.find(u => `${u.txid}:${u.vout}` === pool.openingOutpoint);
      const transactions = account.transactions.filter(t => t.poolId === pool.poolId);
      const unsettled = transactions.some(t => t.state !== "failed" && t.state !== "observed");
      let filename: string | null = null;
      const quote = await sessions.getEvidence(pool.poolId, "quote-summary");
      if (quote) {
        const value = JSON.parse(new TextDecoder().decode(quote)) as { recommendedFilename?: unknown };
        if (typeof value.recommendedFilename === "string") filename = value.recommendedFilename.slice(0, 512);
      }
      result.push({ poolId: pool.poolId, seedHashHex: seed, network, state: pool.state,
        fundingTxid: pool.fundingTxid, openingOutpoint: pool.openingOutpoint, recoveryTxid: pool.recoveryTxid ?? null,
        sellerPublicKeyHex: session?.counterpartyPublicKeyHex ?? null, recommendedFilename: filename,
        poolAmountSatoshis: opening?.valueSatoshis ?? null,
        lockedSatoshis: pool.state === "closed" || pool.state === "funding-failed" ? "0" : opening?.valueSatoshis ?? null,
        pendingReturnSatoshis: pool.state === "recovery-pending" ? account.utxos.filter(u => u.poolId === pool.poolId && u.state === "recovery-pending" && `${u.txid}:${u.vout}` !== pool.openingOutpoint).reduce((sum, u) => sum + BigInt(u.valueSatoshis), 0n).toString() : "0",
        needsRecovery: pool.state !== "closed" || unsettled, historyDeleted: deleted.has(pool.poolId), canManage: Boolean(session),
      });
    }
  }
  // 开池预签早于 FundingTx 入账；原执行日志中的这类责任同样独立可见。
  let cursor: string | undefined;
  do {
    const page = await sessions.listPage({ role: "buyer", limit: 200, ...(cursor === undefined ? {} : { cursor }) });
    cursor = page.nextCursor;
    for (const session of page.sessions) {
      if (session.ownerPublicKeyHex !== owner || result.some(pool => pool.poolId === session.sessionId)
        || !bitfsSessionNeedsFundingRecovery(session, [])) continue;
      const config = await sessions.getEvidence(session.sessionId, "opening-configuration");
      const amount = config ? (JSON.parse(new TextDecoder().decode(config)) as { openingAmountSatoshis?: string }).openingAmountSatoshis ?? null : null;
      result.push({ poolId: session.sessionId, seedHashHex: session.seedHashHex, network: input.network, state: "opening-presign",
        fundingTxid: session.pendingTxid ?? null, openingOutpoint: null, recoveryTxid: null,
        sellerPublicKeyHex: session.counterpartyPublicKeyHex, recommendedFilename: null, poolAmountSatoshis: amount,
        lockedSatoshis: null, pendingReturnSatoshis: null, needsRecovery: true,
        historyDeleted: (await readBitfsHiddenHistory(database, session.seedHashHex)).has(session.sessionId), canManage: true });
    }
  } while (cursor !== undefined);
  return result;
}
