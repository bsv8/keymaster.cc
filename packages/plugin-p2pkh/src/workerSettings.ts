import { defineWorkerRequestRoute, getWocDefaults } from "@keymaster/contracts";
import type { SettingsService, CoordinatorClientRequest, CoordinatorResponse, WocService } from "@keymaster/contracts";

export interface WorkerSettingsDependencies {
  settings(): SettingsService;
  network(): "main" | "test";
  session(): { runGeneration: string; activePublicKeyHex?: string };
  projection: { p2pkhProviderConfigs?: Record<string, Record<string, unknown>> };
  beforeWrite(): void;
  clearSnapshots(): void;
  reschedule(): Promise<void>;
  woc(): WocService | undefined;
  admission?: { available(productId: string): boolean; blocked(requestId: string, productId: string): CoordinatorResponse };
}

export function createWorkerP2pkhSettings(deps: WorkerSettingsDependencies) {
  let p2pkhSettingOwner: string | undefined;
  let revision = 0;
  async function loadP2pkhSettingForOwner(ownerPublicKeyHex: string | undefined): Promise<void> {
    const owner = ownerPublicKeyHex?.trim().toLowerCase();
    if (!owner) {
      p2pkhSettingOwner = undefined;
      return;
    }
    if (p2pkhSettingOwner === owner) return;
    const generation = revision;
    const epoch = deps.session().runGeneration;
    const rps = (await deps.settings().overrides(["woc.requestsPerSecond"]))["woc.requestsPerSecond"];
    if (generation !== revision || deps.session().runGeneration !== epoch || deps.session().activePublicKeyHex?.toLowerCase() !== owner) throw new Error("P2PKH settings load became stale");
    deps.projection.p2pkhProviderConfigs = rps === undefined ? {} : { woc: { requestsPerSecond: rps } };
    p2pkhSettingOwner = owner;
  }

  /** 锁屏 / 切 owner：运行时不保留上一个 owner 的偏好与内存快照。 */
  function resetP2pkhSettingsRuntime(): void {
    revision += 1;
    p2pkhSettingOwner = undefined;
    deps.projection.p2pkhProviderConfigs = {};
    deps.clearSnapshots();
  }

  async function writeP2pkhSettingFile(patch: {
    providerConfigs?: Record<string, Record<string, unknown>>;
  }): Promise<void> {
    // 旧路径写入已删除；新体系只接受 RPS 覆盖，endpoint 锁定不存。
    deps.beforeWrite();
    const generation = revision;
    const epoch = deps.session().runGeneration;
    const assertFresh = () => { if (generation !== revision || deps.session().runGeneration !== epoch) throw new Error("P2PKH settings write became stale"); };
    const rps = patch.providerConfigs?.woc?.requestsPerSecond;
    if (typeof rps !== "number" || !Number.isSafeInteger(rps) || rps <= 0) throw new Error("Invalid WOC requestsPerSecond");
    await deps.settings().set("woc.requestsPerSecond", rps);
    assertFresh();
  }

  async function handleP2pkhProviderConfigGet(
    requestId: string,
    request: Extract<CoordinatorClientRequest, { kind: "p2pkh.provider-config.get" }>
  ): Promise<CoordinatorResponse> {
    // 只剩 WoC 一个 Provider；未知 provider id 直接拒绝。baseUrl 锁定，仅 RPS 为用户设置。
    if (request.providerId !== "woc") {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "validation-error", message: `Unknown P2PKH provider: ${request.providerId}` } };
    }
    const persisted = deps.projection.p2pkhProviderConfigs?.woc;
    const network = deps.network();
    const unifiedRps = getWocDefaults(network).requestsPerSecond;
    const woc = deps.woc();
    const lockedBaseUrl = woc?.getConfig().baseUrl;
    if (persisted?.requestsPerSecond !== undefined) {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "ok" }, operationResult: { ...(lockedBaseUrl ? { endpoint: lockedBaseUrl } : {}), requestsPerSecond: persisted.requestsPerSecond } };
    }
    if (woc) {
      const config = woc.getConfig();
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "ok" }, operationResult: { endpoint: config.baseUrl, requestsPerSecond: config.requestsPerSecond } };
    }
    return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "ok" }, operationResult: { requestsPerSecond: unifiedRps } };
  }

  async function handleP2pkhProviderConfigUpdate(
    requestId: string,
    request: Extract<CoordinatorClientRequest, { kind: "p2pkh.provider-config.update" }>
  ): Promise<CoordinatorResponse> {
    if (request.providerId !== "woc") {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "validation-error", message: `Unknown P2PKH provider: ${request.providerId}` } };
    }
    // endpoint 锁定只读，忽略客户端传入的 endpoint，仅接受 requestsPerSecond 明确设置（含等于缺省）。
    const rawRps = (request.config as Record<string, unknown>).requestsPerSecond;
    if (rawRps === undefined) {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "validation-error", message: "requestsPerSecond is required" } };
    }
    if (!Number.isSafeInteger(rawRps) || (rawRps as number) <= 0) {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "validation-error", message: "requestsPerSecond must be a positive integer" } };
    }
    const rps = rawRps as number;
    const woc = deps.woc();
    const previousWocConfig = woc?.getConfig();
    try {
      // 仅持久化明确设置的 RPS，即使等于缺省也保留。
      await writeP2pkhSettingFile({ providerConfigs: { woc: { requestsPerSecond: rps } } });
      if (woc) {
        woc.updateConfig({ requestsPerSecond: rps });
      }
    } catch (error) {
      if (previousWocConfig) woc?.updateConfig?.(previousWocConfig);
      throw error;
    }
    deps.projection.p2pkhProviderConfigs = { woc: { requestsPerSecond: rps } };
    await deps.reschedule();
    return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "accepted" } };
  }

  async function handleP2pkhProviderConfigReset(
    requestId: string,
    request: Extract<CoordinatorClientRequest, { kind: "p2pkh.provider-config.reset" }>
  ): Promise<CoordinatorResponse> {
    if (request.providerId !== "woc") {
      return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "validation-error", message: `Unknown P2PKH provider: ${request.providerId}` } };
    }
    const woc = deps.woc();
    const network = deps.network();
    const unifiedRps = getWocDefaults(network).requestsPerSecond;
    const previousWocConfig = woc?.getConfig();
    try {
      await deps.settings().clear(["woc.requestsPerSecond"]);
      if (woc && previousWocConfig) {
        woc.updateConfig({ requestsPerSecond: unifiedRps });
      }
    } catch (error) {
      if (previousWocConfig) woc?.updateConfig?.(previousWocConfig);
      throw error;
    }
    deps.projection.p2pkhProviderConfigs = {};
    await deps.reschedule();
    return { requestId, runGeneration: deps.session().runGeneration, ack: { status: "accepted" } };
  }

  const route = defineWorkerRequestRoute<Extract<CoordinatorClientRequest, { kind: "p2pkh.provider-config.get" | "p2pkh.provider-config.update" | "p2pkh.provider-config.reset" }>>({
    kinds: ["p2pkh.provider-config.get", "p2pkh.provider-config.update", "p2pkh.provider-config.reset"],
    // This is a synchronous read of the committed projection/WOC config. WOC
    // Window setup needs it before React mounts: queuing it behind a long
    // channel/chain request stalls a refreshed peer. Writes remain serialized;
    // authority, peer fencing, admission and epoch validation still apply.
    policy: request => ({ scheduling: request.kind === "p2pkh.provider-config.get" ? "parallel" : "serial", validateEpoch: true }),
    async execute(request, call) {
      const product = "woc";
      if (deps.admission && !deps.admission.available(product)) return deps.admission.blocked(call.requestId, product);
      switch (request.kind) {
        case "p2pkh.provider-config.get": return handleP2pkhProviderConfigGet(call.requestId, request);
        case "p2pkh.provider-config.update": return handleP2pkhProviderConfigUpdate(call.requestId, request);
        case "p2pkh.provider-config.reset": return handleP2pkhProviderConfigReset(call.requestId, request);
      }
    },
  });
  return { route, load: loadP2pkhSettingForOwner, reset: resetP2pkhSettingsRuntime, write: writeP2pkhSettingFile, getProviderConfig: handleP2pkhProviderConfigGet, updateProviderConfig: handleP2pkhProviderConfigUpdate, resetProviderConfig: handleP2pkhProviderConfigReset };
}
