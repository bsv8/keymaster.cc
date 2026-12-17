// WebLoom 自动生成。只修改公开契约和 webloom.json。
import { assemblePlugin, capabilityKey, type CapabilityDescriptor, type RuntimeUnitDescriptor } from "webloom-framework";
import factory0 from "../packages/plugin-page/src/internal/window.js";
import contract0 from "../packages/plugin-page/src/public/window.js";
import factory1 from "../packages/plugin-scan/src/internal/window.js";
import contract1 from "../packages/plugin-scan/src/public/window.js";
import factory2 from "../packages/plugin-vault/src/internal/window.js";
import contract2 from "../packages/plugin-vault/src/public/window.js";
import factory4 from "../packages/plugin-settings/src/internal/window.js";
import contract4 from "../packages/plugin-settings/src/public/window.js";
import factory6 from "../packages/plugin-msfile/src/msfile/internal/window.js";
import contract6 from "../packages/plugin-msfile/src/msfile/public/window.js";
import factory8 from "../packages/plugin-msfile/src/bitfs/internal/window.js";
import contract8 from "../packages/plugin-msfile/src/bitfs/public/window.js";
import factory10 from "../packages/plugin-sat-subscription/src/internal/window.js";
import contract10 from "../packages/plugin-sat-subscription/src/public/window.js";
import factory12 from "../packages/plugin-connect/src/internal/window.js";
import contract12 from "../packages/plugin-connect/src/public/window.js";
import factory14 from "../packages/plugin-background/src/internal/window.js";
import contract14 from "../packages/plugin-background/src/public/window.js";
import factory15 from "../packages/plugin-woc/src/internal/window.js";
import contract15 from "../packages/plugin-woc/src/public/window.js";
import factory17 from "../packages/plugin-p2pkh/src/internal/window.js";
import contract17 from "../packages/plugin-p2pkh/src/public/window.js";
import factory19 from "../packages/plugin-market/src/internal/window.js";
import contract19 from "../packages/plugin-market/src/public/window.js";
import factory21 from "../packages/plugin-ai/src/internal/window.js";
import contract21 from "../packages/plugin-ai/src/public/window.js";
import factory22 from "../packages/plugin-db-explorer/src/internal/window.js";
import contract22 from "../packages/plugin-db-explorer/src/public/window.js";
import type { PluginContract } from "webloom-framework";
type Unit = Pick<RuntimeUnitDescriptor, "id" | "runtime" | "provides" | "dependencies" | "permissions">;
function checked<T extends { capabilities?: readonly CapabilityDescriptor[]; manifest: { id: string; units?: readonly Unit[] }; setup: (...args: never[]) => unknown }>(plugin: T, contract: PluginContract): T {
  const runtime = "window-main";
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
export function createPlugins() {
  return Object.freeze([
    checked(factory0(), contract0),
    checked(factory1(), contract1),
    checked(factory2(), contract2),
    checked(factory4(), contract4),
    checked(factory6(), contract6),
    checked(factory8(), contract8),
    checked(factory10(), contract10),
    checked(factory12(), contract12),
    checked(factory14(), contract14),
    checked(factory15(), contract15),
    checked(factory17(), contract17),
    checked(factory19(), contract19),
    checked(factory21(), contract21),
    checked(factory22(), contract22),
  ] as const);
}
