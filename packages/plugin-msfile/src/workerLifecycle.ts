import { syncVolumePricing } from "./volumePricing.js";
import { syncVolumeCollector, type CollectorVolumeRecord } from "./volumeCollector.js";
import { createMsFileVolumes } from "./storage/msFileVolumes.js";
import type { ConnectionProvider } from "./storage/rowStore.js";
import { emitMsFileVolumeChange } from "./bitfs/volumeChanges.js";
import { createMsFileWorkerService } from "./msfileWorkerService.js";
import type { MsFileServiceImpl } from "./msfileService.js";

export interface MsFileWorkerStores {
  ownerPublicKeyHex: string;
  /** msfile 插件库连接（由 Worker 装配经 Runtime 绑定）。 */
  database: ConnectionProvider;
  /** Settings 统一读写入口。按需解析：setup 时作用域可能未就绪。 */
  settingsService: () => import("@keymaster/contracts").SettingsService;
}

export interface MsFileWorkerLifecyclePorts {
  /** 当前钱包网络；缺省值查询显式传递。Host 必须提供，禁止默认。 */
  network(): "main" | "test";
  arbitrationServices?(): readonly import("@keymaster/contracts").MsFileArbitrationService[];
  assertAvailable(): void;
  session(): { unlocked: boolean; owner?: string; epoch: string };
  configureSeller: NonNullable<Parameters<typeof createMsFileWorkerService>[0]["onSellerSettingsChanged"]> extends (...args: infer A) => unknown
  ? (service: MsFileServiceImpl, owner: string, settings: A[0]) => Promise<import("@keymaster/contracts").MsFileSellerRuntimeStatus> : never;
  changed(): void;
  revokeOperations(): void;
  /** 解锁后立即恢复持久队列，随本次实例撤销。 */
  startCollector(signal: AbortSignal): void;
  /** 全仓采集通知（Worker 侧直达采集服务）。 */
  collectorNotify?(record: CollectorVolumeRecord): Promise<void>;
}

/** single-flight 与候选实例隔离属于 MSFile；Host 不持有 service/stores。 */
export function createMsFileWorkerLifecycle(ports: MsFileWorkerLifecyclePorts) {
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
      const files: ReturnType<typeof createMsFileVolumes> = createMsFileVolumes(lifetime.signal, crypto.randomUUID(), boundStores.database, async change => {
        emitMsFileVolumeChange(change);
        await syncVolumePricing(change, lifetime.signal,
          hash => candidate ? candidate.resetSellerFilePrice(hash) : Promise.resolve());
        if (ports.collectorNotify) {
          await syncVolumeCollector(files.volume, change, ports.collectorNotify);
        }
      });
      try {
        candidate = await createMsFileWorkerService({
          volumes: files, arbitrationServices: ports.arbitrationServices?.(),
          stores: { ...boundStores, network: ports.network() }, assertFresh,
          onSellerSettingsChanged: settings => ports.configureSeller(candidate!, owner, settings), notifyStateChange: ports.changed,
        });
        assertFresh();
        mounted = { lifetime, volumes: files };
        stores = boundStores;
        service = candidate;
        try {
          ports.startCollector(lifetime.signal);
        } catch (error) {
          console.error("MSFile collector startup failed", error);
        }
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
  return { volumes, disposeInstance, startSeller, ensure, revoke, dispose, service: () => service, stores: () => stores };
}
