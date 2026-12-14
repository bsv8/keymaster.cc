import { defineCapability } from "webloom-framework";
import type { SettingsKey, SettingsValueMap } from "@keymaster/contracts";

export interface SettingsWorkerSnapshot {
  revision: number;
  user: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
}

export type SettingsWorkerCommand =
  | { type: "snapshot" }
  | { type: "get"; key: SettingsKey }
  | { type: "inspect"; key: SettingsKey }
  | { type: "getMany"; keys: SettingsKey[] }
  | { type: "set"; key: SettingsKey; value: unknown }
  | { type: "patch"; changes: Record<string, unknown>; expectedRevision?: number }
  | { type: "resetAll" };

export interface SettingsWorkerResponse {
  snapshot: SettingsWorkerSnapshot;
  value?: unknown;
}

function parseCommand(value: unknown): SettingsWorkerCommand {
  if (!value || typeof value !== "object" || typeof (value as { type?: unknown }).type !== "string") {
    throw new TypeError("Invalid Settings command");
  }
  return structuredClone(value) as SettingsWorkerCommand;
}

export const SETTINGS_PRIVATE_COMMAND = defineCapability<SettingsWorkerCommand, SettingsWorkerResponse>({
  kind: "rpc",
  id: "settings.private.command",
  version: "1",
  request: { parse: parseCommand },
  response: { parse: (value) => value as SettingsWorkerResponse },
});

export const SETTINGS_PRIVATE_EVENTS = defineCapability<
  Record<string, never>,
  { type: "state"; snapshot: SettingsWorkerSnapshot }
>({
  kind: "stream",
  id: "settings.private.events",
  version: "1",
  request: { parse: () => ({}) },
  item: { parse: (value) => value as { type: "state"; snapshot: SettingsWorkerSnapshot } },
});
