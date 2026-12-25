import catalog from "./keymaster-services.json";
import type { BsvNetwork } from "./vault.js";

type BuiltinServices = typeof catalog.main;
type Service = keyof BuiltinServices;
type Env = Record<string, string | undefined>;
const legacyKeys = {
  domain: "VITE_KEYMASTER_DOMAIN",
  satSupplier: "VITE_KEYMASTER_DEV_SAT_SUPPLIER",
  arbitrationServices: "VITE_KEYMASTER_DEV_ARBITRATION_SERVICES",
};

export const builtinServices = (network: BsvNetwork): BuiltinServices => catalog[network];

function object(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} 必须是对象`);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!keys.includes(key)) throw new Error(`${path}.${key} 未知`);
  return record;
}

export function serviceOverride(network: BsvNetwork, service: Service): unknown {
  const env = (import.meta as ImportMeta & { env?: Env }).env ?? {};
  const dev = env.MODE === "dev" || env.MODE === "development";
  if (dev && env.VITE_KEYMASTER_DEV_SERVICES !== undefined) {
    const path = "VITE_KEYMASTER_DEV_SERVICES";
    let input: unknown;
    try { input = JSON.parse(env.VITE_KEYMASTER_DEV_SERVICES); }
    catch { throw new Error(`${path} 必须是合法 JSON`); }
    const config = object(input, path, ["main", "test"]);
    for (const key of Object.keys(config)) object(config[key], `${path}.${key}`, Object.keys(catalog.main));
    const selected = (config[network] as Record<string, unknown> | undefined)?.[service];
    if (selected !== undefined) return selected;
  }
  if (service === "collector" || service === "builtinApps") return undefined;
  if (service === "domain") {
    const key = `${legacyKeys.domain}_${network.toUpperCase()}_URL`;
    const baseUrl = env[key]?.trim();
    return baseUrl ? { baseUrl } : undefined;
  }
  const raw = dev ? env[legacyKeys[service]] : undefined;
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw); }
  catch { throw new Error(`${legacyKeys[service]} 必须是合法 JSON`); }
}

export interface BuiltinAppEntry {
  id: string;
  name: string;
  url: string;
}

function validBuiltinUrl(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} 必须是有效入口地址`);
  const url = value.trim();
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw new Error(`${path} 必须是有效入口地址`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))) {
    throw new Error(`${path} 须为 HTTPS 入口或本机 HTTP`);
  }
  return url;
}

function parseBuiltinApps(value: unknown, path: string): BuiltinAppEntry[] {
  if (!Array.isArray(value)) throw new Error(`${path} 必须是数组`);
  return value.map((entry, index) => {
    const itemPath = `${path}[${index}]`;
    const record = object(entry, itemPath, ["id", "name", "url"]);
    if (typeof record.id !== "string" || !record.id.trim()) throw new Error(`${itemPath}.id 必须是非空字符串`);
    if (typeof record.name !== "string" || !record.name.trim()) throw new Error(`${itemPath}.name 必须是非空字符串`);
    return { id: record.id.trim(), name: record.name.trim(), url: validBuiltinUrl(record.url, `${itemPath}.url`) };
  });
}

/**
 * 系统内置 App 的生效入口：内置目录缺省，dev 覆盖按固定标识逐项替换，
 * 未覆盖项沿用正式缺省。返回顺序与内置目录一致。
 */
export function builtinApps(network: BsvNetwork): BuiltinAppEntry[] {
  const base = parseBuiltinApps(catalog[network].builtinApps, `${network}.builtinApps`);
  const override = serviceOverride(network, "builtinApps");
  if (override === undefined) return base;
  const replacements = parseBuiltinApps(override, `${network}.builtinApps`);
  const byId = new Map(base.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  for (const entry of replacements) {
    if (!byId.has(entry.id)) throw new Error(`${network}.builtinApps.${entry.id} 未知内置标识`);
    if (seen.has(entry.id)) throw new Error(`${network}.builtinApps.${entry.id} 重复`);
    seen.add(entry.id);
    byId.set(entry.id, entry);
  }
  return base.map((entry) => byId.get(entry.id) ?? entry);
}

export function serviceBaseUrl(network: BsvNetwork, service: "domain" | "collector"): string {
  const path = `${network}.${service}`;
  const override = serviceOverride(network, service);
  const config = override === undefined ? catalog[network][service] : object(override, path, ["baseUrl"]);
  if (typeof config.baseUrl !== "string" || !config.baseUrl.trim()) throw new Error(`${path}.baseUrl 必须是有效基址`);
  let url: URL;
  try { url = new URL(config.baseUrl.trim()); }
  catch { throw new Error(`${path}.baseUrl 必须是有效基址`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.href !== url.origin + "/" ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error(`${path}.baseUrl 须为 HTTPS 基址或本机 HTTP`);
  }
  return url.origin;
}
