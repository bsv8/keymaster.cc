import {
  PUBLIC_FUNCTION_CATALOG,
  type PublicFunctionCatalogEntry,
} from "@keymaster/contracts";
import {
  activeDevLogConsumers,
  type DevLogConsumerRegistration,
} from "./consumerRegistry.js";

/**
 * $km debug root. It discovers every public function from the generated
 * catalog, but a call only succeeds when a live unit in this realm has
 * declared the dependency and its real consumer can resolve the
 * capability (choice 1B: native WebLoom call relations, no host bypass,
 * no debug-side allow reimplementation — the framework enforces policy
 * on the chosen consumer's binding; allow data only selects which
 * declared consumer is used).
 */

export type DevLogRealmRuntime = "window-main" | "shared-worker";

export interface DevLogKmDeps {
  readonly realmRuntime: DevLogRealmRuntime;
  readonly resolveCapabilityObject: (capabilityKey: string) => unknown;
  readonly catalog?: readonly PublicFunctionCatalogEntry[];
}

export type DevLogKmStatus = "callable" | "discoverable" | "not-ready";

export class DevLogKmError extends Error {
  readonly devLogKind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.name = "DevLogKmError";
    this.devLogKind = kind;
  }
}

const FACTORY_FIRST_SEGMENTS = new Set(["bind", "open", "create", "borrow"]);

function capabilityKeyOf(entry: PublicFunctionCatalogEntry): string {
  return `${entry.capabilityKind}:${entry.capabilityId}@${entry.capabilityVersion}`;
}

function firstSegment(method: string): string {
  return method.split(".")[0] ?? method;
}

function isFactoryPath(entry: PublicFunctionCatalogEntry): boolean {
  return FACTORY_FIRST_SEGMENTS.has(firstSegment(entry.method));
}

function declaredFor(entry: PublicFunctionCatalogEntry, reg: DevLogConsumerRegistration): boolean {
  const first = firstSegment(entry.method);
  return entry.consumers.some((consumer) =>
    consumer.pluginId === reg.pluginId
    && consumer.unitId === reg.unitId
    && (!consumer.methods || consumer.methods.includes(first)));
}

function allowSelectionOk(entry: PublicFunctionCatalogEntry, reg: DevLogConsumerRegistration): boolean {
  if (entry.capabilityAllow && entry.capabilityAllow.length > 0 && !entry.capabilityAllow.includes(reg.pluginId)) return false;
  if (entry.allow && entry.allow.length > 0 && !entry.allow.includes(reg.pluginId)) return false;
  return true;
}

function probe(reg: DevLogConsumerRegistration, capabilityObject: unknown): boolean {
  try {
    return reg.consumer.optionalCapability(capabilityObject as never) !== undefined;
  } catch {
    return false;
  }
}

interface BindingCandidates {
  readonly declared: DevLogConsumerRegistration[];
  readonly withCapability: Array<{ reg: DevLogConsumerRegistration; capabilityObject: unknown }>;
  readonly allowOk: Array<{ reg: DevLogConsumerRegistration; capabilityObject: unknown }>;
  readonly probeOk: Array<{ reg: DevLogConsumerRegistration; capabilityObject: unknown }>;
}

function bindingCandidates(entry: PublicFunctionCatalogEntry, deps: DevLogKmDeps): BindingCandidates {
  const declared = activeDevLogConsumers().filter((reg) => declaredFor(entry, reg));
  if (declared.length === 0) return { declared, withCapability: [], allowOk: [], probeOk: [] };
  const capabilityObject = deps.resolveCapabilityObject(capabilityKeyOf(entry));
  if (capabilityObject === undefined) return { declared, withCapability: [], allowOk: [], probeOk: [] };
  const withCapability = declared.map((reg) => ({ reg, capabilityObject }));
  const allowOk = withCapability.filter(({ reg }) => allowSelectionOk(entry, reg));
  const probeOk = allowOk.filter(({ reg, capabilityObject: obj }) => probe(reg, obj));
  return { declared, withCapability, allowOk, probeOk };
}

