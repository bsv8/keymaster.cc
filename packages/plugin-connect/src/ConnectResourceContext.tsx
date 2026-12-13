import { ConnectAppsProvider, type ConnectApps } from "./AppContext.js";
import { useInstanceActive } from "@keymaster/runtime";
import { useSyncExternalStore, createContext, useContext, createElement, type ComponentType, type ReactNode } from "react";
import { ScopedPluginConsumerProvider as PluginConsumerProvider } from "@keymaster/runtime";
import { VAULT_WALLET_STATE_CAPABILITY, type VaultWalletState, OWNED_RESOURCE_ACCESS_CAPABILITY, type OwnedResourceReader, type PluginContext } from "@keymaster/contracts";
const Wallet = createContext<VaultWalletState | undefined>(undefined);
export function useConnectWalletState(): VaultWalletState {
  const state = useContext(Wallet);
  if (!state) throw new Error("Connect wallet state is unavailable");
  return state;
}
/** 遮罩必须和钱包同步更新，不能等待异步资源重新加载。 */
export function useConnectScreenMask() {
  const wallet = useConnectWalletState();
  const masked = useSyncExternalStore(listener => wallet.subscribe(listener), () => wallet.snapshot().screenMasked === true);
  return { masked, isMasked: () => wallet.snapshot().screenMasked === true };
}
const Resources = createContext<OwnedResourceReader | undefined>(undefined);
export function useConnectResources(): OwnedResourceReader {
  const reader = useContext(Resources);
  if (!reader) throw new Error("Connect UI requires its contributing instance resource view");
  return reader;
}
export function ConnectResourceProvider({ reader, children }: { reader: OwnedResourceReader; children: ReactNode }) {
  return <Resources.Provider value={reader}>{children}</Resources.Provider>;
}
export function bindConnectUi<P extends object>(ctx: PluginContext, Component: ComponentType<P>, apps: ConnectApps) {
  const wallet = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
  const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
  return function OwnedUi(props: P) {
    const active = useInstanceActive(ctx.consumer, ctx.scope);
    return active ? createElement(PluginConsumerProvider, { consumer: ctx.consumer,
      children: createElement(ConnectAppsProvider, { value: apps, children: createElement(Wallet.Provider, { value: wallet, children: createElement(ConnectResourceProvider, { reader, children: createElement(Component, props) }) }) }) }) : null;
  };
}
