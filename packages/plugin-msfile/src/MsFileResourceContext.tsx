import { useInstanceActive } from "@keymaster/runtime";
import { createContext, useContext, createElement, type ComponentType, type ReactNode } from "react";
import { ScopedPluginConsumerProvider as PluginConsumerProvider } from "@keymaster/runtime";
import { OWNED_RESOURCE_ACCESS_CAPABILITY, type OwnedResourceReader, type PluginContext } from "@keymaster/contracts";
const Resources = createContext<OwnedResourceReader | undefined>(undefined);
const MediaResourceId = createContext("msfile.media.session");
export const useMsFileMediaResourceId = () => useContext(MediaResourceId);
export function useMsFileResources(): OwnedResourceReader {
  const reader = useContext(Resources);
  if (!reader) throw new Error("MsFile UI requires its contributing instance resource view");
  return reader;
}
export function MsFileResourceProvider({ reader, children, mediaResourceId = "msfile.media.session" }: { reader: OwnedResourceReader; children: ReactNode; mediaResourceId?: string }) {
  return <Resources.Provider value={reader}><MediaResourceId.Provider value={mediaResourceId}>{children}</MediaResourceId.Provider></Resources.Provider>;
}
export function bindMsFileUi<P extends object>(ctx: PluginContext, Component: ComponentType<P>) {
  const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
  return function OwnedUi(props: P) {
    const active = useInstanceActive(ctx.consumer, ctx.scope);
    return active ? createElement(PluginConsumerProvider, { consumer: ctx.consumer,
      children: createElement(MsFileResourceProvider, { reader, children: createElement(Component, props) }) }) : null;
  };
}