function statusOf(entry: PublicFunctionCatalogEntry, deps: DevLogKmDeps): { status: DevLogKmStatus; reason?: string } {
  if (isFactoryPath(entry)) {
    return { status: "discoverable", reason: "factory entry point; call the returned view/operation surface instead" };
  }
  const candidates = bindingCandidates(entry, deps);
  if (candidates.probeOk.length > 0) return { status: "callable" };
  if (candidates.allowOk.length > 0) return { status: "not-ready", reason: "provider is not ready or not reachable from this realm" };
  if (candidates.withCapability.length > 0) {
    return { status: "discoverable", reason: "caller mismatch: every declaring consumer is outside the allow policy" };
  }
  if (candidates.declared.length > 0) {
    return { status: "not-ready", reason: "capability is not registered in this realm yet" };
  }
  return { status: "discoverable", reason: "no active consumer in this realm declares this dependency" };
}

function entryLabel(entry: PublicFunctionCatalogEntry): string {
  return `${entry.pluginId}/${entry.capabilityId}.${entry.method}`;
}

function invokeEntry(
  entry: PublicFunctionCatalogEntry,
  args: readonly unknown[],
  deps: DevLogKmDeps,
  snapshot?: ReadonlyMap<string, string>,
): Promise<unknown> {
  if (isFactoryPath(entry)) {
    throw new DevLogKmError("not_callable", `${entryLabel(entry)} is a factory entry point and cannot be called directly through $km`);
  }
  const candidates = bindingCandidates(entry, deps);
  const chosen = candidates.probeOk[0];
  if (!chosen) {
    const status = statusOf(entry, deps);
    throw new DevLogKmError(
      status.status === "not-ready" ? "not_ready" : "not_callable",
      `${entryLabel(entry)} is ${status.status}: ${status.reason ?? "not callable from this realm"}`,
    );
  }
  if (snapshot && snapshot.get(chosen.reg.unitId) !== chosen.reg.instanceId) {
    throw new DevLogKmError("stale", `${entryLabel(entry)} consumer changed since this reference was taken; re-resolve through $km`);
  }
  let client: unknown;
  try {
    client = chosen.reg.consumer.capability(chosen.capabilityObject as never);
  } catch (error) {
    throw new DevLogKmError("capability_error", `${entryLabel(entry)} via ${chosen.reg.pluginId}/${chosen.reg.unitId}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const segments = entry.method.split(".");
  let parent: unknown = client;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    if (parent === null || (typeof parent !== "object" && typeof parent !== "function")) {
      throw new DevLogKmError("capability_error", `${entryLabel(entry)}: intermediate "${segment}" is not available`);
    }
    parent = (parent as Record<string, unknown>)[segment];
  }
  const leaf = segments.at(-1)!;
  const fn = (parent as Record<string, unknown> | null)?.[leaf];
  if (typeof fn !== "function") {
    throw new DevLogKmError("capability_error", `${entryLabel(entry)}: method "${leaf}" is not a function on the resolved client`);
  }
  return (fn as (...callArgs: unknown[]) => unknown).apply(parent, [...args]) as Promise<unknown>;
}

function catalogOf(deps: DevLogKmDeps): readonly PublicFunctionCatalogEntry[] {
  return deps.catalog ?? PUBLIC_FUNCTION_CATALOG;
}

function invokeByPath(
  pluginId: string,
  methodPath: string,
  args: readonly unknown[],
  deps: DevLogKmDeps,
  snapshot: ReadonlyMap<string, string>,
): unknown {
  const catalog = catalogOf(deps);
  const entries = catalog.filter((entry) => entry.pluginId === pluginId && entry.method === methodPath);
  if (entries.length === 0) {
    throw new DevLogKmError("not_callable", `no public function ${pluginId}.${methodPath}; use $km.describe("${pluginId}")`);
  }
  const viable = entries.filter((entry) => !isFactoryPath(entry) && bindingCandidates(entry, deps).probeOk.length > 0);
  if (viable.length > 1) {
    throw new DevLogKmError(
      "conflict",
      `${pluginId}.${methodPath} is ambiguous; call explicitly, e.g. $km.call("${pluginId}", "${viable[0]!.capabilityId}", "${methodPath}", ...). Candidates: ${viable.map(entryLabel).join(", ")}`,
    );
  }
  if (viable.length === 1) return invokeEntry(viable[0]!, args, deps, snapshot);
  const statuses = entries.map((entry) => statusOf(entry, deps));
  const notReady = statuses.find((status) => status.status === "not-ready");
  const first = entries[0]!;
  const firstStatus = statuses[0]!;
  throw new DevLogKmError(
    notReady ? "not_ready" : "not_callable",
    `${entryLabel(first)} is ${firstStatus.status}: ${firstStatus.reason ?? "not callable from this realm"}`,
  );
}

export interface DevLogKmListOptions {
  readonly offset?: number;
  readonly limit?: number;
}

export interface DevLogKmListPage {
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly count: number;
  readonly hasMore: boolean;
  readonly items: unknown[];
}

const MAX_LIST_LIMIT = 100;

function listEntries(deps: DevLogKmDeps, options: DevLogKmListOptions = {}): DevLogKmListPage {
  const catalog = catalogOf(deps);
  const rawOffset = typeof options.offset === "number" && Number.isFinite(options.offset) ? Math.floor(options.offset) : 0;
  const offset = Math.max(0, rawOffset);
  const rawLimit = typeof options.limit === "number" && Number.isFinite(options.limit) ? Math.floor(options.limit) : MAX_LIST_LIMIT;
  const limit = Math.min(Math.max(rawLimit, 1), MAX_LIST_LIMIT);
  const items = catalog.slice(offset, offset + limit).map((entry) => {
    const { status, reason } = statusOf(entry, deps);
    return {
      pluginId: entry.pluginId,
      unitId: entry.unitId,
      runtime: entry.runtime,
      capabilityKind: entry.capabilityKind,
      capabilityId: entry.capabilityId,
      capabilityVersion: entry.capabilityVersion,
      method: entry.method,
      ...(entry.description ? { description: entry.description } : {}),
      parameters: entry.parameters,
      returnType: entry.returnType,
      declaration: `${entry.declarationFile}:${entry.declarationLine}`,
      status,
      ...(reason ? { reason } : {}),
      inRealm: entry.runtime === deps.realmRuntime,
      consumers: entry.consumers.map((consumer) => `${consumer.pluginId}/${consumer.unitId}`),
      callCount: entry.calls.length,
      ...(entry.allow ? { allow: entry.allow } : {}),
      ...(entry.capabilityAllow ? { capabilityAllow: entry.capabilityAllow } : {}),
    };
  });
  return {
    total: catalog.length,
    offset,
    limit,
    count: items.length,
    hasMore: offset + items.length < catalog.length,
    items,
  };
}

function describeEntries(selector: string, deps: DevLogKmDeps): unknown[] {
  const catalog = catalogOf(deps);
  const text = selector.trim();
  if (!text) throw new DevLogKmError("usage", "describe requires a selector: plugin, plugin/capability, plugin/capability.method or capability.method");
  let entries: PublicFunctionCatalogEntry[];
  // Capability ids contain dots, so match the longest capability-id prefix.
  const byCapabilityPrefix = (pool: readonly PublicFunctionCatalogEntry[], rest: string): PublicFunctionCatalogEntry[] => {
    const prefixed = pool.filter((entry) => rest === entry.capabilityId || rest.startsWith(`${entry.capabilityId}.`));
    if (prefixed.length === 0) return [];
    const capabilityId = prefixed.reduce((longest, entry) =>
      entry.capabilityId.length > longest.length ? entry.capabilityId : longest, prefixed[0]!.capabilityId);
    const method = rest.length > capabilityId.length ? rest.slice(capabilityId.length + 1) : undefined;
    return prefixed.filter((entry) =>
      entry.capabilityId === capabilityId && (method === undefined || entry.method === method));
  };
  const slash = text.indexOf("/");
  if (slash >= 0) {
    const pluginId = text.slice(0, slash);
    const rest = text.slice(slash + 1);
    entries = byCapabilityPrefix(catalog.filter((entry) => entry.pluginId === pluginId), rest);
  } else if (text.includes(".")) {
    entries = byCapabilityPrefix(catalog, text);
    if (entries.length === 0) {
      const head = text.slice(0, text.indexOf("."));
      entries = catalog.filter((entry) => entry.pluginId === head);
    }
  } else {
    entries = catalog.filter((entry) => entry.pluginId === text || entry.capabilityId === text);
  }
  if (entries.length === 0) {
    throw new DevLogKmError("not_found", `no public functions match "${selector}"`);
  }
  return entries.map((entry) => {
    const { status, reason } = statusOf(entry, deps);
    return {
      pluginId: entry.pluginId,
      unitId: entry.unitId,
      runtime: entry.runtime,
      capabilityKind: entry.capabilityKind,
      capabilityId: entry.capabilityId,
      capabilityVersion: entry.capabilityVersion,
      method: entry.method,
      ...(entry.description ? { description: entry.description } : {}),
      parameters: entry.parameters,
      returnType: entry.returnType,
      declaration: `${entry.declarationFile}:${entry.declarationLine}`,
      status,
      ...(reason ? { reason } : {}),
      ...(entry.allow ? { allow: entry.allow } : {}),
      ...(entry.capabilityAllow ? { capabilityAllow: entry.capabilityAllow } : {}),
      consumers: entry.consumers,
      calls: entry.calls,
    };
  });
}

export function createKmRoot(deps: DevLogKmDeps): unknown {
  const makePathProxy = (pluginId: string, segments: readonly string[]): unknown => {
    const snapshot = new Map(activeDevLogConsumers().map((reg) => [reg.unitId, reg.instanceId]));
    const target = function $kmPath(): void { /* proxy placeholder */ };
    return new Proxy(target, {
      get(_target, prop) {
        if (prop === "then") return undefined;
        if (typeof prop !== "string") return undefined;
        return makePathProxy(pluginId, [...segments, prop]);
      },
      apply(_target, _thisArg, args) {
        return invokeByPath(pluginId, segments.join("."), args, deps, snapshot);
      },
    });
  };
  const rootTarget = function $km(): void { /* proxy placeholder */ };
  return new Proxy(rootTarget, {
    get(_target, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      if (prop === "list") return (options?: DevLogKmListOptions) => listEntries(deps, options ?? {});
      if (prop === "describe") return (selector: unknown) => describeEntries(String(selector ?? ""), deps);
      if (prop === "call") {
        return (...args: unknown[]) => {
          const [pluginId, capabilityId, method, ...rest] = args;
          const catalog = catalogOf(deps);
          const entries = catalog.filter((entry) =>
            entry.pluginId === String(pluginId ?? "")
            && entry.capabilityId === String(capabilityId ?? "")
            && entry.method === String(method ?? ""));
          if (entries.length === 0) {
            throw new DevLogKmError("not_callable", `no public function ${String(pluginId)}/${String(capabilityId)}.${String(method)}`);
          }
          if (entries.length > 1) {
            throw new DevLogKmError("conflict", `multiple providers match ${String(pluginId)}/${String(capabilityId)}.${String(method)}: ${entries.map((entry) => entry.unitId).join(", ")}`);
          }
          return invokeEntry(entries[0]!, rest, deps);
        };
      }
      return makePathProxy(prop, []);
    },
    apply() {
      throw new DevLogKmError("usage", "use $km.<plugin>.<method>(...args), $km.call(plugin, capability, method, ...args), $km.list() or $km.describe(selector)");
    },
  });
}
