import { purchaseDestinations } from "./purchaseDestination.js";
import type {
  CoordinatorBitfsBuyerWalletOperation, CoordinatorMsFileStateEvent, MsFileBitfsDemandSnapshot, MsFileCoordinatorControl, SqliteDomainClient,
} from "@keymaster/contracts";
import { createBitfsStorePort } from "./bitfsStorePort.js";
import { createBitfsStagingContent } from "./windowContent.js";
import { createLogger, isValidMsFileHashHex, traceDev } from "@keymaster/contracts";
import { hexToBytes } from "bitcoin-libp2p/identity";
import {
  createBitfsBuyer, createBitfsBuyerDownloadPlan, createBitfsSessionJournal,
  type BitfsBuyerFunding, type BitfsBuyerOptions, type BitfsBuyerSnapshot, type BitfsBuyerTransportEvent,
} from "keymaster-bitfs";
import type { MsFileP2pLaneOperation } from "../executorTransport.js";
import type { createBitfsWindowSettings } from "./windowService.js";
import type { MsFileContent } from "../msfileContent.js";
import { bitfsDownloadLockName, tryBitfsDownloadLock } from "./buyerDownloadLock.js";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";
import { readSchedulerTaskState, schedulerTaskFields } from "./schedulerHost/taskState.js";

const bitfsLog = createLogger("keymaster.bitfs");

type Offer = Extract<MsFileP2pLaneOperation, { type: "bitfs-webrtc-buyer-offer" }>;
type WireEvent = { type?: string; sessionId?: unknown; frame?: unknown; bytesIn?: unknown; reason?: unknown };

export interface BitfsBuyerWindowRuntimeOptions {
  coordinator: MsFileCoordinatorControl;
  service: Pick<ReturnType<typeof createBitfsWindowSettings>, "getSettingsSnapshot" | "getBitfsBuyerSettings">;
  content: MsFileContent;
  database: SqliteDomainClient;
  /** 当前钱包代次（OPFS 暂存按代次隔离）。 */
  publicKeyHex: () => string | undefined;
  lifecycle: AbortSignal;
  lane(operation: MsFileP2pLaneOperation, signal: AbortSignal): Promise<unknown>;
  /** StreamSeed 节点 Seed 到节目级请求的绑定；普通 BitFS 不提供。 */
  programStreamId?(seedHashHex: string): string | undefined;
}

