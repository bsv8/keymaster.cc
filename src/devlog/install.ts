import { devLoggingEnabled } from "@keymaster/dev-logging";
import { installDevLogDebugSession } from "@keymaster/dev-logging/debug-session";
import { executeDevLogSnippet } from "@keymaster/dev-logging/eval";
import { createKmRoot, type DevLogRealmRuntime } from "./km.js";

export interface DevLogDebugInstallOptions {
  readonly realmRuntime: DevLogRealmRuntime;
  readonly resolveCapabilityObject: (capabilityKey: string) => unknown;
}

/**
 * Build a capability-object resolver from a WebLoom host capability
 * registry. The registry is re-read on every resolution so remote
 * attachments and revocations are always current.
 */
function capabilityMatches(capability: unknown, capabilityKey: string): boolean {
  if (!capability || typeof capability !== "object") return false;
  const cap = capability as { kind?: unknown; id?: unknown; version?: unknown };
  return typeof cap.kind === "string"
    && typeof cap.id === "string"
    && typeof cap.version === "string"
    && `${cap.kind}:${cap.id}@${cap.version}` === capabilityKey;
}

export function capabilityObjectResolver(capabilities: unknown): (capabilityKey: string) => unknown {
  return (capabilityKey) => {
    const registrations = (capabilities as {
      registrations?: () => readonly { capability: unknown }[];
    } | undefined)?.registrations?.() ?? [];
    return registrations.find((entry) => capabilityMatches(entry.capability, capabilityKey))?.capability;
  };
}

/**
 * Resolver backed by capability-object lists (plugin implementation
 * `capabilities` collections). Used in the SharedWorker realm, whose app
 * handle does not expose the host registry.
 */
export function capabilityObjectResolverFromSources(
  sources: ReadonlyArray<() => readonly unknown[]>,
): (capabilityKey: string) => unknown {
  return (capabilityKey) => {
    for (const source of sources) {
      const found = source().find((capability) => capabilityMatches(capability, capabilityKey));
      if (found) return found;
    }
    return undefined;
  };
}

/**
 * Install the dev-only $km executor in this realm. Assembly code calls
 * this only when devLoggingEnabled(); production builds never load-affect
 * live behavior because the installer itself also checks.
 */
export function installDevLogDebugExecutor(options: DevLogDebugInstallOptions): () => void {
  if (!devLoggingEnabled()) return () => undefined;
  const km = createKmRoot({
    realmRuntime: options.realmRuntime,
    resolveCapabilityObject: options.resolveCapabilityObject,
  });
  (globalThis as { $km?: unknown }).$km = km;
  return installDevLogDebugSession((code) => executeDevLogSnippet(code, km));
}
