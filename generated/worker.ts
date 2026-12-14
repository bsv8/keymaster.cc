// WebLoom 自动生成。只修改公开契约和 webloom.json。
import { assemblePlugin, capabilityKey, type CapabilityDescriptor, type RuntimeUnitDescriptor } from "webloom-framework";
import factory3 from "../packages/platform-storage/src/internal/worker.js";
import contract3 from "../packages/platform-storage/src/public/worker.js";
import factory5 from "../packages/plugin-vault/src/internal/worker.js";
import contract5 from "../packages/plugin-vault/src/public/worker.js";
import factory7 from "../packages/plugin-settings/src/internal/worker.js";
import contract7 from "../packages/plugin-settings/src/public/worker.js";
import factory9 from "../packages/plugin-msfile/src/msfile/internal/worker.js";
import contract9 from "../packages/plugin-msfile/src/msfile/public/worker.js";
import factory11 from "../packages/plugin-msfile/src/bitfs/internal/worker.js";
import contract11 from "../packages/plugin-msfile/src/bitfs/public/worker.js";
import factory13 from "../packages/plugin-sat-subscription/src/internal/worker.js";
import contract13 from "../packages/plugin-sat-subscription/src/public/worker.js";
import factory15 from "../packages/plugin-connect/src/internal/worker.js";
import contract15 from "../packages/plugin-connect/src/public/worker.js";
import factory18 from "../packages/plugin-woc/src/internal/worker.js";
import contract18 from "../packages/plugin-woc/src/public/worker.js";
import factory20 from "../packages/plugin-p2pkh/src/internal/worker.js";
import contract20 from "../packages/plugin-p2pkh/src/public/worker.js";
import factory22 from "../packages/plugin-market/src/internal/worker.js";
import contract22 from "../packages/plugin-market/src/public/worker.js";
import type { PluginContract } from "webloom-framework";
type Unit = Pick<RuntimeUnitDescriptor, "id" | "runtime" | "provides" | "dependencies" | "permissions">;
function checked<T extends { capabilities?: readonly CapabilityDescriptor[]; manifest: { id: string; units?: readonly Unit[] }; setup: (...args: never[]) => unknown }>(plugin: T, contract: PluginContract): T {
  const runtime = "shared-worker";
  const expected = assemblePlugin(contract, runtime, () => []).descriptor;
  const units = plugin.manifest.units?.filter(unit => unit.runtime === runtime);
  const unit = units?.[0];
  const keys = (caps: readonly CapabilityDescriptor[]) => JSON.stringify(caps.map(capabilityKey).sort());
  const deps = (items: NonNullable<Unit["dependencies"]>) => JSON.stringify(items.map(d => JSON.stringify([capabilityKey(d.capability), d.source ?? d.sourceRuntime ?? runtime, !!d.optional])).sort());
  if (plugin.manifest.id !== contract.id || units?.length !== 1 || !unit || unit.id !== (contract.unitId ?? contract.id) || typeof plugin.setup !== "function"
    || keys(unit.provides ?? []) !== keys(expected.provides ?? []) || deps(unit.dependencies ?? []) !== deps(expected.dependencies ?? [])
    || JSON.stringify(unit.permissions ?? []) !== JSON.stringify(contract.permissions ?? [])) throw new Error("装配单元与公开契约不一致 " + contract.id);
  for (const cap of contract.provides) {
    if (!("methods" in cap || "allow" in cap)) continue;
    const actual = (plugin.capabilities ?? unit.provides)?.find(c => capabilityKey(c) === capabilityKey(cap));
    if (actual !== cap) throw new Error("受限能力必须使用公开契约原对象 " + cap.id);
  }
  return plugin;
}
export function createPlugins(inputs: {
  readonly "storage": Parameters<typeof factory3>[0];
  readonly "vault": Parameters<typeof factory5>[0];
  readonly "settings": Parameters<typeof factory7>[0];
  readonly "msfile": Parameters<typeof factory9>[0];
  readonly "bitfs": Parameters<typeof factory11>[0];
  readonly "sat-subscription": Parameters<typeof factory13>[0];
  readonly "protocol": Parameters<typeof factory15>[0];
  readonly "woc": Parameters<typeof factory18>[0];
  readonly "p2pkh": Parameters<typeof factory20>[0];
  readonly "apps": Parameters<typeof factory22>[0];
}) {
  return Object.freeze([
    checked(factory3(inputs["storage"]), contract3),
    checked(factory5(inputs["vault"]), contract5),
    checked(factory7(inputs["settings"]), contract7),
    checked(factory9(inputs["msfile"]), contract9),
    checked(factory11(inputs["bitfs"]), contract11),
    checked(factory13(inputs["sat-subscription"]), contract13),
    checked(factory15(inputs["protocol"]), contract15),
    checked(factory18(inputs["woc"]), contract18),
    checked(factory20(inputs["p2pkh"]), contract20),
    checked(factory22(inputs["apps"]), contract22),
  ] as const);
}
