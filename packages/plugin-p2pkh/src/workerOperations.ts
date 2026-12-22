import { createLogger, defineWorkerRequestRoute, traceDev, type LogContext } from "@keymaster/contracts";
import type { SqliteDomainClient, CoordinatorClientRequest, CoordinatorResponse, P2pkhProtocolCommandResult,
 P2pkhTransactionBroadcastProvider, VaultWalletState } from "@keymaster/contracts";
import type { createP2pkhWorkerRuntime } from "./worker.js";
import { executeWorkerP2pkhSnapshot, readWorkerP2pkhResource } from "./workerSnapshotExecutor.js";
import { executeWorkerP2pkhBroadcast } from "./workerBroadcastExecutor.js";
import { ensureWorkerP2pkhResources, refreshWorkerP2pkhResources } from "./p2pkhWorkerResources.js";
import { createP2pkhStateRepository, openP2pkhStateRepository } from "./storage/p2pkhStateRepository.js";
import { createP2pkhUtxoManager } from "./p2pkhUtxoManager.js";
import { readWorkerProtocolProtection } from "./workerProtocolRuntime.js";
import { p2pkhUtxosFromTransaction, createP2pkhSubmissionRuntime } from "./p2pkhSubmissionRuntime.js";
import { createWorkerProtocolEvidence } from "./workerProtocolEvidence.js";

