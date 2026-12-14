import { createMsFileVolumes } from "@keymaster/runtime/msfile-volumes";
import type { WindowP2pExecutorBridge } from "@keymaster/contracts/window-p2p";
import { createWindowP2pMsFileTransport } from "./executorTransport.js";
import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import { createMsFileWorkerService } from "./msfileWorkerService.js";
import type { MsFileServiceImpl } from "./msfileService.js";

export interface MsFileWorkerStores {
  ownerPublicKeyHex: string;
  settings: BorrowedModuleFileStore;
  appSettings: BorrowedModuleFileStore;
  /** Settings 统一读写入口。按需解析：setup 时作用域可能未就绪。 */
  settingsService: () => import("@keymaster/contracts").SettingsService;
}

export interface MsFileWorkerLifecyclePorts {
  /** 当前钱包网络；缺省值查询显式传递。Host 必须提供，禁止默认。 */
  network(): "main" | "test";
  arbitrationServices?(): readonly import("@keymaster/contracts").MsFileArbitrationService[];
  assertAvailable(): void;
  session(): { unlocked: boolean; owner?: string; epoch: string };
  fixtureTransport?(): Parameters<typeof createMsFileWorkerService>[0]["transport"] | undefined;
  configureSeller: NonNullable<Parameters<typeof createMsFileWorkerService>[0]["onSellerSettingsChanged"]> extends (...args: infer A) => unknown
  ? (service: MsFileServiceImpl, owner: string, settings: A[0]) => Promise<import("@keymaster/contracts").MsFileSellerRuntimeStatus> : never;
  changed(): void;
  revokeOperations(): void;
}

/** single-flight 与候选实例隔离属于 MSFile；Host 不持有 service/stores。 */
export function createMsFileWorkerLifecycle(ports: MsFileWorkerLifecyclePorts) {
  let bridge: (() => WindowP2pExecutorBridge | undefined) | undefined;
  function bindBridge(value: () => WindowP2pExecutorBridge | undefined) { bridge = value; return () => { if (bridge === value) bridge = undefined; }; }
  function executor(...args: Parameters<WindowP2pExecutorBridge["request"]>) { const current = bridge?.(); if (!current) throw new Error("MSFile Worker bridge is unavailable"); return current.request(...args); }
  let service: MsFileServiceImpl | undefined;
  let stores: MsFileWorkerStores | undefined;
  let starting: Promise<MsFileServiceImpl> | undefined;
  let generation = 0;
  let mounted: { lifetime: AbortController; volumes: ReturnType<typeof createMsFileVolumes> } | undefined;
  function volumes() {
    if (!mounted) throw new Error("MSFile volumes unavailable");
    return mounted.volumes;
  }
  function revoke() {
    generation += 1;
    mounted?.lifetime.abort();
    mounted = undefined;
    ports.revokeOperations();
    const old = service;
    service = undefined;
    stores = undefined;
    old?.dispose();
  }
  async function dispose() {
    const pending = starting;
    revoke();
    await pending?.catch(() => undefined);
  }
  async function disposeInstance(candidate: MsFileServiceImpl) {
    // Host 的晚到 disposal 只能处理自己创建的服务，不能撤销新实例。
    if (service === candidate) await dispose();
    else candidate.dispose();
  }
  async function ensure(boundStores?: MsFileWorkerStores, assertActive: () => void = () => undefined) {
    ports.assertAvailable();
    assertActive();
    if (service) return service;
    if (starting) {
      const candidate = await starting;
      assertActive();
      ports.assertAvailable();
      if (service !== candidate) throw new Error("MSFile runtime startup was superseded");
      return candidate;
    }
    const identity = ports.session();
    const owner = identity.owner?.trim().toLowerCase();
    if (!owner || !identity.unlocked || !boundStores || boundStores.ownerPublicKeyHex !== owner) throw new Error("MSFile requires current owner storage");
    const token = generation;
    const assertFresh = () => {
      assertActive(); ports.assertAvailable();
      const now = ports.session();
      if (token !== generation || !now.unlocked || now.owner?.trim().toLowerCase() !== owner || now.epoch !== identity.epoch) throw new Error("MSFile runtime startup was superseded");
    };
    const pending = (async () => {
      let candidate: MsFileServiceImpl | undefined;
      const lifetime = new AbortController();
      const files = createMsFileVolumes(lifetime.signal, crypto.randomUUID());
      try {
        candidate = await createMsFileWorkerService({
          volumes: files, arbitrationServices: ports.arbitrationServices?.(),
          stores: { ...boundStores, network: ports.network() }, transport: ports.fixtureTransport?.() ?? createWindowP2pMsFileTransport({ get available() { return bridge?.()?.available ?? false; }, request: executor }), assertFresh,
          onSellerSettingsChanged: settings => ports.configureSeller(candidate!, owner, settings), notifyStateChange: ports.changed,
        });
        assertFresh();
        mounted = { lifetime, volumes: files };
        stores = boundStores;
        service = candidate;
        ports.changed();
        return candidate;
      } catch (error) {
        if (service === candidate) { service = undefined; stores = undefined; }
        lifetime.abort();
        candidate?.dispose();
        throw error;
      }
    })();
    starting = pending;
    try { return await pending; } finally { if (starting === pending) starting = undefined; }
  }
  async function startSeller(instance: MsFileServiceImpl, owner: string, signal: AbortSignal) {
    const settings = await instance.loadSellerSettings();
    signal.throwIfAborted();
    const status = await ports.configureSeller(instance, owner, settings);
    signal.throwIfAborted();
    instance.setSellerRuntimeStatus(status);
  }
  return { volumes, disposeInstance, bindBridge, executor, startSeller, ensure, revoke, dispose, service: () => service, stores: () => stores };
}
