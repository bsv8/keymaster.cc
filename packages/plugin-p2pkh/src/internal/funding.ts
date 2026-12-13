import type { BitfsFunding } from "../public/funding.js";
import type { createWorkerTransferRuntime } from "../workerTransferRuntime.js";

export function createBitfsFunding(transfer: ReturnType<typeof createWorkerTransferRuntime>, assertActive: () => void): BitfsFunding {
  async function protocol(owner?: { ownerPublicKeyHex: string; network: string }, operation = "funding") {
    assertActive();
    const service = await transfer.ensureProtocol();
    assertActive();
    if (owner && (service.identity.publicKeyHex.toLowerCase() !== owner.ownerPublicKeyHex.toLowerCase()
      || service.identity.bsvNetwork !== owner.network)) throw new Error(`BitFS ${operation} ownership changed`);
    return service;
  }
  return {
    async presign(input) {
      return (await protocol()).spend.presign({ ...input, deferDispatch: true });
    },
    async releasePrepared(preview) {
      await (await protocol()).spend.releasePrepared!(preview);
    },
    async releasePreparedSubmission(input) {
      const service = await protocol(input, "submission");
      await service.spend.releasePreparedSubmission!({ txid: input.txid, submissionId: input.submissionId });
    },
    async planFunding(input) {
      const service = await protocol(input);
      const { ownerPublicKeyHex: _owner, network: _network, ...plan } = input;
      return service.planFunding(plan);
    },
    async releaseFundingPlan(input) {
      const service = await protocol(input, "funding cancellation");
      return service.releaseFundingPlan({ allocationId: input.allocationId, submissionId: input.submissionId });
    },
    submitWalletExact(input) { assertActive(); return transfer.submitWalletExact(input); },
    observeBusinessReceipt(input) { assertActive(); return transfer.observeBusinessReceipt(input); },
  };
}