/** 普通 BitFS 与 StreamSeed 节点购买共用的身份、钱包、资金和入库端口。 */
export function createBitfsBuyerWindowSupport(options: BitfsBuyerWindowRuntimeOptions) {
  const { coordinator, service, content, database, publicKeyHex: storagePublicKeyHex, lifecycle, lane } = options;
  const diskWiring = () => ({
    content,
    ownerPublicKeyHex: () => { try { return identity().owner; } catch { return undefined; } },
  });
  const storePort = createBitfsStorePort(database, storagePublicKeyHex, diskWiring(), () => identity().network);
  let identityKey: string | undefined;
  let generation = Date.now();
  const failures = new Map<string, NonNullable<MsFileBitfsDemandSnapshot["failure"]>>();

  function identity() {
    const value = coordinator.getBootstrapSnapshot();
    const key = value.activeKeyIdentity;
    if (value.vaultStatus !== "unlocked" || !key) throw new Error("MSFile 下载需要已解锁的钱包");
    const identity = `${value.runGeneration}:${key.bsvNetwork}:${key.publicKeyHex.toLowerCase()}`;
    if (identityKey !== identity) {
      identityKey = identity;
      failures.clear();
      generation = Math.max(Date.now(), generation + 1);
    }
    return { owner: key.publicKeyHex.toLowerCase(), network: key.bsvNetwork, generation };
  }

  async function wallet<T>(seed: string, signal: AbortSignal, operation: CoordinatorBitfsBuyerWalletOperation, programStreamIdHex?: string): Promise<T> {
    signal.throwIfAborted();
    traceDev("keymaster.bitfs.buyer-window", "wallet.start", () => ({
      seedHashHex: seed, operation: operation.type,
      sessionId: "sessionId" in operation ? operation.sessionId : undefined,
    }));
    try {
      const result = await coordinator.msfileControl({
        type: "bitfs.buyer.wallet", seedHashHex: seed,
        operation: programStreamIdHex === undefined && options.programStreamId?.(seed) === undefined
          ? operation : { ...operation, programStreamIdHex: programStreamIdHex ?? options.programStreamId?.(seed) },
      }, signal);
      signal.throwIfAborted();
      traceDev("keymaster.bitfs.buyer-window", "wallet.finish", () => ({
        seedHashHex: seed, operation: operation.type,
        sessionId: "sessionId" in operation ? operation.sessionId : undefined,
        status: result.status,
      }));
      if (result.status !== "ok") throw Object.assign(new Error("message" in result ? result.message : "BitFS 钱包操作失败"),
        { code: "code" in result ? result.code : undefined });
      return result.value as T;
    } catch (error) {
      traceDev("keymaster.bitfs.buyer-window", "wallet.failed", () => ({
        seedHashHex: seed, operation: operation.type,
        sessionId: "sessionId" in operation ? operation.sessionId : undefined,
        aborted: signal.aborted, error,
      }));
      throw error;
    }
  }

  const bytes = (value: Uint8Array): ArrayBuffer => Uint8Array.from(value).buffer;
  const buyerOptions: Omit<BitfsBuyerOptions, "publishDemand" | "withdrawDemand" | "commit" | "onStopped" | "onError"> = {
    identity, content: storePort, journal: storePort, lifecycle,
    settings: async () => ({ ...(await service.getBitfsBuyerSettings()) }),
    signer(seed, taskSignal) {
      const publicKey = hexToBytes(identity().owner);
      return {
        publicKey: () => publicKey.slice(),
        async sign(request, signal = taskSignal) {
          const signature = await wallet<ArrayBuffer>(seed, signal, {
            type: "sign", digest: bytes(request.digest), kind: request.wireKind,
            ...(request.purpose === "wire_message" && request.documentCBOR ? { document: bytes(request.documentCBOR) } : {}),
          });
          return new Uint8Array(signature);
        },
      };
    },
    funding(seed, signal): BitfsBuyerFunding {
      return {
        async prepareOpening(input) {
          return new Uint8Array(await wallet<ArrayBuffer>(seed, signal, {
            type: "prepare-opening", ...input, minerFeeRateSatoshisPerKilobyte: input.minerFeeRateSatoshisPerKilobyte.toString(),
          }));
        },
        async acceptOpeningResponse(input) {
          await wallet(seed, signal, { type: "accept-opening", sessionId: input.sessionId, response: bytes(input.rawKind3) });
        },
        async submitOrReconcileFunding(sessionId) {
          const result = await wallet<{ outcome: Awaited<ReturnType<BitfsBuyerFunding["submitOrReconcileFunding"]>>["outcome"]; kind4?: ArrayBuffer }>(
            seed, signal, { type: "fund-opening", sessionId });
          return { outcome: result.outcome, ...(result.kind4 ? { kind4: new Uint8Array(result.kind4) } : {}) };
        },
        submitOrReconcilePoolRecovery: sessionId => wallet(seed, signal, { type: "settle-close", sessionId }),
        async cancelUnfundedOpening(sessionId) { await wallet(seed, signal, { type: "cancel-opening", sessionId }); },
      };
    },
    tryLock(key) {
      const download = /^bitfs:download:([^:]+):(?:main|test):([^:]+)$/u.exec(key);
      return tryBitfsDownloadLock(download ? bitfsDownloadLockName(download[1]!, download[2]!) : key);
    },
    acceptOfferBeforePublishResult: true,
    arbitrationServices: async () => (await service.getSettingsSnapshot()).arbitrationServices,
    async blockHeight() {
      const snapshot = coordinator.getChainHeightSnapshot();
      traceDev("keymaster.bitfs.buyer-window", "blockHeight.read", () => ({
        network: identity().network, available: snapshot.available,
        snapshotNetwork: snapshot.network, height: snapshot.height,
      }));
      if (!snapshot.available || snapshot.network !== identity().network || snapshot.height === undefined) throw new Error("链高度尚未同步");
      return snapshot.height;
    },
    feeRate: () => BigInt(coordinator.getChainFeeSnapshots()[identity().network].effectiveSatoshisPerKb),
  };
  return { identity, wallet, buyerOptions, failures };
}

