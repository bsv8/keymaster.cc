import type { BitfsFunding } from "@keymaster/plugin-p2pkh/public/funding";
import type { ProtocolSpendService, ProtocolSpendInput, WocService } from "@keymaster/contracts";
import { createBitfsFundingLedger, recoverBitfsFundingSplits, type BitfsFundingLedger, type BitfsFundingTransactionView } from "./funding.js";
import { createBitfsTransactionJournal, type BitfsTransactionJournal, type BitfsChainPort } from "./broadcast.js";
import { createBitfsWocChainPort } from "./wocChain.js";
import type { SqliteDomainClient } from "@keymaster/contracts";

type FundingResource = { resourceId: string; publicKeyHex: string; network: "main" | "test"; address: string; generation: number };
type FundingPlan = import("@keymaster/contracts").ProtocolFundingPlanRequest & { ownerPublicKeyHex: string; network: "main" | "test" };
export interface WorkerFundingDependencies {
  session(): { vaultStatus: string; activePublicKeyHex?: string; runGeneration: string };
  database: SqliteDomainClient;
  funding(): BitfsFunding;
  ensureResources(owner: string, bsvNetwork: "main" | "test"): Promise<FundingResource[]>;
  walletIdentity(): Readonly<import("@keymaster/contracts").NetworkIdentity>;
  effectiveFeeRate(): number;
  maxFeeSatoshis(): number;
  deriveAddress(owner: string, network: "main" | "test"): string;
  addressScript(address: string, network: "main" | "test"): string;
  parseTransaction(raw: string, txid?: string): { canonicalTxid: string; inputs: { outpointKey: string }[]; outputs: { vout: number; value: number; scriptHex: string }[] };
}

/** BitFS owns pool business evidence, never a parallel wallet allocator. */
export function createWorkerFundingRuntime(deps: WorkerFundingDependencies) {
  let ledger: BitfsFundingLedger | undefined;
  let ledgerOwner: string | undefined;
  let ledgerEpoch: string | undefined;
  function currentLedger(): BitfsFundingLedger {
    const session = deps.session(), owner = session.activePublicKeyHex?.toLowerCase();
    if (session.vaultStatus !== "unlocked" || !owner) throw new Error("Vault 已锁定，BitFS 资金视图不可用");
    if (!ledger || ledgerOwner !== owner || ledgerEpoch !== session.runGeneration) {
      ledger = createBitfsFundingLedger(deps.database); ledgerOwner = owner; ledgerEpoch = session.runGeneration;
    }
    return ledger;
  }
  function protocolSpend(): ProtocolSpendService {
    return {
      async prepare() { throw new Error("BitFS funding requires explicit presign"); },
      async presign(input) { return deps.funding().presign(input); },
      async submit() { throw new Error("BitFS funding dispatch requires verified Kind 3 and durable business evidence"); },
      async releasePrepared(preview) { await deps.funding().releasePrepared(preview); },
      async releasePreparedSubmission(input) {
        const owner = deps.walletIdentity();
        await releasePreparedSubmission({ ...input, ownerPublicKeyHex: owner.publicKeyHex, network: owner.bsvNetwork });
      },
    };
  }
  async function releasePreparedSubmission(input: { ownerPublicKeyHex: string; network: "main" | "test"; txid: string; submissionId: string }) {
    const currentSession = deps.session();
    if (currentSession.vaultStatus !== "unlocked" || currentSession.activePublicKeyHex?.toLowerCase() !== input.ownerPublicKeyHex.toLowerCase()) {
      throw new Error("BitFS submission ownership changed");
    }
    await deps.funding().releasePreparedSubmission(input);
  }
  async function planFunding(input: FundingPlan) {
    return deps.funding().planFunding(input);
  }

  async function releaseFundingPlan(input: { ownerPublicKeyHex: string; network: "main" | "test"; allocationId: string; submissionId: string }) {
    return deps.funding().releaseFundingPlan(input);
  }

  /** Wallet-input transactions dispatch only through the manager. Pool-only
   * transactions stay in BitFS and do not incur another wallet approval. */
  function chain(woc: WocService & import("@keymaster/contracts").WocWorkerBroadcastService, network: "main" | "test", transactions: BitfsTransactionJournal): BitfsChainPort {
    const session = deps.session(), owner = session.activePublicKeyHex;
    if (!owner || session.vaultStatus !== "unlocked") throw new Error("BitFS chain requires unlocked owner");
    const check = () => { const now = deps.session(); if (now.vaultStatus !== "unlocked" || now.activePublicKeyHex !== owner || now.runGeneration !== session.runGeneration) throw new Error("BitFS chain session revoked"); };
    const businessChain = createBitfsWocChainPort(woc, network);
    return {
      async broadcast(input) {
        check();
        deps.parseTransaction(input.rawTxHex, input.txid);
        // Trusted business context is retained by the outbox for retries/recovery.
        // Wallet dispatch still requires the current manager allocation.
        if (input.submissionPath === "wallet") return deps.funding().submitWalletExact({ ownerPublicKeyHex: owner, network, ...input });
        const result = await businessChain.broadcast(input);
        check();
        // Pool business is already authorized. Feed the verified receipt back
        // to manager so returned wallet outputs are usable without WoC polling.
        await deps.funding().observeBusinessReceipt({ ownerPublicKeyHex: owner, network, rawTxHex: input.rawTxHex });
        return result;
      },
      async lookupTransaction(txid) {
        check();
        const result = await businessChain.lookupTransaction(txid);
        check();
        if (result === "confirmed" || result === "mempool") {
          const raw = await transactions.getTransaction(txid);
          if (!raw) throw new Error("Observed BitFS transaction has no retained exact bytes");
          deps.parseTransaction(hex(raw), txid);
          await deps.funding().observeBusinessReceipt({ ownerPublicKeyHex: owner, network, rawTxHex: hex(raw) });
          check();
        }
        return result;
      },
    };
  }
  async function recoverSplit(input: { ownerPublicKeyHex: string; seedHashHex: string; network: "main" | "test" }) {
    const session = deps.session();
    if (session.vaultStatus !== "unlocked" || session.activePublicKeyHex?.toLowerCase() !== input.ownerPublicKeyHex.toLowerCase()) throw new Error("BitFS 专款恢复只允许当前已解锁 Key");
    await recoverBitfsFundingSplits(input, {
      ledger: currentLedger(), transactions: createBitfsTransactionJournal(deps.database, () => input.network), releasePreparedSubmission,
      parseTransaction(raw, txid): BitfsFundingTransactionView { const parsed = deps.parseTransaction(raw, txid); return { canonicalTxid: parsed.canonicalTxid, inputs: parsed.inputs.map(row => row.outpointKey), outputs: parsed.outputs.map(row => ({ vout: row.vout, valueSatoshis: row.value, scriptHex: row.scriptHex })) }; },
      nowMs: () => Date.now(),
    });
  }
  return { currentLedger, protocolSpend, planFunding, releaseFundingPlan, chain, releasePreparedSubmission, recoverSplit, clear() { ledger = undefined; ledgerOwner = undefined; ledgerEpoch = undefined; } };
}
function hex(bytes: Uint8Array) { return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join(""); }
