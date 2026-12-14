import { VaultInternalProvider } from "./VaultInternalContext.js";
import type { InternalVaultService } from "./internalVaultService.js";
import type { ImporterRegistry } from "./import/types.js";
import { useInstanceActive } from "@keymaster/runtime";
import { createContext, useContext, createElement, type ComponentType, type ReactNode } from "react";
import { ScopedPluginConsumerProvider as PluginConsumerProvider } from "@keymaster/runtime";
import { OWNED_RESOURCE_ACCESS_CAPABILITY, PAGE_UI_RENDERER_CAPABILITY, type OwnedResourceReader, type PageUiRenderer, type PluginContext } from "@keymaster/contracts";
const Resources = createContext<OwnedResourceReader | undefined>(undefined);
const Renderer = createContext<PageUiRenderer | undefined>(undefined);
/** Page 未装配（如独立入口页）时为 undefined，页面不得因此fatal。 */
export function useVaultPageRenderer(): PageUiRenderer | undefined {
  return useContext(Renderer);
}
export function useVaultResources(): OwnedResourceReader {
  const reader = useContext(Resources);
  if (!reader) throw new Error("Vault UI requires its contributing instance resource view");
  return reader;
}
export function VaultResourceProvider({ reader, children }: { reader: OwnedResourceReader; children: ReactNode }) {
  return <Resources.Provider value={reader}>{children}</Resources.Provider>;
}
export function bindVaultUi<P extends object>(ctx: PluginContext, Component: ComponentType<P>, service: InternalVaultService, importers: ImporterRegistry) {
  const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
  return function OwnedUi(props: P) {
    const active = useInstanceActive(ctx.consumer, ctx.scope);
    const renderer = ctx.optionalCapability(PAGE_UI_RENDERER_CAPABILITY);
    return active ? createElement(PluginConsumerProvider, { consumer: ctx.consumer,
      children: createElement(Renderer.Provider, { value: renderer, children: createElement(VaultResourceProvider, { reader, children: createElement(VaultInternalProvider, { service, importers, children: createElement(Component, props) }) }) }) }) : null;
  };
}
