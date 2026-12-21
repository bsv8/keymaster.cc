import { devLoggingActive } from "@keymaster/dev-logging";
import type { PluginConsumer } from "webloom-framework";

/**
 * Development-only registry of real per-unit consumers.
 *
 * Wallet assembly wraps each unit setup and registers the consumer the
 * framework issued to that unit instance. The $km debug root resolves
 * capabilities exclusively through these consumers, so calls keep native
 * WebLoom semantics (declared dependencies, caller policy, scope revoke).
 * Nothing is fabricated: a unit that never started contributes nothing,
 * and a stopped unit's consumer is pruned once revoked.
 */
export interface DevLogConsumerRegistration {
  readonly pluginId: string;
  readonly unitId: string;
  readonly instanceId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly consumer: PluginConsumer<any, any>;
}

const registry = new Map<string, DevLogConsumerRegistration>();

export function registerDevLogConsumer(registration: DevLogConsumerRegistration): void {
  if (!devLoggingActive()) return;
  registry.set(registration.unitId, registration);
}

export function activeDevLogConsumers(): DevLogConsumerRegistration[] {
  const active: DevLogConsumerRegistration[] = [];
  for (const [unitId, registration] of registry) {
    if (registration.consumer.status === "active") active.push(registration);
    else registry.delete(unitId);
  }
  return active.sort((a, b) => a.unitId.localeCompare(b.unitId));
}

/** Test/maintenance helper; production code never calls this. */
export function clearDevLogConsumers(): void {
  registry.clear();
}
