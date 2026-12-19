import { createFeePolicyRoute } from "./internal/feePolicy.js";
import { assemblePlugin, bindApi } from "webloom-framework";
import contract from "./public/worker.js";
import { CHAIN_HEIGHT_READER_CAPABILITY, bindWalletIdentity, emptyChainHeightSnapshot, traceDev, WOC_CAPABILITY, WOC_WORKER_BROADCAST_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY, type BsvNetwork, type ChainHeightReader, type ChainHeightSnapshot, type WocQueueSnapshot, type WorkerTaskRegistrar } from "@keymaster/contracts";
import type { MessageBus } from "webloom-framework";
import { createWocService } from "./coordinator.js";
import { createWorkerWocViews } from "./workerWocViews.js";
import { createChainFeeRuntime } from "./chainFeeRuntime.js";
import { createChainHeightTask } from "./chainHeightTask.js";

export interface WocWorkerPorts {
  tasks: WorkerTaskRegistrar;
  feePolicy: Parameters<typeof createFeePolicyRoute>[0];
  settings(): Readonly<Record<string, unknown>> | undefined;
  /** 当前钱包网络；缺省值查询显式传递。setup 可能早于钱包就绪，首次需要缺省时才调用。 */
  network(): BsvNetwork;
  queueChanged(snapshot: WocQueueSnapshot): void;
  publishHeight(snapshot: ChainHeightSnapshot): void;
  feePolicies(): import("@keymaster/contracts").ChainFeePolicies;
  publishFees(snapshots: import("@keymaster/contracts").ChainFeeSnapshots): void;
}

/** 每次 setup 创建独立服务；链高度投影由 WOC 所有，Host 只转发事件。 */
export function createWocWorkerRuntime(ports: WocWorkerPorts) {
  const fees = createChainFeeRuntime({ policies: ports.feePolicies, publish: ports.publishFees });
  // 初始高度未知：setup 可能早于钱包就绪，没有网络时不得猜测 main；
  // 首次读取时按显式网络生成空快照（available=false，仅占位）。
  let height: ChainHeightSnapshot | undefined;
  const snapshot = () => (height ? { ...height } : emptyChainHeightSnapshot(ports.network()));
  const listeners = new Set<Parameters<ChainHeightReader["subscribe"]>[0]>();
  const notify = (listener: Parameters<ChainHeightReader["subscribe"]>[0]) => {
    try { listener(snapshot()); }
    catch (error) { traceDev("keymaster.chain.height", "observer.failed", () => ({ error })); }
  };
  const chainHeight = {
    get: snapshot,
    subscribe(listener) {
      listeners.add(listener);
      notify(listener);
      return () => { listeners.delete(listener); };
    },
  } satisfies ChainHeightReader;
  function createService(messageBus: MessageBus) {
    const service = createWocService({ messageBus, network: () => ports.network() });
    const config = ports.settings() as { requestsPerSecond?: unknown } | undefined;
    if (config) {
      const next: Partial<import("@keymaster/contracts").WocConfig> = {};
      if (typeof config.requestsPerSecond === "number") next.requestsPerSecond = config.requestsPerSecond;
      if (Object.keys(next).length) service.updateConfig(next);
    }
    return service;
  }
  function heightTask(network: () => BsvNetwork, readTip: Parameters<typeof createChainHeightTask>[0]["readTip"]) {
    return createChainHeightTask({
      network, readTip, snapshot,
      commit(next, changed) {
        height = next;
        if (!changed) return;
        ports.publishHeight(snapshot());
        for (const listener of [...listeners]) {
          if (listeners.has(listener)) notify(listener);
        }
      },
    });
  }
  const plugin = assemblePlugin(contract, "shared-worker", async context => {
    const service = createService(context.messageBus);
    context.onDispose(() => service.dispose());
    const removeQueueListener = service.onQueueChange(ports.queueChanged);
    context.scope.onRevoke(removeQueueListener);
    context.onDispose(removeQueueListener);
    const wallet = bindWalletIdentity(context.capability(VAULT_WALLET_STATE_CAPABILITY).bind(context.consumer, context.scope), context.scope.signal);
    const views = createWorkerWocViews(service, wallet);
    context.scope.onRevoke(views.dispose);

    const currentNetwork = () => { wallet.assertActive(); return wallet.identity.bsvNetwork; };
    const task = heightTask(currentNetwork, (network, signal) => service.getChainTip(network, { priority: "background", signal }));
    const feeTask = fees.task(currentNetwork, (_network, signal) => views.query.getFeeRecommendation({ priority: "background", signal }));
    const feeRegistration = await ports.tasks.register(feeTask, () => context.scope.assertActive());
    context.scope.onRevoke(feeRegistration.revoke);
    context.onDispose(feeRegistration.dispose);
    const registration = await ports.tasks.register(task, () => context.scope.assertActive());
    context.scope.onRevoke(registration.revoke);
    context.onDispose(registration.dispose);
    return [
      bindApi(CHAIN_HEIGHT_READER_CAPABILITY, {
        get: () => { context.scope.assertActive(); return snapshot(); },
        async readFreshTip(signal: AbortSignal) {
          const tip = await service.getChainTip(currentNetwork(), { priority: "interactive", signal });
          wallet.assertActive();
          return tip;
        },
        subscribe(listener) {
          context.scope.assertActive();
          const off = chainHeight.subscribe(listener);
          const detach = context.scope.onRevoke(off);
          return () => { detach(); off(); };
        },
      }),
      bindApi(WOC_CAPABILITY, views.query),
      bindApi(WOC_WORKER_BROADCAST_CAPABILITY, views.broadcast),
    ];
  });
  const feePolicyRoute = createFeePolicyRoute(ports.feePolicy, fees.changed);
  return { plugin, feePolicyRoute, snapshot, chainHeight, fees, createService, heightTask, resetHeight: () => { height = emptyChainHeightSnapshot(ports.network()); } };
}
