import catalog from "./keymaster-services.json";
import type { BsvNetwork } from "./vault.js";

type BuiltinServices = typeof catalog.main;
type Service = keyof BuiltinServices;
type Env = Record<string, string | undefined>;
const legacyKeys = {
  market: "VITE_KEYMASTER_MARKET_URL",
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
  if (service === "collector") return undefined;
  if (service === "market" || service === "domain") {
    const key = service === "market" ? legacyKeys.market : `${legacyKeys.domain}_${network.toUpperCase()}_URL`;
    const baseUrl = env[key]?.trim();
    return baseUrl ? { baseUrl } : undefined;
  }
  const raw = dev ? env[legacyKeys[service]] : undefined;
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw); }
  catch { throw new Error(`${legacyKeys[service]} 必须是合法 JSON`); }
}

export function serviceBaseUrl(network: BsvNetwork, service: "market" | "domain" | "collector"): string {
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
