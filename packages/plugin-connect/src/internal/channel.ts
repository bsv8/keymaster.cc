import type { PluginImplementation } from "webloom-framework";
import { CHAIN_HEIGHT_READER_CAPABILITY, type ChainHeightReader } from "@keymaster/contracts";
import type contract from "../public/worker.js";
import { CONNECT_CHANNEL, type ConnectChannelRuntime } from "@keymaster/plugin-sat-subscription/public/api";

type Context = Parameters<PluginImplementation<typeof contract>>[0];

/** protocol 跨越多次解锁，订阅随 owner 服务的出现、撤销和替换迁移。 */
function observe<T>(ctx: Context, current: () => T | undefined, subscribe: (service: T) => () => void) {
  let active: T | undefined;
  let off: (() => void) | undefined;
  function refresh() {
    const next = current();
    if (active === next) return;
    off?.();
    active = next;
    off = next === undefined ? undefined : subscribe(next);
  }
  const stop = ctx.consumer.subscribe(refresh);
  const dispose = () => { stop(); off?.(); off = undefined; };
  const detach = ctx.scope.onRevoke(dispose);
  refresh();
  return () => { detach(); dispose(); };
}

export function bindChainHeight(ctx: Context) {
  const current = () => ctx.optionalCapability(CHAIN_HEIGHT_READER_CAPABILITY);
  return {
    get: () => current()?.get(),
    async readFreshTip(signal: AbortSignal) {
      const reader = current();
      if (!reader?.readFreshTip) throw new Error("Chain height reader unavailable");
      const tip = await reader.readFreshTip(signal);
      if (reader !== current()) throw new Error("Chain height reader changed");
      return tip;
    },
    subscribe: (listener: Parameters<ChainHeightReader["subscribe"]>[0]) =>
      observe(ctx, current, service => service.subscribe(listener)),
  };
}

export function bindConnectChannel(ctx: Context): ConnectChannelRuntime {
  const current = () => ctx.optionalCapability(CONNECT_CHANNEL);
  function requireChannel() {
    const channel = current();
    if (!channel) throw new Error("Channel Worker unavailable");
    return channel;
  }
  return {
    publish: async (caller, input) => requireChannel().publish(caller, input),
    subscriptionSet: async (caller, channels) => requireChannel().subscriptionSet(caller, channels),
    release: caller => current()?.release(caller),
    subscribe: listener => observe(ctx, current, service => service.subscribe(listener)),
  };
}
