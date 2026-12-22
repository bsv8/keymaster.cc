import type { SqliteDomainClient } from "@keymaster/contracts";
import { createSatSubscriptionRepository } from "./storage/satRepository.js";
import { createSatSubscriptionState } from "./satState.js";
import { applyDefaultSatSupplier, type SatDefaultNetwork } from "./defaults.js";
import { createSatSubscriptionProvider, type SatSubscriptionTransport, type SatSubscriptionHandle } from "./satProvider.js";

export interface SatWorkerServicesDependencies {
  database: SqliteDomainClient;
  ownerPublicKeyHex: string;
  ownerGeneration: number;
  ownerRunGeneration: string;
  signal: AbortSignal;
  network: SatDefaultNetwork;
  devSupplierJson?: string;
  transport: SatSubscriptionTransport;
  onConnectionChanged?(): void;
  assertFresh(): void;
}

/** Owns the repository, provider binding, including failed-start cleanup. */
export async function createSatWorkerServices(deps: SatWorkerServicesDependencies) {
  const repository = createSatSubscriptionRepository(deps.database, deps.ownerPublicKeyHex, deps.network === "testnet" ? "test" : "main");
  let provider: ReturnType<typeof createSatSubscriptionProvider> | undefined;
  let handle: SatSubscriptionHandle | undefined;
  try {
    const loaded = await repository.load();
    deps.assertFresh();
    const state = createSatSubscriptionState({ ownerPublicKeyHex: deps.ownerPublicKeyHex, initial: applyDefaultSatSupplier(loaded, deps.network, deps.devSupplierJson), persistence: repository });
    const stateForOwner = async (owner: string) => {
      deps.assertFresh();
      if (owner !== deps.ownerPublicKeyHex) throw new Error("SatSubscription owner changed");
      return state;
    };
    provider = createSatSubscriptionProvider({ stateForOwner, transport: deps.transport, signal: deps.signal, ownerGeneration: deps.ownerGeneration, ownerRunGeneration: deps.ownerRunGeneration, onConnectionChanged: deps.onConnectionChanged, logger: { warn: (event, data) => console.warn("[sat-subscription]", event, data) } });
    handle = await provider.bind({ ownerPublicKeyHex: deps.ownerPublicKeyHex });
    deps.assertFresh();
    const boundProvider = provider;
    const service = boundProvider.service();
    const admin = boundProvider.adminService();
    if (!service || !admin) throw new Error("SatSubscription provider did not expose its trusted services");
    return { repository, state, provider: boundProvider, handle, service, admin };
  } catch (error) {
    try { handle?.close(); } catch { /* keep the start failure */ }
    await provider?.shutdown().catch(() => undefined);
    repository.close();
    throw error;
  }
}
