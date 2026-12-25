import type { createSignedPaymentOutbox } from "./signedPaymentOutbox.js";
import { buildMapPublicationScript, buildMapTemplate, mapPublicationDigest, MAP_SIGNATURE_PLACEHOLDER, parseMapPublicationScript, verifyMapPublication, type MapTemplateTx } from "@keymaster/contracts/signing";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
// Ordinary transfers own their original plan; the manager owns input allocation.
// Internal DTOs are trusted. Manager owns spendability; single-use previews,
// original exact, cancellation and broadcast responsibility belong to this caller.
import type { P2pkhConnectCompletion, CentralBroadcastService, CoordinatorP2pkhBroadcastResult, CoordinatorValueResult, P2pkhBroadcastSubmission, VaultService, LogContext } from "@keymaster/contracts";
import type { MessageBus } from "webloom-framework";
import type { P2pkhLocalTransaction, P2pkhTransferInput, P2pkhTransferPreview, P2pkhTransferResult, ReadyKeyIdentity } from "./p2pkhContracts.js";
import { assetIdToNetwork, makeResourceId } from "./p2pkhContracts.js";
import { buildUnsigned, estimateFeeSats, estimateSignedSize } from "keymaster-utxo-manager";
import { buildPaymentTemplate } from "./p2pkhPaymentTemplate.js";
import type { P2pkhStateRepositoryHandle } from "./storage/p2pkhStateRepository.js";
import { calcTxidFromRawTxHex, rawTxHexByteLength, signP2pkhTx } from "./p2pkhSigner.js";
import { p2pkhAddressToScriptHex } from "./p2pkhTransactionParser.js";
import type { P2pkhUtxoManager } from "./p2pkhUtxoManager.js";
import { unsignedFromExact, type P2pkhSubmissionRuntime } from "./p2pkhSubmissionRuntime.js";