type Input = {ownerPublicKeyHex: string; network: "main" | "test"};
type Request<K extends CoordinatorClientRequest["kind"]> = Extract<CoordinatorClientRequest, {kind: K}>;
export interface P2pkhWorkerOperationPorts {
 domain: ReturnType<typeof createP2pkhWorkerRuntime>; walletState: VaultWalletState; network(): "main" | "test";
 database(): SqliteDomainClient; available(): boolean; blocked(requestId: string): CoordinatorResponse;
 broadcastLease<T>(execute: () => Promise<T>): Promise<T>; provider(): P2pkhTransactionBroadcastProvider | undefined;
 changed(event: {type: "asset.data-changed"; providerId: string; publicKeyHex: string; kinds: string[]; utxoSeqs?: {main?: number; test?: number}}): void;
}
export function createP2pkhWorkerOperations(ports: P2pkhWorkerOperationPorts) {
 const epoch = () => ports.walletState.snapshot().runGeneration;
 function requestDiagnostic(request: unknown): LogContext | undefined {
  return (request as {diagnostic?: LogContext}).diagnostic;
 }
 function logRequest(request: unknown, event: string, details: () => unknown, level: "debug" | "info" | "error" = "debug"): void {
  const diagnostic = requestDiagnostic(request);
  if (!diagnostic) return;
  traceDev("keymaster.p2pkh.operation", event, details, { ...diagnostic, level });
 }
 function contractFor(request: unknown) {
  return createLogger("keymaster.p2pkh", requestDiagnostic(request) ?? {});
 }
 function transferRefs(result: {txid?: string; submissionId?: string}): Record<string, string> {
  return {...(result.txid ? {txid: result.txid} : {}), ...(result.submissionId ? {submissionId: result.submissionId} : {})};
 }
 function logTransferOutcome(request: unknown, result: {status: string; txid?: string; submissionId?: string; error?: string; reason?: string; amountSatoshis?: number; feeSatoshis?: number; changeSatoshis?: number}, network: "main" | "test") {
  const contract = contractFor(request);
  const details = {
    network,
    status: result.status,
    ...(result.txid ? {txid: result.txid} : {}),
    ...(result.submissionId ? {submissionId: result.submissionId} : {}),
    ...(result.amountSatoshis !== undefined ? {amount: result.amountSatoshis} : {}),
    ...(result.feeSatoshis !== undefined ? {fee: result.feeSatoshis} : {}),
    ...(result.changeSatoshis !== undefined ? {change: result.changeSatoshis} : {}),
    ...(result.error ? {error: result.error} : result.reason ? {error: result.reason} : {}),
  };
  if (result.status === "local-confirmed") {
    contract.contract("keymaster.p2pkh:transfer.completed", details, { refs: transferRefs(result) });
  } else {
    contract.contract("keymaster.p2pkh:transfer.failed", details, { level: "error", refs: transferRefs(result) });
  }
 }
 function capture(owner: string) {
  const session = ports.walletState.snapshot(), snapshots = ports.domain.snapshots();
  return {snapshots, assertFresh() {const now = ports.walletState.snapshot();
   if (now.status !== "unlocked" || now.runGeneration !== session.runGeneration || now.activePublicKeyHex?.toLowerCase() !== owner.toLowerCase()
    || ports.domain.snapshots() !== snapshots) throw new Error("P2PKH operation session revoked"); ports.domain.binding()?.assertActive();}};
 }
 const ensureResources = (owner: string, network: "main" | "test") => ensureWorkerP2pkhResources(ports.database(), owner, network);
 async function resource(owner: string, network: "main" | "test") {const captured = capture(owner); captured.assertFresh();
  const result = await readWorkerP2pkhResource(ports.database(), {ownerPublicKeyHex: owner, network}); captured.assertFresh(); return result;}
 async function refresh(signal?: AbortSignal, database = ports.database(), assertActive: () => void = () => undefined) {
  const owner = ports.walletState.snapshot().activePublicKeyHex; if (!owner || !ports.domain.snapshots()) return {};
  const captured = capture(owner); return refreshWorkerP2pkhResources({database, ownerPublicKeyHex: owner, bsvNetwork: ports.network(), snapshots: captured.snapshots!,
   assertFresh() {assertActive(); captured.assertFresh();}}, signal);
 }
 async function protocolProtection(input: Input) {return readWorkerProtocolProtection(ports.database(), input.ownerPublicKeyHex, input.network);}
 async function snapshot(requestId: string, input: Input, refreshing: boolean): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId); const captured = capture(input.ownerPublicKeyHex); captured.assertFresh();
  const database = ports.database(); if (refreshing) await ensureWorkerP2pkhResources(database, input.ownerPublicKeyHex, ports.network());
  return executeWorkerP2pkhSnapshot(requestId, input, refreshing, {database, snapshots: captured.snapshots, epoch, assertFresh: captured.assertFresh, publish: ports.changed});
 }
 async function abortNotDispatched(request: Request<"p2pkh.broadcast">, reason: string) {
  const repository = createP2pkhStateRepository(await openP2pkhStateRepository(ports.database()));
  await repository.abortUnattemptedLocalSubmission?.({submissionId: request.submissionId, reason});
 }
 // This caller owns submission outcomes. The allocation component never calls
 // a provider or asks for evidence: success injects change, explicit failure
 // releases, unknown leaves the allocation frozen.
 async function broadcast(requestId: string, request: Request<"p2pkh.broadcast">): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId);
  logRequest(request, "broadcast.started", () => ({ submissionId: request.submissionId, txid: request.submission?.txid }));
  return ports.broadcastLease(async () => {
   try {
    const captured = capture(request.ownerPublicKeyHex); captured.assertFresh();
    const submission = request.submission; if (!submission?.managerAllocationId) throw new Error("Wallet allocation required");
    const manager = createP2pkhUtxoManager({connection: ports.database()});
    const transactions = createP2pkhSubmissionRuntime(ports.database());
    const scope = {ownerPublicKeyHex: request.ownerPublicKeyHex, network: request.network, submissionId: request.submissionId};
    const exact = {...scope, allocationId: submission.managerAllocationId, rawTxHex: submission.rawTxHex};
    const retained = transactions.assertExact(exact);
    if (retained.state === "accepted" || retained.state === "already-known") {
     logRequest(request, "broadcast.completed", () => ({ submissionId: request.submissionId, txid: retained.txid, status: retained.state, reused: true }), "info");
     return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: {status: retained.state === "already-known" ? "already-known" : "local-confirmed", txid: retained.txid}};
    }
    captured.assertFresh();
    transactions.beginDispatch(exact);
    const response = await executeWorkerP2pkhBroadcast(requestId, {...request, submission: {...submission, managerAllocationId: submission.managerAllocationId}}, {
     assertFresh: captured.assertFresh, provider: ports.provider() ?? ports.domain.registry()?.getBroadcastProvider("woc", request.network),
     database: ports.database, runGeneration: epoch, abortNotDispatched, publishChanged: ports.changed,
    });
    captured.assertFresh();
    const outcome = response.operationResult as {status?: string; providerCode?: string} | undefined;
    if (outcome?.status === "local-confirmed" || outcome?.status === "already-known") {
     transactions.outcome({...scope, state: outcome.status === "already-known" ? "already-known" : "accepted"});
     const utxos = p2pkhUtxosFromTransaction(submission.rawTxHex, scope);
     if (utxos.length) await manager.injectP2pkhUtxos({...scope, utxos, diagnostic: requestDiagnostic(request)});
     try {
      const evidence = createWorkerProtocolEvidence(ports.database()), protocol = await evidence.getProtocolSubmission(scope.submissionId);
      if (protocol) await evidence.putProtocolSubmission({...protocol, status: "broadcast-pending-woc", updatedAt: new Date().toISOString()}, submission.rawTxHex);
     } catch (error) {console.warn("Successful protocol submission audit failed", error);}
    } else if (retained.state !== "unknown" && (outcome?.status === "not-dispatched" || outcome?.providerCode === "woc-tx-rejected")) {
     transactions.outcome({...scope, state: "rejected"});
     const evidence = createWorkerProtocolEvidence(ports.database()), protocol = await evidence.getProtocolSubmission(scope.submissionId);
     if (protocol) await evidence.putProtocolSubmission({...protocol, status: "rejected", droppedReason: outcome.providerCode === "woc-tx-rejected" ? "transaction-rejected" : "not-dispatched", updatedAt: new Date().toISOString()}, submission.rawTxHex);
     await manager.release({...request, allocationId: submission.managerAllocationId, diagnostic: requestDiagnostic(request)});
    } else {
     transactions.outcome({...scope, state: "unknown"});
     if (retained.state === "unknown") {
       return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: {status: "isolated", txid: retained.txid, reason: "prior-dispatch-unresolved"}};
     }
    }
    ports.changed({type: "asset.data-changed", providerId: "p2pkh", publicKeyHex: request.ownerPublicKeyHex, kinds: ["utxo", "balance", "submission"]});
    logRequest(request, "broadcast.completed", () => ({ submissionId: request.submissionId, outcome: outcome?.status, reused: false }), "info");
    return response;
   } catch (error) {
    try {
     const transactions = createP2pkhSubmissionRuntime(ports.database());
     const scope = {ownerPublicKeyHex: request.ownerPublicKeyHex, network: request.network, submissionId: request.submissionId};
     if (transactions.read(scope).state === "dispatching") transactions.outcome({...scope, state: "unknown"});
    } catch { /* Revoked runtime or failure before a dispatch attempt. */ }
    logRequest(request, "broadcast.failed", () => ({ submissionId: request.submissionId, error }), "error");
    return {requestId, runGeneration: epoch(), ack: {status: "error", message: `P2PKH broadcast failed: ${error instanceof Error ? error.message : String(error)}`}};
   }
  });
 }
 async function paymentStatus(requestId: string, request: Request<"p2pkh.payment.status">): Promise<CoordinatorResponse> {
  try {const captured = capture(request.input.ownerPublicKeyHex); captured.assertFresh();
   const result = createP2pkhSubmissionRuntime(ports.database()).paymentStatus(request.input); captured.assertFresh();
   return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: result};
  } catch (error) {return {requestId, runGeneration: epoch(), ack: {status: "error", message: String(error)}};}
 }
 async function protocolCommand(requestId: string, request: Request<"p2pkh.protocol.command">): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId);
  try {const command = request.input, input = command.input; if (request.expectedRunGeneration !== epoch() || input.network !== ports.network()) throw new Error("Protocol RPC scope changed");
   const captured = capture(input.ownerPublicKeyHex); captured.assertFresh(); const service = await ports.domain.transfer.ensureProtocol(); captured.assertFresh();
   let result: P2pkhProtocolCommandResult;
   switch (command.type) {
    case "prepare": case "presign": result = {type: command.type, value: await service.executor[command.type](command.input)}; break;
    case "submit": result = {type: "submit", value: await service.executor.submit(command.input)}; break;
    case "release": await service.executor.releasePrepared!(command.input); result = {type: "release", value: {released: true}}; break;
    case "release-submission": await service.executor.releasePreparedSubmission(command.input); result = {type: "release-submission", value: {released: true}}; break;
    case "funding-plan": result = {type: "funding-plan", value: await service.planFundingCommand(command.input)}; break;
   }
   captured.assertFresh(); return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: result};
  } catch (error) {return {requestId, runGeneration: epoch(), ack: {status: "error", message: String(error)}};}
 }
 async function transferPrepare(requestId: string, request: Request<"p2pkh.transfer.prepare">): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId);
  logRequest(request, "transfer.prepare.started", () => ({ network: request.input.network }));
  try {const captured = capture(request.input.ownerPublicKeyHex); captured.assertFresh(); const service = await ports.domain.transfer.ensure(); captured.assertFresh();
   if (request.input.network !== ports.network()) throw new Error("Transfer RPC network changed");
   const {ownerPublicKeyHex: _owner, network: _network, assetId: _asset, ...input} = request.input;
   if (_asset !== (ports.network() === "test" ? "bsvtest" : "bsv")) throw new Error("Transfer RPC identity mismatch");
   const result = await service.prepareTransfer(input, { diagnostic: requestDiagnostic(request) }); captured.assertFresh();
   logRequest(request, "transfer.prepare.completed", () => ({ previewId: result.previewId, allocationId: result.managerAllocationId }), "info");
   ports.changed({type: "asset.data-changed", providerId: "p2pkh", publicKeyHex: request.input.ownerPublicKeyHex, kinds: ["utxo", "balance"]});
   return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: result};
  } catch (error) {
   logRequest(request, "transfer.prepare.failed", () => ({ error }), "error");
   contractFor(request).contract("keymaster.p2pkh:transfer.failed", () => ({ network: request.input.network, error }), { level: "error" });
   return {requestId, runGeneration: epoch(), ack: {status: "error", message: String(error)}};
  }
 }
 async function transferSubmit(requestId: string, request: Request<"p2pkh.transfer.submit">): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId);
  logRequest(request, "transfer.submit.started", () => ({ previewId: request.input.previewId }));
  try {const captured = capture(request.input.ownerPublicKeyHex); captured.assertFresh(); const service = await ports.domain.transfer.ensure();
   const result = await service.submitPreparedTransfer!(request.input.previewId); captured.assertFresh();
   logRequest(request, "transfer.submit.completed", () => ({ submissionId: result.submissionId, txid: result.txid, status: result.status }), "info");
   logTransferOutcome(request, result, ports.network());
   return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: result};
  } catch (error) {
   logRequest(request, "transfer.submit.failed", () => ({ error }), "error");
   contractFor(request).contract("keymaster.p2pkh:transfer.failed", () => ({ network: ports.network(), error }), { level: "error" });
   return {requestId, runGeneration: epoch(), ack: {status: "error", message: String(error)}};
  }
 }
 async function transferExecute(requestId: string, request: Request<"p2pkh.transfer.execute">): Promise<CoordinatorResponse> {
  if (!ports.available()) return ports.blocked(requestId);
  logRequest(request, "transfer.execute.started", () => ({ network: request.input.network }));
  try {
   if (request.expectedRunGeneration !== epoch() || request.input.network !== ports.network()) throw new Error("Transfer RPC scope changed");
   const captured = capture(request.input.ownerPublicKeyHex); captured.assertFresh();
   const service = await ports.domain.transfer.ensure(); captured.assertFresh();
   const result = await service.transfer(request.input, { diagnostic: requestDiagnostic(request) }); captured.assertFresh();
   logRequest(request, "transfer.execute.completed", () => ({ submissionId: result.submissionId, txid: result.txid, status: result.status }), "info");
   logTransferOutcome(request, result, request.input.network);
   return {requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: result};
  } catch (error) {
   logRequest(request, "transfer.execute.failed", () => ({ error }), "error");
   contractFor(request).contract("keymaster.p2pkh:transfer.failed", () => ({ network: request.input.network, error }), { level: "error" });
   return {requestId, runGeneration: epoch(), ack: {status: "error", message: String(error)}};
  }
 }
 type Kinds = "p2pkh.transfer.execute" | "p2pkh.utxos.get" | "p2pkh.utxos.refresh" | "p2pkh.broadcast" | "p2pkh.transfer.prepare" | "p2pkh.transfer.submit" | "p2pkh.payment.status" | "p2pkh.protocol.command";
 const route = defineWorkerRequestRoute<Request<Kinds>>({kinds: ["p2pkh.transfer.execute", "p2pkh.utxos.get", "p2pkh.utxos.refresh", "p2pkh.broadcast", "p2pkh.transfer.prepare", "p2pkh.transfer.submit", "p2pkh.payment.status", "p2pkh.protocol.command"],
  policy: request => ({scheduling: request.kind === "p2pkh.utxos.refresh" ? "parallel" : "serial", validateEpoch: true}),
  execute(request, call) {
   if (request.kind === "p2pkh.broadcast") return broadcast(call.requestId, request);
   if (request.kind === "p2pkh.payment.status") return paymentStatus(call.requestId, request);
   if (request.kind === "p2pkh.protocol.command") return protocolCommand(call.requestId, request);
   if (request.kind === "p2pkh.transfer.execute") return transferExecute(call.requestId, request);
   if (request.kind === "p2pkh.transfer.prepare") return transferPrepare(call.requestId, request);
   if (request.kind === "p2pkh.transfer.submit") return transferSubmit(call.requestId, request);
   return snapshot(call.requestId, request, request.kind === "p2pkh.utxos.refresh");
  },
  async stale(request, call) {if (request.kind !== "p2pkh.broadcast") return undefined; await abortNotDispatched(request, "stale-session-epoch");
   return {requestId: call.requestId, runGeneration: epoch(), ack: {status: "ok"}, operationResult: {status: "not-dispatched", reason: "stale-session-epoch"}};},
 });
 return {route, ensureResources, resource, refresh, protocolProtection, snapshot, broadcast, abortNotDispatched, dispose() {}};
}
