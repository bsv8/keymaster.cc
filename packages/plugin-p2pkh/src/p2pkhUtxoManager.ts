import { createSignedPaymentOutbox } from "./signedPaymentOutbox.js";
import { createP2pkhDatabaseRepository } from "./storage/p2pkhDatabaseRepository.js";
// Host identity/type adapter only. No transaction plans, submission registry,
// payment conclusions or reconstruction of the kernel's occupancy invariants.
import { traceDev, createLogger, deriveP2pkhAddress, type PluginDatabaseConnection, type LogContext } from "@keymaster/contracts";
import { FundingKernel, type P2pkhUtxo as InjectableP2pkhUtxo, type AllocationMaterial, type Funds, type SnapshotUtxo } from "keymaster-utxo-manager";
import { p2pkhAddressToScriptHex } from "./p2pkhTransactionParser.js";
import type { P2pkhKeyResource, P2pkhUtxo } from "./p2pkhContracts.js";

type Resource = Pick<P2pkhKeyResource, "resourceId" | "network" | "address">;
export type FundingIdentity = {ownerPublicKeyHex: string; network: "main" | "test"};
type ScopedResource = {ownerPublicKeyHex: string; resource: Resource};
export interface P2pkhManagerInputEvidence { utxo: P2pkhUtxo }
export interface P2pkhFundingAllocation {
  allocationId: string; businessSats: string; feeSats: string; changeSats: string;
  totalInSats: string; selectedInputs: P2pkhManagerInputEvidence[];
}
export interface P2pkhAllFundingAllocation {
  allocationId: string; totalInSats: string; selectedInputs: P2pkhManagerInputEvidence[];
}
interface State { pool: FundingKernel; revision: number; resource: Resource; owner: string; restored: Promise<Set<string>> }
const instances = new WeakMap<object, P2pkhUtxoManager>();
function walletScriptFor(resource: Resource): string {
  return p2pkhAddressToScriptHex(resource.address, resource.network);
}
export function createP2pkhUtxoManager(input: {connection: PluginDatabaseConnection}): P2pkhUtxoManager {
  const prior = instances.get(input.connection); if (prior) return prior;
  const states = new Map<string, State>(); let disposed = false;
  const outbox = createSignedPaymentOutbox(input.connection);
  const database = createP2pkhDatabaseRepository(input.connection);
  function state(owner: string, resource: Resource): State {
    if (disposed) throw new Error("UTXO allocation instance revoked");
    const key = `${owner.toLowerCase()}:${resource.network}`;
    let value = states.get(key);
    if (!value) {
      value = {pool: new FundingKernel({owner: owner.toLowerCase(), network: resource.network},
        {dustThresholdSats: "1"}),
        revision: 0, resource, owner,
        restored: (async () => {
          const [signed, local] = await Promise.all([
            outbox.restoredProtectedInputs({ ownerPublicKeyHex: owner, network: resource.network }),
            database.restoredLocalProtectedInputs({ ownerPublicKeyHex: owner, network: resource.network }),
          ]);
          return new Set([...signed, ...local]);
        })()}; states.set(key, value);
      void value.restored.catch(() => { if (states.get(key) === value) states.delete(key); });
    }
    return value;
  }
  function scoped(request: FundingIdentity) {return state(request.ownerPublicKeyHex, {resourceId: `p2pkh:${request.network}`, network: request.network, address: deriveP2pkhAddress(request.ownerPublicKeyHex, request.network)});}
  function evidence(s: State, rows: readonly SnapshotUtxo[]): P2pkhManagerInputEvidence[] {
    const script = walletScriptFor(s.resource);
    return rows.map(row => ({utxo: {id: `${row.txid}:${row.vout}`, resourceId: s.resource.resourceId, publicKeyHex: s.owner,
      network: s.resource.network, address: s.resource.address, txid: row.txid, vout: row.vout, value: Number(row.value),
      script, height: row.height, status: row.status, isSpentInMempoolTx: false, syncedAt: new Date().toISOString()}}));
  }
  function material(s: State, value: AllocationMaterial): P2pkhFundingAllocation {
    return {allocationId: value.allocationId, businessSats: value.businessSats, feeSats: value.feeSats,
      changeSats: value.changeSats, totalInSats: value.totalInSats, selectedInputs: evidence(s, value.inputs)};
  }
  function operation<T>(s: State, kind: string, detail: unknown, run: () => T): T {
    const selection = kind === "request" || kind === "request-all";
    const request = detail as { amountSats?: string; diagnostic?: LogContext } | undefined;
    const diagnostic = request?.diagnostic;
    const contract = createLogger("keymaster.utxo", diagnostic ?? {});
    const traceOptions = diagnostic ?? {};
    // Capture one funding snapshot for the start marker and reuse it as the
    // "before" amount. The kernel updates funds when selection reserves inputs.
    const fundsBefore = s.pool.funds();
    const context = (funds = fundsBefore) => ({
      owner: s.owner, network: s.resource.network, address: s.resource.address,
      observationRevision: s.revision, detail, funds,
    });
    if (selection) {
      contract.contract("keymaster.utxo:selection.started", () => ({
        ...(request?.amountSats !== undefined ? { requiredAmount: request.amountSats } : {}),
        availableAmountBefore: fundsBefore.availableSats,
        reason: kind,
      }), { refs: { network: s.resource.network } });
    }
    traceDev("keymaster.utxo", `${kind}.start`, () => context(), traceOptions);
    try {
      const result = run();
      const fundsAfter = s.pool.funds();
      if (selection) {
        const allocation = result as {
          allocationId: string; businessSats?: string; feeSats?: string; changeSats?: string;
          totalInSats?: string; selectedInputs?: readonly unknown[];
        };
        contract.contract("keymaster.utxo:selection.completed", () => ({
          ...(request?.amountSats !== undefined ? { requiredAmount: request.amountSats } : {}),
          ...(allocation.totalInSats !== undefined ? { selectedAmount: allocation.totalInSats } : {}),
          availableAmountBefore: fundsBefore.availableSats,
          availableAmountAfter: fundsAfter.availableSats,
          ...(allocation.feeSats !== undefined ? { feeSats: allocation.feeSats } : {}),
          ...(allocation.changeSats !== undefined ? { changeSats: allocation.changeSats } : {}),
          selectedCount: allocation.selectedInputs?.length ?? 0,
          reason: kind,
        }), { refs: { allocationId: allocation.allocationId, network: s.resource.network } });
      }
      traceDev("keymaster.utxo", `${kind}.finish`, () => ({ ...context(fundsAfter), result }), traceOptions);
      return result;
    } catch (error) {
      if (selection) {
        contract.contract("keymaster.utxo:selection.failed", () => ({
          ...(request?.amountSats !== undefined ? { requiredAmount: request.amountSats } : {}),
          availableAmountBefore: fundsBefore.availableSats,
          reason: error instanceof Error ? error.message : String(error),
        }), { level: "error", refs: { network: s.resource.network } });
      }
      traceDev("keymaster.utxo", `${kind}.error`, () => ({ ...context(), error }), { ...traceOptions, level: "error" });
      throw error;
    }
  }
  const manager: P2pkhUtxoManager = {
    dispose() {disposed = true; states.clear(); if (instances.get(input.connection) === manager) instances.delete(input.connection);},
    async observe(request) {
      const s = state(request.ownerPublicKeyHex, request.resource);
      const walletScriptHex = walletScriptFor(s.resource);
      const restored = await s.restored;
      if (disposed) throw new Error("UTXO allocation instance revoked");
      const walletRows = request.utxos.filter(row => (row.script ?? walletScriptHex) === walletScriptHex);
      const eligible = walletRows.filter(row => !restored.has(`${row.txid}:${row.vout}`));
      const utxos = eligible.map(row => ({ txid: row.txid, vout: row.vout, value: String(row.value), status: row.status, height: row.height ?? 0 }));
      const change = s.pool.applySnapshot({ generation: 1, revision: s.revision + 1, utxos });
      s.revision++;
      traceDev("keymaster.utxo", "observation.applied", () => ({
        network: s.resource.network, address: s.resource.address, observationRevision: s.revision,
        providerInputs: request.utxos.length, excludedScriptMismatch: request.utxos.length - walletRows.length,
        excludedRestoredProtection: walletRows.length - eligible.length, eligibleInputs: eligible.length,
        eligibleSats: eligible.reduce((sum, row) => sum + BigInt(row.value), 0n).toString(),
        change, funds: s.pool.funds(),
      }));
    },
    async funds(request) { return scoped(request).pool.funds(); },
    async request(request) {
      const s = state(request.ownerPublicKeyHex, request.resource);
      return operation(s, "request", request, () => material(s, s.pool.request({requestId: crypto.randomUUID(), businessAmountSats: request.amountSats,
        feeRateSatPerKb: request.feeRateSatPerKb, outputScriptLengths: request.outputScriptLengths})));
    },
    async requestAll(request) {
      const s = state(request.ownerPublicKeyHex, request.resource);
      return operation(s, "request-all", request, () => {
        const value = s.pool.requestAll({requestId: crypto.randomUUID()});
        return {allocationId: value.allocationId, totalInSats: value.totalInSats, selectedInputs: evidence(s, value.inputs)};
      });
    },
    async release(request) {const s = scoped(request); operation(s, "release", request, () => s.pool.release(request.allocationId));},
    async injectP2pkhUtxos(request) {
      const s = scoped(request);
      const restored = await s.restored;
      if (disposed) throw new Error("UTXO allocation instance revoked");
      operation(s, "inject-p2pkh-utxos", request, () => s.pool.injectP2pkhUtxos(request.utxos.filter(row => !restored.has(`${row.txid}:${row.vout}`))));
    },
  };
  instances.set(input.connection, manager); return manager;
}
export interface P2pkhUtxoManager {
  dispose(): void;
  observe(request: ScopedResource & {utxos: readonly P2pkhUtxo[]}): Promise<void>;
  funds(request: FundingIdentity): Promise<Funds>;
  request(request: ScopedResource & {amountSats: string; feeRateSatPerKb: string; outputScriptLengths: number[]; diagnostic?: LogContext}): Promise<P2pkhFundingAllocation>;
  requestAll(request: ScopedResource & {diagnostic?: LogContext}): Promise<P2pkhAllFundingAllocation>;
  release(request: FundingIdentity & {allocationId: string; diagnostic?: LogContext}): Promise<void>;
  injectP2pkhUtxos(request: FundingIdentity & {utxos: readonly InjectableP2pkhUtxo[]; diagnostic?: LogContext}): Promise<void>;
}
