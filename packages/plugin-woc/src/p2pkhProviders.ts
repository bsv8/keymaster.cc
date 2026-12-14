import type { P2pkhProviderRegistry, WocWorkerBroadcastService } from "@keymaster/contracts";
import type { P2pkhBroadcastResult } from "@keymaster/contracts";

/**
 * 把 WoC 注册为 P2PKH 广播 Provider。
 *
 * 确认同步/历史/UTXO 不再经过 registry：P2PKH 直接调用 WocService
 * （`listAddressConfirmedHistory` / `getAddressUnspentAll`）。
 */
export function registerWocP2pkhProviders(input: { registry: P2pkhProviderRegistry; woc: WocWorkerBroadcastService }): void {
  input.registry.registerBroadcastProvider({
    descriptor: {
      id: "woc",
      label: "WhatsOnChain",
      supportedNetworks: ["main", "test"],
    },
    async broadcast({ network, rawTxHex, signal, diagnostic }): Promise<P2pkhBroadcastResult> {
      const result = await input.woc.broadcast(network, rawTxHex, { signal, diagnostic });
      return {
        status: result.conclusion === "already-in-mempool" ? "already-known" : "accepted",
        canonicalTxid: result.canonicalTxid,
        // Provider txid 保真信息必须透传：Worker 与协议层用它区分
        // exact / reversed / mismatch / missing，不能在这里静默丢弃。
        ...(result.providerReturnedTxidRaw === undefined ? {} : { providerReturnedTxidRaw: result.providerReturnedTxidRaw }),
        ...(result.providerReturnedTxidNormalized === undefined ? {} : { providerReturnedTxidNormalized: result.providerReturnedTxidNormalized }),
        ...(result.txidIntegrity === undefined ? {} : { txidIntegrity: result.txidIntegrity }),
        providerCode: result.conclusion ?? "woc",
        // Keep the raw provider receipt for business/audit persistence. The
        // P2PKH logging path deliberately logs only a safe result summary.
        ...(result.evidence === undefined ? {} : { providerMessage: JSON.stringify(result.evidence) }),
      };
    },
  });
}
