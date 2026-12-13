import { defineApi } from "webloom-framework";
import type {
  BsvNetwork, ProtocolFundingPlan, ProtocolFundingPlanRequest, ProtocolSpendPrepareInput, ProtocolSpendPreview,
} from "@keymaster/contracts";

type Owner = { ownerPublicKeyHex: string; network: BsvNetwork };

/** BitFS 仅能预签和按钱包已有记录操作，不取得协议服务或通用派发器。 */
export interface BitfsFunding {
  presign(input: ProtocolSpendPrepareInput): Promise<ProtocolSpendPreview>;
  releasePrepared(preview: ProtocolSpendPreview): Promise<void>;
  releasePreparedSubmission(input: Owner & { txid: string; submissionId: string }): Promise<void>;
  planFunding(input: Owner & ProtocolFundingPlanRequest): Promise<ProtocolFundingPlan>;
  releaseFundingPlan(input: Owner & { allocationId: string; submissionId: string }): Promise<boolean>;
  submitWalletExact(input: Owner & { txid: string; rawTxHex: string }): Promise<{ outcome: "accepted" | "already-known" }>;
  observeBusinessReceipt(input: Owner & { rawTxHex: string }): Promise<void>;
}

const bitfs = { allow: ["bitfs"] } as const;
export const BITFS_FUNDING = defineApi<BitfsFunding>({
  id: "p2pkh.bitfs-funding", version: "1",
  methods: {
    presign: bitfs, releasePrepared: bitfs, releasePreparedSubmission: bitfs,
    planFunding: bitfs, releaseFundingPlan: bitfs, submitWalletExact: bitfs, observeBusinessReceipt: bitfs,
  },
});