export interface P2pkhTransferServiceDeps {
  vault: Pick<VaultService, "status" | "createActiveKeyCrypto">;
  messageBus: MessageBus;
  getStore: (publicKeyHex: string) => Promise<P2pkhStateRepositoryHandle>;
  centralBroadcastService?: CentralBroadcastService;
  broadcastWithCoordinator?: (input: { ownerPublicKeyHex: string; network: "main" | "test"; submissionId: string; submission?: P2pkhBroadcastSubmission }) => Promise<CoordinatorValueResult<unknown>>;
  utxoManager?: P2pkhUtxoManager;
  signedPaymentOutbox: ReturnType<typeof createSignedPaymentOutbox>;
  submissions?: P2pkhSubmissionRuntime;
  /** These host accessors reject revoked/unready wallet sessions. */
  getActiveKey: () => ReadyKeyIdentity;
  getKeyForOwner: (ownerPublicKeyHex: string) => Promise<ReadyKeyIdentity>;
}
export interface P2pkhTransferService {
  prepare(input: P2pkhTransferInput, context?: { retry?: boolean; signal?: AbortSignal; diagnostic?: LogContext }): Promise<P2pkhTransferPreview>;
  cancel(previewId: string): Promise<boolean>;
  retryPayment(ownerPublicKeyHex: string, network: "main" | "test", paymentId: string): Promise<P2pkhTransferResult | undefined>;
  submit(preview: P2pkhTransferPreview, options?: { signal?: AbortSignal; completion?: P2pkhConnectCompletion }): Promise<P2pkhTransferResult>;
  /** Submit the Worker's remembered allocation; never rebuild from caller metadata. */
  submitPrepared(previewId: string, options?: { signal?: AbortSignal; completion?: P2pkhConnectCompletion }): Promise<P2pkhTransferResult>;
}
export function createP2pkhTransferService(deps: P2pkhTransferServiceDeps): P2pkhTransferService {
  type Entry = { preview: P2pkhTransferPreview; expires: number; timer?: ReturnType<typeof setTimeout>;
    cancelled?: boolean; releasing?: Promise<boolean> };
  const prepared = new Map<string, Entry>();
  function cancel(id: string): Promise<boolean> {
    const entry = prepared.get(id);
    // 已过期且释放完成的预览没有待处理占用。绝不据此释放其它分配。
    if (!entry) return Promise.resolve(true);
    if (entry.releasing) return entry.releasing;
    if (entry.timer) clearTimeout(entry.timer);
    entry.releasing = releaseReservation(entry).finally(() => { entry.releasing = undefined; });
    return entry.releasing;
  }
  async function releaseReservation(entry: Entry): Promise<boolean> {
    const preview = entry.preview;
    if (!preview.managerAllocationId || !deps.utxoManager || !deps.submissions) return false;
    const scope = {ownerPublicKeyHex: preview.ownerPublicKeyHex, network: preview.network};
    if (!entry.cancelled) {
      const plan = deps.submissions.preparedForAllocation({...scope, allocationId: preview.managerAllocationId});
      if (!deps.submissions.cancelUnsigned({...scope, submissionId: plan.submissionId})) return false;
      entry.cancelled = true;
    }
    await deps.utxoManager.release({...scope, allocationId: preview.managerAllocationId});
    prepared.delete(preview.previewId);
    return true;
  }
  function expire(id: string): void {
    void cancel(id).catch(error => console.warn("Transfer expiration cleanup failed", error));
  }
  function remember(preview: P2pkhTransferPreview): P2pkhTransferPreview {
    const now = Date.now();
    for (const [id, entry] of prepared) {
      if (entry.expires <= now && !entry.cancelled && !entry.releasing) expire(id);
    }
    if (prepared.size >= 32) throw new Error("Too many pending transfer previews");
    preview.expiresAt = now + 120000;
    const entry: Entry = { preview: structuredClone(preview), expires: now + 120000 };
    entry.timer = setTimeout(() => {
      if (prepared.get(preview.previewId) !== entry) return;
      expire(preview.previewId);
    }, 120000);
    (entry.timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
    prepared.set(preview.previewId, entry);
    return preview;
  }
  function recall(previewId: string, consume = false): P2pkhTransferPreview {
    const entry = prepared.get(previewId);
    if (!entry || entry.cancelled || entry.releasing || entry.expires <= Date.now()) {
      if (entry && !entry.cancelled && !entry.releasing) expire(previewId);
      throw new Error("Transfer preview expired or already submitted");
    }
    if (consume) { if (entry.timer) clearTimeout(entry.timer); prepared.delete(previewId); }
    return structuredClone(entry.preview);
  }
  return {
    cancel,
    async prepare(input, context) {
      const manager = deps.utxoManager;
      if (!manager || !deps.submissions) throw new Error("Transfer requires the allocation pool and transaction runtime");
      const network = assetIdToNetwork(input.assetId);
      const owner = await resolveOwnerKeyIdentity(deps, input.ownerPublicKeyHex);
      const stateRepository = await deps.getStore(owner.publicKeyHex);
      const activeCrypto = await deps.vault.createActiveKeyCrypto();
      const resource = await stateRepository.getResource(makeResourceId(network));
      if (!resource) throw new Error(`P2PKH resource not found for owner ${owner.publicKeyHex} (${network})`);
      const payment = input.payment;
      if (payment?.mapPublication) {
        if (payment.outputs.length !== 1 || payment.outputs[0]!.amount !== 0) throw new Error("MAP publication requires one zero-value output");
        const parsed = parseMapPublicationScript(hexToBytes(payment.outputs[0]!.script));
        if (!parsed || parsed.signatureHex !== MAP_SIGNATURE_PLACEHOLDER || parsed.authorPublicKeyHex.toLowerCase() !== payment.mapPublication.authorPublicKeyHex.toLowerCase()) throw new Error("MAP placeholder mismatch");
      }
      const sendAll = input.sendAll === true;
      if (payment && sendAll) throw new Error("Connect payment cannot use sendAll");
      if (payment && (!Array.isArray(payment.outputs) || payment.outputs.length === 0)) throw new Error("Connect payment outputs must be non-empty");
      if (payment && (input.recipientAddress !== undefined || input.amountSatoshis !== undefined)) throw new Error("Connect payment must only carry outputs");
      // 校验业务输出：金额非负安全整数，脚本偶数长度 hex（允许空脚本零长度）。
      const businessOutputs = payment ? payment.outputs.map((row, index) => {
        if (typeof row.amount !== "number" || !Number.isSafeInteger(row.amount) || row.amount < 0) throw new Error(`Connect payment outputs[${index}].amount must be a non-negative safe integer`);
        if (typeof row.script !== "string" || row.script.length % 2 !== 0 || (row.script.length > 0 && !/^[0-9a-fA-F]+$/u.test(row.script))) throw new Error(`Connect payment outputs[${index}].script must be even-length hex`);
        return { scriptHex: row.script.toLowerCase(), valueSats: String(row.amount) };
      }) : [];
      const { address: changeAddress } = await activeCrypto.deriveP2pkhAddress();
      if (!payment) {
        if (typeof input.recipientAddress !== "string" || !input.recipientAddress) throw new Error("recipientAddress is required");
        if (!sendAll) {
          if (typeof input.amountSatoshis !== "number" || !Number.isSafeInteger(input.amountSatoshis) || input.amountSatoshis <= 0) throw new Error("amountSatoshis must be a positive safe integer");
        }
      }
      const businessScriptHexes = payment ? businessOutputs.map(row => row.scriptHex) : [p2pkhAddressToScriptHex(input.recipientAddress!, network)];
      const businessTotalSats = payment ? businessOutputs.reduce((sum, row) => sum + BigInt(row.valueSats), 0n) : sendAll ? 0n : BigInt(input.amountSatoshis!);
      const outputScriptLengths = businessScriptHexes.map(hex => hex.length / 2);
      const submissionId = crypto.randomUUID();
      const diagnostic = context?.diagnostic;
      const requested = sendAll
        ? {kind: "all", allocation: await manager.requestAll({ownerPublicKeyHex: owner.publicKeyHex, resource, ...(diagnostic ? {diagnostic} : {})})} as const
        : {kind: "amount", allocation: await manager.request({ownerPublicKeyHex: owner.publicKeyHex, resource,
          amountSats: String(businessTotalSats), feeRateSatPerKb: String(input.feeRateSatoshisPerKb!),
          outputScriptLengths, ...(diagnostic ? {diagnostic} : {})})} as const;
      const funding = requested.allocation;
      // Every error after freezing, including fee calculation and construction,
      // must release this request's ID while the transaction is still unsigned.
      try {
        const selected = funding.selectedInputs.map(row => row.utxo);
        const feeRate = BigInt(input.feeRateSatoshisPerKb!);
        const feeSats = requested.kind === "all"
          ? estimateFeeSats(feeRate, estimateSignedSize(selected.length, outputScriptLengths))
          : BigInt(requested.allocation.feeSats);
        const businessSats = requested.kind === "all" ? BigInt(funding.totalInSats) - feeSats : businessTotalSats;
        if (requested.kind === "all" && businessSats <= 0n) throw new Error("Insufficient balance");
        // 余额必须覆盖业务总额 + 矿工费；manager 已按全部脚本实际长度计费。
        const totalNeeded = businessSats + feeSats;
        const totalIn = BigInt(funding.totalInSats);
        if (totalIn < totalNeeded) throw new Error("Insufficient balance");
        const changeSats = requested.kind === "all" ? 0n : BigInt(requested.allocation.changeSats);
        const changeScriptHex = changeSats > 0n ? p2pkhAddressToScriptHex(changeAddress, network) : null;
        const outputs = payment
          ? buildPaymentTemplate({ businessOutputs, changeAmountSats: String(changeSats), changeScriptHex })
          : buildPaymentTemplate({ businessOutputs: [{ scriptHex: businessScriptHexes[0]!, valueSats: String(businessSats) }], changeAmountSats: String(changeSats), changeScriptHex });
        const unsignedTxHex = buildUnsigned({inputs: selected.map(row => ({txid: row.txid, vout: row.vout})),
          outputs: outputs.map(row => ({scriptHex: row.scriptHex, value: row.valueSats}))});
        let mapDigestHex: string | undefined;
        if (payment?.mapPublication) {
          mapDigestHex = bytesToHex(mapPublicationDigest(buildMapTemplate(mapTemplateFromRaw(unsignedTxHex)), network));
        }
        const planDigestValue = payment?.mapPublication && mapDigestHex
          ? bytesToHex(sha256(new Uint8Array([...new TextEncoder().encode("keymaster.map-plan.v1"), network === "test" ? 1 : 0, ...hexToBytes(mapDigestHex)])))
          : JSON.stringify(outputs);
        const reservation = {...funding, businessSats: String(businessSats), feeSats: String(feeSats), changeSats: String(changeSats),
          unsignedTxHex, outputs, changeScriptHex, planDigest: planDigestValue};
        const business = Number(businessSats), fee = Number(feeSats), change = Number(changeSats);
        const businessTotal = payment ? businessOutputs.map(row => ({ value: Number(row.valueSats), scriptHex: row.scriptHex })) : [{ value: business, scriptHex: businessScriptHexes[0]! }];
        deps.submissions.prepare({ownerPublicKeyHex: owner.publicKeyHex, network, submissionId, allocationId: reservation.allocationId,
          paymentId: payment?.paymentId, ...(payment?.publisherPublicKeyHex ? { appPublicKeyHex: payment.publisherPublicKeyHex } : {}), mapPublication: payment?.mapPublication, unsignedTxHex, inputs: selected, outputs: businessTotal,
          feeSatoshis: fee, feeRateSatoshisPerKb: input.feeRateSatoshisPerKb!, changeSatoshis: change, ...(change > 0 ? {changeAddress} : {})});
        const allocation = { requestedSatoshis: business, feeReserveSatoshis: fee, selected, totalInputSatoshis: Number(reservation.totalInSats), changeSatoshis: change };
        const paymentPreview = payment ? {
          paymentId: payment.paymentId, clientRequestId: payment.clientRequestId, planDigest: reservation.planDigest!,
          ...(mapDigestHex ? { mapDigest: mapDigestHex } : {}), ...(payment.mapPublication ? { mapPublication: payment.mapPublication } : {}),
          appId: payment.appId, appName: payment.appName,
          origin: payment.origin, publisherPublicKeyHex: payment.publisherPublicKeyHex,
          businessTotalSats: String(businessTotalSats),
          changeAmountSats: reservation.changeSats,
          feeSats: reservation.feeSats, changeScriptHex: reservation.changeScriptHex, outputs: reservation.outputs,
        } satisfies import("@keymaster/contracts").P2pkhConnectPaymentPreview : undefined;
        return remember({
          ...(input.paymentContext ? { paymentContext: { ...input.paymentContext } } : {}),
          assetId: input.assetId, network, ownerPublicKeyHex: owner.publicKeyHex,
          recipientAddress: payment ? "" : input.recipientAddress!,
          ...(paymentPreview ? { payment: paymentPreview } : {}), amountSatoshis: business, feeRateSatoshisPerKb: input.feeRateSatoshisPerKb!,
          allocation, changeAddress,
          outputs: payment ? reservation.outputs.map(row => ({ scriptHex: row.scriptHex, value: Number(row.valueSats), role: row.role,
            ...(row.role === "change" ? { address: changeAddress } : {}),
          })) : [{ address: input.recipientAddress!, value: business }, ...(change > 0 ? [{ address: changeAddress, value: change }] : [])],
          estimatedFeeSatoshis: fee, serializedSizeBytes: rawTxHexByteLength(reservation.unsignedTxHex) + selected.length * 108,
          txid: "", rawTxHex: reservation.unsignedTxHex, managerAllocationId: reservation.allocationId, previewId: crypto.randomUUID(), sendAll,
        });
      } catch (error) {
        const scope = {ownerPublicKeyHex: owner.publicKeyHex, network, submissionId};
        if (deps.submissions.find(scope)) deps.submissions.cancelUnsigned(scope);
        await manager.release({...scope, allocationId: funding.allocationId});
        throw error;
      }
    },
    async retryPayment(ownerPublicKeyHex, network, paymentId) {
      const scope = { ownerPublicKeyHex, network, paymentId };
      const outbox = await deps.signedPaymentOutbox.get(scope);
      if (!outbox || outbox.status !== "unknown" || !deps.submissions) return undefined;
      let retained = deps.submissions.byPaymentId(scope);
      if (!retained) {
        deps.submissions.restoreSignedPayment(outbox);
        retained = deps.submissions.byPaymentId(scope);
      }
      if (!retained?.rawTxHex || !retained.txid || !retained.plan.allocationId ||
          (retained.state !== "unknown" && retained.state !== "signed") || !deps.centralBroadcastService) return undefined;
      await resolveOwnerKeyIdentity(deps, ownerPublicKeyHex);
      const { rawTxHex, txid, plan } = retained;
      const result = await deps.centralBroadcastService.submitOnce({
        ...scope, resourceId: makeResourceId(network), submissionId: plan.submissionId,
        managerAllocationId: plan.allocationId, rawTxHex, txid,
      });
      if (result.status === "local-confirmed" || result.status === "already-known") {
        await deps.signedPaymentOutbox.resolve(paymentId, result.status === "already-known" ? "already_known" : "accepted")
          .catch(error => console.warn("Staged payment outcome write failed", error));
      }
      return mapTransferResult(result, { rawTxHex, txid }, plan.submissionId);
    },
    async submitPrepared(previewId, options) { return this.submit(recall(previewId), options); },
    async submit(preview, options) {
      // Recall before any async work. Caller display metadata is not a second
      // transaction source and never replaces the original business plan.
      const remembered = recall(preview.previewId);
      const manager = deps.utxoManager;
      if (!manager || !remembered.managerAllocationId) throw new Error("Transfer submission requires a manager allocation");
      const transactions = deps.submissions;
      if (!transactions) throw new Error("Transaction runtime unavailable");
      const scope = {ownerPublicKeyHex: remembered.ownerPublicKeyHex, network: remembered.network};
      const plan = transactions.preparedForAllocation({...scope, allocationId: remembered.managerAllocationId});
      let dispatchAttempted = false;
      let signingStarted = false;
      let exactRetained = false;
      try {
        if (options?.signal?.aborted) {
          recall(remembered.previewId, true);
          transactions.cancelUndispatched({...scope, submissionId: plan.submissionId});
          await manager.release({...scope, allocationId: remembered.managerAllocationId});
          return { status: "not-dispatched", txid: remembered.txid, rawTxHex: remembered.rawTxHex, error: "broadcast retry cancelled", submissionId: "", localInputClaimIds: [], attempts: 0, reason: "cancelled" };
        }
        const owner = await resolveOwnerKeyIdentity(deps, remembered.ownerPublicKeyHex);
        const stateRepository = await deps.getStore(owner.publicKeyHex);
        const network = remembered.network;
        const resource = await stateRepository.getResource(makeResourceId(network));
        if (!resource) throw new Error(`P2PKH resource not found for owner ${owner.publicKeyHex} (${network})`);
        if (!deps.centralBroadcastService && !deps.broadcastWithCoordinator) throw new Error("Coordinator broadcast is required for ordinary P2PKH transfers");
        const activeCrypto = await deps.vault.createActiveKeyCrypto();
        const { address: currentChangeAddress } = await activeCrypto.deriveP2pkhAddress();
        // This checks a real asynchronous wallet replacement, not an internal
        // DTO's shape. A late task must not sign with a newly active wallet.
        if (currentChangeAddress !== remembered.changeAddress) throw new Error("Transfer owner session changed");
        const selected = plan.inputs;
        if (options?.signal?.aborted) throw new Error("Transfer signing cancelled");
        const frozen = recall(remembered.previewId, true);
        const unsigned = unsignedFromExact(plan.unsignedTxHex);
        transactions.beginSigning({...scope, submissionId: plan.submissionId});
        signingStarted = true;
        let expectedMapTemplate: Uint8Array | undefined;
        if (plan.mapPublication) {
          if (!options?.completion?.signMapPublication) throw new Error("MAP publication signer unavailable");
          const templateTx = mapTemplateFromRaw(plan.unsignedTxHex);
          const digestHex = bytesToHex(mapPublicationDigest(buildMapTemplate(templateTx), network));
          const signatureHex = await options.completion.signMapPublication(digestHex);
          if (!/^[0-9a-f]{128}$/.test(signatureHex)) throw new Error("Invalid MAP signature");
          const parsed = parseMapPublicationScript(templateTx.outputs[0]!.script);
          if (!parsed || parsed.authorPublicKeyHex.toLowerCase() !== plan.mapPublication.authorPublicKeyHex.toLowerCase()) throw new Error("MAP author mismatch");
          const signedMapScript = buildMapPublicationScript(parsed.data, parsed.authorPublicKeyHex, signatureHex);
          const signedTemplateTx: MapTemplateTx = { ...templateTx, outputs: templateTx.outputs.map((row, index) => index === 0 ? { ...row, script: signedMapScript } : row) };
          if (!verifyMapPublication(signedTemplateTx, network)) throw new Error("MAP signature verification failed");
          expectedMapTemplate = buildMapTemplate(signedTemplateTx);
          unsigned.outputs[0]!.script = signedMapScript;
          frozen.outputs[0]!.scriptHex = bytesToHex(signedMapScript);
        }
        const rawTxHex = await signP2pkhTx(unsigned, selected, async digest => {
          const result = await activeCrypto.signDigest({ digest: new Uint8Array(digest).buffer as ArrayBuffer, format: "der" });
          return new Uint8Array(result.signature);
        }, owner.publicKeyHex);
        if (expectedMapTemplate) {
          // 以实际签完输入的原文重建模板，唯一允许的变化是输入解锁脚本。
          const finalTx = mapTemplateFromRaw(rawTxHex);
          const actual = buildMapTemplate(finalTx);
          const fee = BigInt(frozen.allocation.totalInputSatoshis) - finalTx.outputs.reduce((sum, output) => sum + output.amountSats, 0n);
          if (!verifyMapPublication(finalTx, network) || bytesToHex(actual) !== bytesToHex(expectedMapTemplate) ||
              fee !== BigInt(frozen.estimatedFeeSatoshis)) throw new Error("Final MAP payment differs from approved plan");
        }
        // 全部协议最终交易一致性：实际输出数量、金额与脚本必须与批准计划逐项一致，实际费用
        // 必须等于批准费用；不一致直接停止，不广播。MAP 模板强校验保留在上方分支。
        {
          const finalOutputs = mapTemplateFromRaw(rawTxHex).outputs;
          const actualFee = BigInt(frozen.allocation.totalInputSatoshis) -
            finalOutputs.reduce((sum, output) => sum + output.amountSats, 0n);
          let consistent = finalOutputs.length === frozen.outputs.length && actualFee === BigInt(frozen.estimatedFeeSatoshis);
          if (consistent) {
            for (let index = 0; index < finalOutputs.length; index++) {
              const expected = frozen.outputs[index]!;
              const expectedScript = expected.scriptHex ?? (expected.address ? p2pkhAddressToScriptHex(expected.address, network) : undefined);
              if (!expectedScript || finalOutputs[index]!.amountSats !== BigInt(expected.value) ||
                  bytesToHex(finalOutputs[index]!.script) !== expectedScript.toLowerCase()) {
                consistent = false;
                break;
              }
            }
          }
          if (!consistent) throw new Error("Final payment differs from approved plan");
        }
        transactions.signed({...scope, submissionId: plan.submissionId, rawTxHex});
        const signedSize = rawTxHexByteLength(rawTxHex);
        if (signedSize > frozen.serializedSizeBytes) throw new Error("P2PKH signature exceeded fee size bound");
        const signed = { ...frozen, rawTxHex, txid: calcTxidFromRawTxHex(rawTxHex), serializedSizeBytes: signedSize };
        if (plan.mapPublication) {
          await deps.signedPaymentOutbox.putSigned(plan, rawTxHex, signed.txid);
          exactRetained = true;
          await options!.completion!.persistSigned(signed.txid);
        }
        const submissionId = plan.submissionId, now = new Date().toISOString();
        const localSubmission: P2pkhLocalTransaction = {
          id: submissionId, resourceId: resource.resourceId, publicKeyHex: owner.publicKeyHex, network, txid: signed.txid,
          ...(plan.appPublicKeyHex ? { appPublicKeyHex: plan.appPublicKeyHex } : {}),
          rawTxHex, localState: "submitting", chainResolution: "unresolved", inputOutpointKeys: selected.map(row => `${row.txid}:${row.vout}`),
          ownOutputs: signed.outputs.flatMap((output, vout) => {
            const scriptHex = output.role === "change" ? output.scriptHex : output.address === signed.changeAddress ? p2pkhAddressToScriptHex(output.address, network) : undefined;
            return scriptHex ? [{ vout, value: output.value, scriptHex }] : [];
          }), createdAt: now, updatedAt: now, attempts: [],
        };
        // 资金责任先落盘再广播（用户确认）：普通转账以 submissionId 为责任键，
        // Connect 付款以 paymentId 为责任键（已在上方 putSigned 同事务写入）；
        // 本地行、原文与责任输入在 prepareLocalSubmission 的同一事务提交。
        await stateRepository.prepareLocalSubmission({
          submission: localSubmission,
          responsibilityKey: plan.mapPublication && plan.paymentId ? plan.paymentId : submissionId,
        });
        let result: CoordinatorP2pkhBroadcastResult;
        try {
          const submission = { resourceId: resource.resourceId, txid: signed.txid, rawTxHex, managerAllocationId: frozen.managerAllocationId,
            ...(frozen.utxoBinding === undefined ? {} : { utxoBinding: frozen.utxoBinding }),
          };
          dispatchAttempted = true;
          if (deps.centralBroadcastService) {
            result = await deps.centralBroadcastService.submitOnce({ ownerPublicKeyHex: owner.publicKeyHex, network, submissionId, ...submission });
          } else {
            const response = await deps.broadcastWithCoordinator!({ ownerPublicKeyHex: owner.publicKeyHex, network, submissionId, submission });
            if (response.status === "ok") result = response.value as CoordinatorP2pkhBroadcastResult;
            else if (response.status === "transport-error" && response.dispatchStatus !== "not-dispatched") result = { status: "isolated", txid: signed.txid, reason: response.message };
            else result = { status: "not-dispatched", reason: "coordinator-not-dispatched" };
          }
          if (result.status === "not-dispatched") {
            try {await stateRepository.abortUnattemptedLocalSubmission?.({ submissionId, reason: result.reason });}
            catch (error) {console.warn("Undispatched transfer audit failed", error);}
          }
        } catch (error) {
          result = { status: "isolated", txid: signed.txid, reason: error instanceof Error ? error.message : String(error) };
        }
        const state = transactions.read({...scope, submissionId}).state;
        if (state !== "accepted" && state !== "already-known" && state !== "rejected") {
          const rejected = result.status === "not-dispatched" || (result.status === "isolated" && result.providerCode === "woc-tx-rejected");
          transactions.outcome({...scope, submissionId, state: rejected ? "rejected" : result.status === "isolated" ? "unknown" : result.status === "already-known" ? "already-known" : "accepted"});
        }
        // The central path may already have recorded rejection. Release is
        // idempotent; do not skip cleanup merely because the outcome is recorded.
        const settled = transactions.read({...scope, submissionId}).state;
        if (plan.mapPublication && plan.paymentId && (settled === "accepted" || settled === "already-known" || settled === "rejected")) {
          await deps.signedPaymentOutbox.resolve(plan.paymentId, settled === "rejected" ? "failed" : settled === "already-known" ? "already_known" : "accepted")
            .catch(error => console.warn("Staged payment outcome write failed", error));
        }
        if (settled === "rejected") await manager.release({...scope, allocationId: frozen.managerAllocationId!});
        return mapTransferResult(result, signed, submissionId);
      } catch (error) {
        try {
          const state = transactions.read({...scope, submissionId: plan.submissionId}).state;
          if (state === "prepared" || (signingStarted && !exactRetained && !dispatchAttempted && (state === "signing" || state === "signed"))) {
            // Seal first so late signer results cannot be dispatched. Only an
            // uncertain broadcast keeps its allocation frozen.
            transactions.cancelUndispatched({...scope, submissionId: plan.submissionId});
            const entry = prepared.get(remembered.previewId);
            if (entry?.timer) clearTimeout(entry.timer);
            prepared.delete(remembered.previewId);
            await manager.release({...scope, allocationId: remembered.managerAllocationId});
          }
        } catch (cleanupError) { console.warn("Transfer cancellation cleanup failed", cleanupError); }
        throw error;
      }
    },
  };
}
function mapTemplateFromRaw(unsignedTxHex: string): MapTemplateTx {
  const unsigned = unsignedFromExact(unsignedTxHex);
  return {
    version: unsigned.version,
    inputs: unsigned.inputs.map(row => ({ txid: row.prevTxid, vout: row.prevVout, sequence: row.sequence })),
    outputs: unsigned.outputs.map(row => ({ amountSats: BigInt(row.value), script: row.script })),
    lockTime: unsigned.lockTime,
  };
}
function mapTransferResult(result: CoordinatorP2pkhBroadcastResult, preview: Pick<P2pkhTransferPreview, "rawTxHex" | "txid">, submissionId: string): P2pkhTransferResult {
  const common = { rawTxHex: preview.rawTxHex, submissionId, localInputClaimIds: [], attempts: 1 };
  if (result.status === "isolated") return { ...common, status: "isolated", txid: result.txid, error: result.reason, reason: result.providerCode === "woc-tx-rejected" ? "transaction-rejected" : "isolated" };
  if (result.status === "not-dispatched") return { ...common, status: "not-dispatched", txid: preview.txid, error: result.reason,
    reason: result.reason === "cancelled" ? "cancelled" : result.reason === "snapshot-binding-required" || result.reason === "snapshot-input-invalid" ? "snapshot-binding" : undefined };
  return { ...common, status: "local-confirmed", delivery: result.status === "already-known" ? "already-known" : "accepted", txid: preview.txid };
}
/** Preserve the original task's wallet ownership, never switch an old task to a new key. */
async function resolveOwnerKeyIdentity(deps: P2pkhTransferServiceDeps, ownerPublicKeyHex: string): Promise<ReadyKeyIdentity> {
  const active = deps.getActiveKey();
  if (active.publicKeyHex === ownerPublicKeyHex) return active;
  const key = await deps.getKeyForOwner(ownerPublicKeyHex);
  if (!key || !key.publicKeyHex) throw new Error(`P2PKH transfer: owner ${ownerPublicKeyHex} is not ready (no publicKeyHex)`);
  if (key.publicKeyHex !== ownerPublicKeyHex) throw new Error(`P2PKH transfer: resolved key publicKeyHex ${key.publicKeyHex} != requested owner ${ownerPublicKeyHex}`);
  return key;
}