export function createBitfsBuyerWindowRuntime(options: BitfsBuyerWindowRuntimeOptions) {
  const { coordinator, service, content, database, publicKeyHex: storagePublicKeyHex, lifecycle, lane } = options;
  const support = createBitfsBuyerWindowSupport(options);
  const { identity, buyerOptions, failures } = support;
  const storePort = createBitfsStorePort(database, storagePublicKeyHex, {
    content,
    ownerPublicKeyHex: () => { try { return identity().owner; } catch { return undefined; } },
  }, () => identity().network);
  const journalSessions = createBitfsSessionJournal(storePort);
  // Buyer 为每个需求保留 settings，收到报价时才读取继承的价格。
  // 只让普通下载跟随同一会话的后续推送，StreamSeed 仍使用节目报价。
  let latestPrice: Pick<CoordinatorMsFileStateEvent, "runGeneration" | "buyerMaxFullBlockPriceSatoshis"> | undefined;
  const unsubscribe = coordinator.subscribeTopic("msfile.state", (event: CoordinatorMsFileStateEvent) => {
    latestPrice = { runGeneration: event.runGeneration, buyerMaxFullBlockPriceSatoshis: event.buyerMaxFullBlockPriceSatoshis };
  });
  lifecycle.addEventListener("abort", unsubscribe, { once: true });
  const destinations = purchaseDestinations(database);
  const starting = new Map<string, string | undefined>();
  const live = new Map<string, { signal: AbortSignal; app?: string }>();
  const mismatch = () => new Error("BitFS 任务属于其他发起方");
  async function checkTask(seed: string, id: string, app: string) {
    if (await destinations.forTask(identity().owner, seed, id) !== app) throw mismatch();
  }
  /**
   * 发布需求/开始采购前的系统仓命中判断：命中完整文件直接返回可用文件，
   * 不广播、不伪造新任务或付款记录。查询失败向上抛错，绝不误判为未命中。
   * 已有进行中任务时不短路，仍显示原任务进度（由正常流程处理）。
   */
  async function localHitSnapshot(seed: string): Promise<MsFileBitfsDemandSnapshot | undefined> {
    const local = await content.stat(seed, lifecycle);
    if (!local) return undefined;
    const tasks = await createBitfsPurchaseTasks(database, identity().owner, seed, () => identity().network).list();
    if (tasks.some(task => task.state === "active")) return undefined;
    return { seedHashHex: seed, requestMessageId: null, expiresAtMs: null, quotes: [], completedPurchase: { localFile: local } };
  }
  async function start(seed: string, app?: string, resume = false) {
    if (starting.has(seed)) throw new Error("BitFS 需求正在发布");
    starting.set(seed, app);
    try {
      failures.delete(seed);
      if (!resume) {
        const hit = await localHitSnapshot(seed);
        if (hit) return hit;
      }
      const snapshot = resume ? await buyer.resume(seed) : await buyer.download(seed, false);
      return await show(snapshot, undefined, app);
    } finally {
      starting.delete(seed);
    }
  }
  const buyer = createBitfsBuyer({
    ...buyerOptions,
    async settings() {
      const epoch = coordinator.getRunGeneration();
      const before = latestPrice;
      const initial = await buyerOptions.settings();
      return {
        ...initial,
        get maxFullBlockPriceSatoshis() {
          // 初始查询优先于订阅基线，查询期间到达的变更也不能遗漏。
          return latestPrice && latestPrice !== before && latestPrice.runGeneration === epoch
            ? latestPrice.buyerMaxFullBlockPriceSatoshis
            : initial.maxFullBlockPriceSatoshis;
        },
      };
    },
    async publishDemand(seedHashHex, signal, onPrepared) {
      // 此回调已经持有钱包的同 Seed 下载锁。补充询价沿用同一下载的归属。
      const previous = live.get(seedHashHex);
      let app = previous?.signal === signal ? previous.app : starting.get(seedHashHex);
      const active = (await createBitfsPurchaseTasks(database, identity().owner, seedHashHex, () => identity().network).list()).find(t => t.state === "active");
      if (active) {
        const original = await destinations.read(seedHashHex, active.demandId);
        if (app !== undefined && app !== original) throw mismatch();
        app = original;
      }
      signal.throwIfAborted();
      live.set(seedHashHex, { signal, app });
      signal.addEventListener("abort", () => {
        if (live.get(seedHashHex)?.signal === signal) live.delete(seedHashHex);
      }, { once: true });
      const result = await coordinator.msfileControl({ type: "bitfs.demand.publish", seedHashHex }, signal);
      if (result.status !== "ok") throw new Error("message" in result ? result.message : "发布 BitFS 需求失败");
      const demand = result.value as MsFileBitfsDemandSnapshot;
      if (!demand.requestMessageId || demand.expiresAtMs === null) throw new Error("BitFS 需求缺少编号或有效期");
      await destinations.bind(seedHashHex, demand.requestMessageId, app);
      onPrepared(demand.requestMessageId);
      return { requestMessageId: demand.requestMessageId, expiresAtMs: demand.expiresAtMs };
    },
    withdrawDemand: (seedHashHex, requestMessageId) =>
      coordinator.msfileControl({ type: "bitfs.demand.cancel", seedHashHex, requestMessageId }),
    async commit(verified, signal) {
      const { seedHashHex, sessionId, blockHashes, manifest } = verified;
      const details = () => ({ seedHashHex, sessionId, blockCount: blockHashes.length, fileSizeBytes: manifest.fileSizeBytes });
      traceDev("keymaster.bitfs.buyer-window", "store.start", details);
      // 购买方从原任务恢复：应用任务记应用公钥，钱包任务记任务所属钱包公钥。
      const app = await destinations.forTask(identity().owner, seedHashHex, sessionId);
      await content.commit({
        seedHashHex, seedBytes: verified.seedBytes,
        fileName: manifest.recommendedFilename, mediaType: manifest.mediaType ?? "application/octet-stream", signal,
        sourcePublicKeyHex: app ?? identity().owner,
        // 采购落桶：物理文件落 apps/<买方公钥>/，记录层文件名保持报价原文。
        directorySegments: ["apps", app ?? identity().owner],
        readBlock: (_index, hash) => verified.readBlock(hash),
      });
      traceDev("keymaster.bitfs.buyer-window", "store.finish", details);
      // 卖方索引维护由文件仓提交层变更通知统一驱动（系统仓与应用仓一致），此处不再单独发送。
    },
    onStopped: (seedHashHex, committed) => traceDev("keymaster.bitfs.buyer-window", "download.stopped", () => ({ seedHashHex, committed })),
    onError(seed, error) {
      traceDev("keymaster.bitfs.buyer-window", "download.failed", () => ({ seedHashHex: seed, error }));
      bitfsLog.contract("keymaster.bitfs:buyer.purchase.failed", () => ({ seedHashHex: seed, error }), { refs: { seedHashHex: seed } });
      const code = (error as { code?: string } | undefined)?.code;
      failures.set(seed, code === "insufficient-funds" || code === "funding-unknown" ? code : "purchase-interrupted");
      if (failures.size > 64) failures.delete(failures.keys().next().value!);
    },
  });

  async function readOther(seed: string, snapshot: BitfsBuyerSnapshot, taskId?: string, app?: string): Promise<MsFileBitfsDemandSnapshot> {
    if (!isValidMsFileHashHex(seed)) throw new Error("BitFS Seed Hash 无效");
    const current = identity();
    const locks = await navigator.locks?.query();
    const tasks = createBitfsPurchaseTasks(database, current.owner, seed, () => current.network);
    const rows = await tasks.list();
    const active = rows.find(task => task.state === "active" && (!taskId || task.taskId === taskId));
    let latest = taskId ? rows.find(task => task.taskId === taskId) : rows.at(-1);
    if (app && latest && await destinations.read(seed, latest.demandId) !== app) {
      if (taskId || latest.state === "active") throw mismatch();
      latest = undefined;
    }
    if (app && active) await checkTask(seed, active.taskId, app);
    const held = (!taskId || active !== undefined) && locks?.held?.some(lock => lock.name === bitfsDownloadLockName(current.owner, seed)) === true;
    // 下载运行时在任务结束后撤掉报价。完成状态来自持久任务和当前本地内容。
    if (!held && !active && latest?.state === "ended" && latest.endReason === "completed") {
      const localFile = await content.stat(seed, lifecycle);
      traceDev("keymaster.bitfs.buyer-window", "completion.read", () => ({
        seedHashHex: seed, taskId: latest.taskId, localStatus: localFile?.status ?? "absent",
      }));
      if (localFile) {
        return { ...snapshot, completedPurchase: { taskId: latest.taskId, localFile } };
      }
    }
    const partial = Boolean(!held && rows.some(task => task.state === "ended" && task.endReason !== "completed")
      && (await createBitfsStagingContent(database, storagePublicKeyHex, undefined, {
        content,
        ownerPublicKeyHex: () => { try { return identity().owner; } catch { return undefined; } },
      }).hasStaged(seed)));
    const purchase = active ? await journalSessions.get(active.sessionIds.at(-1) ?? active.taskId) : undefined;
    const progress = purchase && await journalSessions.getEvidence(purchase.sessionId, "purchase-manifest")
      ? await createBitfsBuyerDownloadPlan({ ownerPublicKeyHex: current.owner, seedHashHex: seed,
        taskId: active?.legacyPlan ? undefined : active?.taskId, fileSizeBytes: "0", recommendedFilename: seed, store: createBitfsStorePort(database, storagePublicKeyHex, {
          content,
          ownerPublicKeyHex: () => { try { return identity().owner; } catch { return undefined; } },
        }, () => identity().network) }).snapshot()
      : undefined;
    return {
      seedHashHex: seed, requestMessageId: null, expiresAtMs: null, quotes: [], currentMaxFullBlockPriceSatoshis: null,
      existingPurchaseSessionId: active?.taskId ?? null,
      taskId: active?.taskId ?? (held ? undefined : latest?.taskId),
      taskEndReason: !active && !held ? latest?.endReason : undefined,
      // 询价也会保存 intent。只有采购任务或已保存的内容才进入续下入口。
      downloadReadOnly: held, interrupted: !held && Boolean(active || partial),
      purchase: purchase && progress ? {
        sessionId: purchase.sessionId, phase: held ? "requesting-blocks" : "connection-closed",
        openingAmountSatoshis: null, verifiedBlockCount: progress.completedBlockCount,
        totalBlockCount: progress.totalBlockCount, message: held ? "正在下载" : "下载已中断，已保留本地记录",
      } : taskId && taskId !== snapshot.existingPurchaseSessionId ? undefined : snapshot.purchase,
    };
  }

  async function show(snapshot: BitfsBuyerSnapshot, requestedTaskId?: string, app?: string): Promise<MsFileBitfsDemandSnapshot> {
    if (app && snapshot.requestMessageId && !requestedTaskId && await destinations.read(snapshot.seedHashHex, snapshot.requestMessageId) !== app) throw mismatch();
    if (app && requestedTaskId) await checkTask(snapshot.seedHashHex, requestedTaskId, app);
    const result: MsFileBitfsDemandSnapshot = snapshot.requestMessageId && (!requestedTaskId || requestedTaskId === snapshot.existingPurchaseSessionId)
      ? snapshot : await readOther(snapshot.seedHashHex, snapshot, requestedTaskId, app);
    const current = identity();
    if (!requestedTaskId && result.requestMessageId && !result.existingPurchaseSessionId) {
      const previous = (await createBitfsPurchaseTasks(database, current.owner, snapshot.seedHashHex, () => current.network).list())
        .find(task => task.state === "active");
      if (previous) return { ...result, taskId: previous.taskId };
    }
    const taskId = result.taskId ?? result.existingPurchaseSessionId ?? result.completedPurchase?.taskId;
    if (!taskId) return result;
    traceDev("keymaster.bitfs.buyer-window", "scheduler.read.start", () => ({
      seedHashHex: result.seedHashHex, taskId, network: current.network,
    }));
    const saved = await readSchedulerTaskState({ database, ownerPublicKeyHex: current.owner, network: current.network, taskId })
      .catch(error => {
        traceDev("keymaster.bitfs.buyer-window", "scheduler.read.failed", () => ({
          seedHashHex: result.seedHashHex, taskId, network: current.network, error,
        }));
        throw error;
      });
    if (!saved) return { ...result, taskId };
    traceDev("keymaster.bitfs.buyer-window", "scheduler.read.finish", () => ({
      seedHashHex: result.seedHashHex, taskId, revision: saved.revision,
      execution: saved.intent, pools: Object.keys(saved.pools).length,
      requests: Object.keys(saved.requests).length, failure: saved.failure,
    }));
    return { ...result, taskId, funds: schedulerTaskFields(saved).schedulerState?.funds, ...(saved.failure ? { failure: "insufficient-funds" } : {}) };
  }

  return {
    checkTask,
    readPlaybackRange: buyer.readPlaybackRange,
    setDownloadPrice: buyer.setDownloadPrice,
    async registerOffer(offer: Offer): Promise<AbortSignal | undefined> {
      // Coordinator 可能先送达报价、后返回发布结果。自动采购前也要先落盘。
      const current = live.get(offer.seedHashHex);
      if (!current || current.signal.aborted) return undefined;
      await destinations.bind(offer.seedHashHex, offer.requestMessageId, current.app);
      if (current.signal.aborted || live.get(offer.seedHashHex)?.signal !== current.signal) return undefined;
      return buyer.registerOffer({
        ...offer,
        async send(frame, signal) { await lane({ type: "bitfs-seller-send", sessionId: offer.sessionId, frame }, signal); },
        async close() { await lane({ type: "bitfs-seller-close", sessionId: offer.sessionId, reason: "buyer_stopped" }, lifecycle); },
      });
    },
    onTransportEvent(raw: unknown): Promise<boolean> {
      const input = raw as WireEvent;
      if (typeof input.sessionId !== "string") return Promise.resolve(false);
      const { sessionId } = input;
      traceDev("keymaster.bitfs.buyer-window", "transport.event.start", () => ({
        sessionId, inputType: input.type,
        frameBytes: input.frame instanceof Uint8Array ? input.frame.byteLength : undefined,
        bytesIn: input.bytesIn, reason: input.reason,
      }));
      let event: BitfsBuyerTransportEvent;
      if (input.type === "bitfs-webrtc-frame" && input.frame instanceof Uint8Array) {
        event = { type: "frame", sessionId, frame: input.frame };
      } else if (input.type === "bitfs-webrtc-meter" && typeof input.bytesIn === "number") {
        event = { type: "progress", sessionId, bytesIn: input.bytesIn };
      } else if (input.type === "bitfs-webrtc-session-closed") {
        traceDev("keymaster.bitfs.buyer-window", "transport.closed", () => ({ sessionId,
          reason: typeof input.reason === "string" ? input.reason : undefined }));
        event = { type: "closed", sessionId };
      } else {
        return Promise.resolve(false);
      }
      return buyer.onTransportEvent(event).then(accepted => {
        traceDev("keymaster.bitfs.buyer-window", "transport.event.finish", () => ({
          sessionId, eventType: event.type, accepted,
        }));
        return accepted;
      }).catch(error => {
        traceDev("keymaster.bitfs.buyer-window", "transport.event.failed", () => ({
          sessionId, eventType: event.type, error,
        }));
        throw error;
      });
    },
    publishBitfsDemand: (seed: string, app?: string) => start(seed, app),
    resumeBitfsDownload: (seed: string) => start(seed, undefined, true),
    deleteBitfsDownload: buyer.deleteDownload,
    getBitfsDemand: async (seed: string, taskId?: string, app?: string) => {
      const observed = await buyer.getDownload(seed);
      const snapshot = await show(observed, taskId, app);
      const failure = !taskId || taskId === observed.existingPurchaseSessionId ? failures.get(seed) : undefined;
      return failure ? { ...snapshot, failure } : snapshot;
    },
    startBitfsPurchase: async (seed: string, sessionId: string, max?: string, requireNew?: boolean, app?: string) => {
      if (app && live.get(seed)?.app !== app) throw mismatch();
      const hit = await localHitSnapshot(seed);
      if (hit) return hit;
      return show(await buyer.startPurchase(seed, sessionId, max, requireNew), undefined, app);
    },
    cancelBitfsDemand: buyer.withdrawDemand,
    cancelBitfsPurchase: async (seed: string) => show(await buyer.stop(seed)),
    stop: buyer.close,
  };
}

export type BitfsBuyerWindowRuntime = ReturnType<typeof createBitfsBuyerWindowRuntime>;