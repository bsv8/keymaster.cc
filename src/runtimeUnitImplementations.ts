declare const __KEYMASTER_DEV_LOG_ENABLED__: boolean | undefined;
import type { PluginManifest, PluginSetup, RuntimeUnitImplementationRegistry } from "@keymaster/contracts";
import { WEB_PLUGIN_IMPLEMENTATIONS } from "./pluginCatalogSource.js";
import { registerDevLogConsumer } from "./devlog/consumerRegistry.js";

const wrappedSetups = new WeakMap<object, PluginSetup>();

function wrapSetupForDevLog(setup: PluginSetup): PluginSetup {
  // Build-time gate: the define folds to a literal, so production builds
  // drop both this branch and the consumer-registry import below.
  if (typeof __KEYMASTER_DEV_LOG_ENABLED__ === "undefined" || !__KEYMASTER_DEV_LOG_ENABLED__) return setup;
  const cached = wrappedSetups.get(setup);
  if (cached) return cached;
  const wrapped: PluginSetup = ((ctx: Parameters<PluginSetup>[0]) => {
    registerDevLogConsumer({
      pluginId: ctx.pluginId,
      unitId: ctx.unitId,
      instanceId: ctx.instanceId,
      // The registry only stores the view; resolution goes through the
      // framework-checked consumer.capability() at call time.
      consumer: ctx.consumer as never,
    });
    return setup(ctx);
  }) as PluginSetup;
  wrappedSetups.set(setup, wrapped);
  return wrapped;
}

/** Window assembly never imports any Worker implementation entry. */
export function createWebRuntimeUnitImplementationRegistry(manifests: readonly PluginManifest[]): RuntimeUnitImplementationRegistry {
  const implementations = new Map<string, typeof WEB_PLUGIN_IMPLEMENTATIONS[number]>(WEB_PLUGIN_IMPLEMENTATIONS.map(entry => [entry.manifest.id, entry]));
  const units = new Map(manifests.map(manifest => [manifest.id, new Set((manifest.units ?? []).filter(unit => unit.runtime === "window-main").map(unit => unit.id))]));
  return { get(pluginId, unitId) {
    if (!unitId || !units.get(pluginId)?.has(unitId)) return undefined;
    const setup = implementations.get(pluginId)?.setup;
    return setup ? wrapSetupForDevLog(setup) : undefined;
  } };
}
