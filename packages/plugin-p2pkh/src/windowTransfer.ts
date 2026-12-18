import type { bindWalletIdentity, P2pkhCoordinatorControl, P2pkhWorkerTransferBinding } from "@keymaster/contracts";

/** Window 的私有装配适配：业务请求不传身份，RPC 证据由绑定自动补入。 */
export function createWindowTransferBinding(input: {
  wallet: ReturnType<typeof bindWalletIdentity>;
  coordinator: Pick<P2pkhCoordinatorControl, "p2pkhTransferExecute" | "p2pkhTransferPrepare" | "p2pkhTransferSubmit" | "p2pkhPaymentStatus">;
}): P2pkhWorkerTransferBinding {
  const { wallet, coordinator } = input;
  const service = Object.freeze({
    identity: wallet.identity,
    async getPaymentStatus(input: Pick<import("@keymaster/contracts").P2pkhPaymentLookupInput, "paymentId">) {
      wallet.assertActive();
      const result = await coordinator.p2pkhPaymentStatus({ paymentId: input.paymentId, ownerPublicKeyHex: wallet.identity.publicKeyHex, network: wallet.identity.bsvNetwork });
      wallet.assertActive();
      if (result.status !== "ok") throw new Error(`Payment status failed: ${result.status}`);
      return result.value;
    },
    async transfer(request: import("@keymaster/contracts").P2pkhTransferRequest) {
      wallet.assertActive();
      const result = await coordinator.p2pkhTransferExecute({...request, assetId: wallet.identity.bsvNetwork === "test" ? "bsvtest" : "bsv", network: wallet.identity.bsvNetwork, ownerPublicKeyHex: wallet.identity.publicKeyHex});
      wallet.assertActive();
      if (result.status !== "ok") throw new Error("message" in result ? result.message : `Transfer failed: ${result.status}`);
      return result.value;
    },
    async prepareTransfer(request: import("@keymaster/contracts").P2pkhTransferRequest) {
      wallet.assertActive();
      const result = await coordinator.p2pkhTransferPrepare({
        ...request,
        assetId: wallet.identity.bsvNetwork === "test" ? "bsvtest" : "bsv",
        network: wallet.identity.bsvNetwork,
        ownerPublicKeyHex: wallet.identity.publicKeyHex,
      });
      wallet.assertActive();
      if (result.status !== "ok") throw new Error(`P2PKH transfer prepare failed: ${result.status}`);
      return result.value;
    },
    async submitTransfer(preview: unknown, options?: { completion?: { signMapPublication?: unknown } }) {
      if (options?.completion?.signMapPublication) throw new Error("MAP publication signing is unavailable in the window transfer path");
      wallet.assertActive();
      const record = preview as { previewId: string };
      const result = await coordinator.p2pkhTransferSubmit({ previewId: record.previewId, ownerPublicKeyHex: wallet.identity.publicKeyHex });
      wallet.assertActive();
      if (result.status !== "ok") throw new Error(`P2PKH transfer submit failed: ${result.status}`);
      return { ...result.value, localInputClaimIds: [...result.value.localInputClaimIds] };
    },
  });
  return Object.freeze({ async getService() { wallet.assertActive(); return service; } });
}
