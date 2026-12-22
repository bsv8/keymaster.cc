import { purchaseDestinations } from "./purchaseDestination.js";
import type { MsFileCoordinatorControl, MsFileStreamSeedProgramSnapshot } from "@keymaster/contracts";
import { hexToBytes } from "bitcoin-libp2p/identity";
import { newSessionID } from "bsv8-channel-protocol";
import {
  createBitfsBuyer,
  type BitfsBuyer, type BitfsBuyerTransportEvent, type BitfsVerifiedDownload,
} from "keymaster-bitfs";
import {
  CONTROL_ERROR_CODES, bytesToHex, decodeControl, newChannelPublicKey,
  type ControlSigner,
} from "streamseed";
import type { MsFileP2pLaneOperation } from "../executorTransport.js";
import { createBitfsBuyerWindowSupport, type BitfsBuyerWindowRuntimeOptions } from "./buyerWindowRuntime.js";
import { createBitfsPurchaseTasks } from "./purchaseTasks.js";
import { createStreamSeedPurchase, StreamSeedPurchaseError, type StreamSeedVerifiedQuote } from "./streamSeedPurchase.js";
import { createStreamSeedStore, type StreamSeedStore } from "./streamSeedStore.js";
import { dbConflict, isDbConflict } from "../storage/rowStore.js";

type ControlOffer = Extract<MsFileP2pLaneOperation, { type: "streamseed-control-buyer-offer" }>;
type WireEvent = { type?: string; sessionId?: unknown; frame?: unknown; bytesIn?: unknown; reason?: unknown; remotePublicKeyHex?: unknown };

function quoteMetaFromRow(row: Record<string, unknown>): PersistedQuoteMeta {
  return {
    streamIdHex: String(row.stream_id),
    sellerPublicKeyHex: String(row.seller_public_key_hex),
    demandIdHex: String(row.demand_id_hex),
    demandDigestHex: String(row.demand_digest_hex),
    expiresAtMs: String(row.expires_at_ms),
    blockPriceSatoshis: String(row.block_price_satoshis),
    hasEnd: Number(row.has_end) !== 0,
    endNodeId: String(row.end_node_id),
    endNodeSeedHashHex: String(row.end_node_seed_hash_hex),
    quoteDigestHex: String(row.quote_digest_hex),
  };
}

interface PersistedQuoteMeta {
  streamIdHex: string;
  sellerPublicKeyHex: string;
  demandIdHex: string;
  demandDigestHex: string;
  expiresAtMs: string;
  blockPriceSatoshis: string;
  hasEnd: boolean;
  endNodeId: string;
  endNodeSeedHashHex: string;
  quoteDigestHex: string;
}

interface NodeTask {
  streamIdHex: string;
  sellerPublicKeyHex: string;
  nodeId: string;
  nodeSeedHashHex: string;
  requestIdHex?: string;
  outboxIdHex?: string;
  requestBytes?: Uint8Array;
  quoteDigestHex?: string;
  sessionId?: string;
  buyer?: BitfsBuyer;
  buyerFinished?: Promise<void>;
  status: "queued" | "preparing" | "active" | "settling" | "stopping" | "completed" | "failed";
  restored?: boolean;
  retryAtMs?: number;
}

interface ProgramState {
  streamIdHex: string;
  snapshot: MsFileStreamSeedProgramSnapshot;
  purchase: ReturnType<typeof createStreamSeedPurchase>;
  quotes: Map<string, StreamSeedVerifiedQuote>;
  expiredSellers: Set<string>;
  controls: Map<string, string>;
  tasks: Map<string, NodeTask>;
  pending: Array<{ nodeId: string; nodeSeedHashHex: string; sellerPublicKeyHex: string }>;
  stopped: boolean;
  stopping?: Promise<void>;
  tail: Promise<void>;
  pumping: boolean;
}

const HASH = /^[0-9a-f]{64}$/u;
const PUBLIC_KEY = /^(02|03)[0-9a-f]{64}$/u;
const NODE_ID = /^(0|[1-9][0-9]*)$/u;
const UINT64_MAX = 0xffffffffffffffffn;
const RETRY_DELAY_MS = 5_000;

/** StreamSeed 节目级买方编排；每个节点仍由现有 BitFS buyer 负责资金和入库。 */
export function createStreamSeedBuyerWindowRuntime(options: BitfsBuyerWindowRuntimeOptions) {
  const { coordinator, database, lifecycle, lane } = options;
  const support = createBitfsBuyerWindowSupport(options);
  const store = createStreamSeedStore({ content: options.content, database });
  const programs = new Map<string, ProgramState>();
  const pendingFollows = new Map<string, Promise<MsFileStreamSeedProgramSnapshot>>();
  const controlDemands = new Map<string, string>();
  const seedPrograms = new Map<string, string>();
  const sessionTasks = new Map<string, { program: ProgramState; task: NodeTask }>();
  let closed = false;

  function assertOpen(): void {
    lifecycle.throwIfAborted();
    if (closed) throw new Error("StreamSeed buyer runtime is closed");
    support.identity();
  }

  async function control<T>(input: Parameters<MsFileCoordinatorControl["msfileControl"]>[0], signal?: AbortSignal): Promise<T> {
    const result = await coordinator.msfileControl(input, signal);
    if (result.status !== "ok") throw Object.assign(new Error("message" in result ? result.message : "StreamSeed 控制操作失败"),
      { code: "code" in result ? result.code : undefined });
    return result.value as T;
  }

  function serial(program: ProgramState, work: () => Promise<void>, allowClosed = false): Promise<void> {
    const run = program.tail.then(async () => {
      if (!allowClosed) assertOpen();
      await work();
    });
    program.tail = run.catch(() => undefined);
    return run;
  }

  function decodeMessageIdHex(messageId: string): string {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(messageId)) throw new Error("StreamSeed Hash message_id 不是 43 字符 base64url");
    const binary = atob(messageId.replace(/-/gu, "+").replace(/_/gu, "/") + "=");
    const bytes = new Uint8Array(32);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytesToHex(bytes);
  }

  function createProgram(snapshot: MsFileStreamSeedProgramSnapshot): ProgramState {
    const streamIdHex = assertHash(snapshot.streamIdHex);
    if (!snapshot.requestMessageId || !snapshot.demandIdHex || !snapshot.demandDigestHex || snapshot.expiresAtMs === null) {
      throw new Error("StreamSeed 节目级 Hash 需求不完整");
    }
    if (decodeMessageIdHex(snapshot.requestMessageId) !== snapshot.demandIdHex) throw new Error("StreamSeed message_id 与 raw demandIdHex 不一致");
    const signer: ControlSigner = {
      publicKey: () => newChannelPublicKey(hexToBytes(support.identity().owner)),
      async signDigest(digest, signal) {
        const signature = await control<ArrayBuffer>({ type: "streamseed.control.sign", streamIdHex, digest: digest.slice().buffer }, signal);
        return new Uint8Array(signature);
      },
    };
    return {
      streamIdHex,
      snapshot,
      purchase: createStreamSeedPurchase({
        buyerPublicKeyHex: support.identity().owner,
        store,
        controlSigner: signer,
        nowMs: Date.now,
      }),
      quotes: new Map(),
      expiredSellers: new Set(),
      controls: new Map(),
      tasks: new Map(),
      pending: [],
      stopped: false,
      tail: Promise.resolve(),
      pumping: false,
    };
  }

  async function saveQuote(program: ProgramState, quote: StreamSeedVerifiedQuote): Promise<void> {
    const seller = bytesToHex(quote.body.sellerPublicKey);
    const meta: PersistedQuoteMeta = {
      streamIdHex: program.streamIdHex,
      sellerPublicKeyHex: seller,
      demandIdHex: bytesToHex(quote.body.demandId),
      demandDigestHex: program.snapshot.demandDigestHex!,
      expiresAtMs: quote.body.expiresAtMs.toString(10),
      blockPriceSatoshis: quote.body.fullBlockPriceSatoshis.toString(10),
      hasEnd: quote.body.hasEnd,
      endNodeId: quote.body.endNodeId.toString(10),
      endNodeSeedHashHex: bytesToHex(quote.body.endNodeSeedHash),
      quoteDigestHex: quote.quoteDigestHex,
    };
    const quoteKey: [string, string, string] = [program.streamIdHex, seller, quote.quoteDigestHex];
    const readQuote = async () => {
      const rows = await database.query("bitfs", "bitfs.getStreamProgramQuote", quoteKey);
      const row = rows[0];
      return row === undefined ? undefined : {
        meta: quoteMetaFromRow(row),
        bytes: row.bytes as Uint8Array,
      };
    };
    const prior = await readQuote();
    if (prior && !sameBytes(prior.bytes, quote.bytes)) throw new Error("同一 StreamSeed 卖方报价路径已绑定不同 exact bytes");
    if (prior && JSON.stringify(prior.meta) !== JSON.stringify(meta)) throw new Error("StreamSeed ProgramQuote 元数据与 exact bytes 不一致");
    if (!prior) {
      try {
        await database.transact("bitfs", [{
          statementId: "bitfs.upsertStreamProgramQuote",
          params: [quoteKey[0], quoteKey[1], quoteKey[2], 1,
            meta.demandIdHex, meta.demandDigestHex, meta.expiresAtMs, meta.blockPriceSatoshis,
            meta.hasEnd ? 1 : 0, meta.endNodeId, meta.endNodeSeedHashHex, quote.bytes.slice(), 1],
          expectChanges: 1,
        }]);
      } catch (error) { if (!isDbConflict(error)) throw error; }
    }
    const committed = await readQuote();
    if (!committed || !sameBytes(committed.bytes, quote.bytes)) throw new Error("StreamSeed ProgramQuote exact bytes 持久化校验失败");
  }

  async function restoreQuotes(program: ProgramState): Promise<void> {
    const settings = await options.service.getBitfsBuyerSettings();
    const quoteRows = await database.query("bitfs", "bitfs.listStreamProgramQuotes", [program.streamIdHex]);
    const rows = quoteRows.map((row) => ({ meta: quoteMetaFromRow(row) as unknown, bytes: row.bytes as Uint8Array }));
    for (const row of rows) {
      const meta = parseQuoteMeta(row.meta);
      if (meta.streamIdHex !== program.streamIdHex || meta.demandIdHex !== program.snapshot.demandIdHex
        || meta.demandDigestHex !== program.snapshot.demandDigestHex) continue;
      let quote: StreamSeedVerifiedQuote;
      try {
        quote = await program.purchase.acceptProgramQuote({
          frame: row.bytes,
          remotePublicKeyHex: meta.sellerPublicKeyHex,
          programSeedHashHex: program.streamIdHex,
          demandIdHex: meta.demandIdHex,
          demandDigestHex: meta.demandDigestHex,
          maxFullBlockPriceSatoshis: BigInt(settings.maxFullBlockPriceSatoshis),
        });
      } catch (error) {
        if (error instanceof StreamSeedPurchaseError && error.code === CONTROL_ERROR_CODES.QUOTE_EXPIRED) {
          program.expiredSellers.add(meta.sellerPublicKeyHex);
          continue;
        }
        if (error instanceof StreamSeedPurchaseError && error.code === CONTROL_ERROR_CODES.PRICE_MISMATCH) continue;
        throw error;
      }
      if (quote.quoteDigestHex !== meta.quoteDigestHex || quote.body.expiresAtMs.toString(10) !== meta.expiresAtMs
        || quote.body.fullBlockPriceSatoshis.toString(10) !== meta.blockPriceSatoshis || quote.body.hasEnd !== meta.hasEnd
        || quote.body.endNodeId.toString(10) !== meta.endNodeId || bytesToHex(quote.body.endNodeSeedHash) !== meta.endNodeSeedHashHex) {
        throw new Error("StreamSeed ProgramQuote 恢复元数据与验签正文不一致");
      }
      program.quotes.set(meta.sellerPublicKeyHex, quote);
      program.expiredSellers.delete(meta.sellerPublicKeyHex);
    }
  }

  async function restoreNodeRequests(program: ProgramState): Promise<void> {
    for (const record of await store.listControlOutbox()) {
      if (record.kind !== 2 || record.streamIdHex !== program.streamIdHex || record.demandIdHex !== program.snapshot.demandIdHex
        || !record.nodeId || !record.nodeSeedHashHex || !record.peerPublicKeyHex || !record.requestIdHex || record.state === "confirmed") continue;
      const key = taskKey(record.nodeId, record.nodeSeedHashHex, record.peerPublicKeyHex);
      if (program.tasks.has(key)) continue;
      const restored = await store.restoreControlOutbound(record.idHex);
      if (!restored) throw new Error("StreamSeed NodeRequest outbox exact bytes 丢失");
      const task: NodeTask = {
        streamIdHex: program.streamIdHex,
        sellerPublicKeyHex: record.peerPublicKeyHex,
        nodeId: record.nodeId,
        nodeSeedHashHex: record.nodeSeedHashHex,
        requestIdHex: record.requestIdHex,
        outboxIdHex: record.idHex,
        requestBytes: restored.message.bytes,
        quoteDigestHex: record.quoteDigestHex,
        sessionId: `streamseed-${record.requestIdHex}`,
        status: "queued",
        restored: true,
      };
      addTask(program, task);
    }
  }

  async function followProgram(streamIdHex: string, enabled: boolean): Promise<MsFileStreamSeedProgramSnapshot> {
    const pending = pendingFollows.get(streamIdHex);
    if (pending) {
      if (enabled) return pending;
      await pending.catch(() => undefined);
    }
    const operation = applyFollow(streamIdHex, enabled);
    if (enabled) pendingFollows.set(streamIdHex, operation);
    try {
      return await operation;
    } finally {
      if (pendingFollows.get(streamIdHex) === operation) pendingFollows.delete(streamIdHex);
    }
  }

  async function applyFollow(streamIdHex: string, enabled: boolean): Promise<MsFileStreamSeedProgramSnapshot> {
    assertOpen();
    const snapshot = await control<MsFileStreamSeedProgramSnapshot>({ type: "streamseed.program.follow", streamIdHex, enabled });
    if (!enabled) {
      await stopFollow(streamIdHex);
      return snapshot;
    }
    let program = programs.get(streamIdHex);
    if (!program) {
      program = createProgram(snapshot);
      programs.set(streamIdHex, program);
      await serial(program, async () => {
        await restoreQuotes(program!);
        await restoreNodeRequests(program!);
      });
    } else {
      const demandChanged = program.snapshot.requestMessageId !== snapshot.requestMessageId
        || program.snapshot.demandDigestHex !== snapshot.demandDigestHex;
      program.snapshot = snapshot;
      await serial(program, async () => {
        program!.stopped = false;
        if (demandChanged) {
          program!.quotes.clear();
          program!.expiredSellers.clear();
          for (const task of program!.tasks.values()) {
            if (task.status !== "queued") continue;
            if (task.sessionId) sessionTasks.delete(task.sessionId);
            task.requestIdHex = undefined;
            task.outboxIdHex = undefined;
            task.requestBytes = undefined;
            task.quoteDigestHex = undefined;
            task.sessionId = undefined;
            task.status = "queued";
            task.retryAtMs = 0;
          }
        }
        await restoreQuotes(program!);
        await restoreNodeRequests(program!);
      });
    }
    await ensureProgramObjects(program);
    void pump(program);
    return snapshot;
  }

  async function resumeFollows(): Promise<void> {
    const owner = support.identity().owner;
    for (const follow of await store.listFollows()) {
      if (follow.followerPublicKeyHex !== owner) continue;
      try { await followProgram(follow.streamIdHex, true); }
      catch (error) { trace("follow.resume.failed", { streamIdHex: follow.streamIdHex, error }); }
    }
  }

  async function ensureProgramObjects(program: ProgramState): Promise<void> {
    if (program.stopped) return;
    const local = await store.readProgram(program.streamIdHex);
    if (!local) {
      const seller = (program.quotes.keys().next().value ?? program.expiredSellers.values().next().value) as string | undefined;
      if (seller) await requestNode(program, "0", program.streamIdHex, seller);
    }
    // A signed archive quote is the replay entry point. Queue END before walking
    // its signed refs; live quotes without END continue to use Channel notices.
    for (const [seller, quote] of program.quotes) {
      if (!quote.body.hasEnd) continue;
      await requestNode(program, quote.body.endNodeId.toString(10), bytesToHex(quote.body.endNodeSeedHash), seller);
    }
  }

  function addTask(program: ProgramState, task: NodeTask): void {
    const key = taskKey(task.nodeId, task.nodeSeedHashHex, task.sellerPublicKeyHex);
    const prior = program.tasks.get(key);
    if (prior) {
      if (prior.requestIdHex && task.requestIdHex && prior.requestIdHex !== task.requestIdHex) throw new Error("同一 StreamSeed 节点恢复出不同请求编号");
      return;
    }
    if ([...program.tasks.values()].some(candidate => candidate.nodeSeedHashHex === task.nodeSeedHashHex
      && candidate.status !== "completed" && candidate.status !== "failed")) return;
    program.tasks.set(key, task);
    seedPrograms.set(task.nodeSeedHashHex, program.streamIdHex);
    if (task.sessionId) sessionTasks.set(task.sessionId, { program, task });
  }

  async function requestNode(program: ProgramState, nodeId: string, nodeSeedHashHex: string, sellerPublicKeyHex: string): Promise<void> {
    if (program.stopped) return;
    assertNode(nodeId, nodeSeedHashHex);
    assertPublicKey(sellerPublicKeyHex);
    if (nodeSeedHashHex === program.streamIdHex && nodeId !== "0") throw new Error("StreamSeed ProgramInfo 请求必须使用 node ID 0 和节目 Seed");
    const key = taskKey(nodeId, nodeSeedHashHex, sellerPublicKeyHex);
    if (program.tasks.has(key)) return;
    if ([...program.tasks.values()].some(task => task.nodeSeedHashHex === nodeSeedHashHex
      && task.status !== "completed" && task.status !== "failed")) return;
    if (nodeSeedHashHex !== program.streamIdHex && await store.readNode(program.streamIdHex, nodeId)) return;
    addTask(program, {
      streamIdHex: program.streamIdHex,
      sellerPublicKeyHex,
      nodeId,
      nodeSeedHashHex,
      status: "queued",
    });
    void pump(program);
  }

  async function pump(program: ProgramState): Promise<void> {
    if (program.pumping || program.stopped || closed) return;
    program.pumping = true;
    try {
      const settings = await options.service.getBitfsBuyerSettings();
      for (;;) {
        assertOpen();
        if (program.stopped) return;
        const active = [...program.tasks.values()].filter(task => ["preparing", "active", "settling", "stopping"].includes(task.status)).length;
        if (active >= settings.maxConcurrentDownloads) return;
        const task = [...program.tasks.values()].find(candidate => candidate.status === "queued" && (candidate.retryAtMs ?? 0) <= Date.now());
        if (!task) return;
        const quote = program.quotes.get(task.sellerPublicKeyHex);
        const controlSessionId = [...program.controls.entries()].find(([sessionId, seller]) => seller === task.sellerPublicKeyHex
          && controlDemands.get(sessionId) === program.snapshot.requestMessageId)?.[0];
        if (!quote) {
          if (program.expiredSellers.has(task.sellerPublicKeyHex)
            && [...program.tasks.values()].some(candidate => candidate.status !== "completed" && candidate.status !== "failed")) {
            const refreshed = await control<MsFileStreamSeedProgramSnapshot>({ type: "streamseed.program.follow", streamIdHex: program.streamIdHex, enabled: true, force: true });
            program.snapshot = refreshed;
            program.quotes.clear();
            program.expiredSellers.clear();
          }
          return;
        }
        if (quote.body.expiresAtMs <= BigInt(Date.now())) {
          // A new demand is needed only when work remains and every quote for
          // this seller expired. Node buyers themselves never publish a Hash.
          if ([...program.tasks.values()].some(candidate => candidate.status !== "completed" && candidate.status !== "failed")) {
            const refreshed = await control<MsFileStreamSeedProgramSnapshot>({ type: "streamseed.program.follow", streamIdHex: program.streamIdHex, enabled: true, force: true });
            if (refreshed.requestMessageId !== program.snapshot.requestMessageId) {
              program.snapshot = refreshed;
              program.quotes.clear();
              program.expiredSellers.clear();
              return;
            }
          }
          return;
        }
        await serial(program, async () => { await startTask(program, task, quote, controlSessionId); });
      }
    } catch (error) {
      trace("pump.failed", { streamIdHex: program.streamIdHex, error });
    } finally {
      program.pumping = false;
    }
  }

  async function startTask(program: ProgramState, task: NodeTask, quote: StreamSeedVerifiedQuote, controlSessionId?: string): Promise<void> {
    if (program.stopped || task.status !== "queued") return;
    task.status = "preparing";
    try {
      if (!task.requestBytes || !task.requestIdHex || !task.sessionId || persistedRequestExpired(task)) {
        if (task.sessionId) sessionTasks.delete(task.sessionId);
        const request = await program.purchase.buildAndPersistNodeRequest({
          quote,
          nodeId: BigInt(task.nodeId),
          nodeSeedHashHex: task.nodeSeedHashHex,
        });
        task.requestIdHex = request.requestIdHex;
        task.outboxIdHex = request.idHex;
        task.requestBytes = request.bytes;
        task.quoteDigestHex = quote.quoteDigestHex;
        if (task.sessionId) sessionTasks.delete(task.sessionId);
        task.sessionId = `streamseed-${request.requestIdHex}`;
        sessionTasks.set(task.sessionId, { program, task });
      }
      const buyer = task.buyer ?? createNodeBuyer(program, task, quote);
      task.buyer = buyer;
      const purchaseTasks = await createBitfsPurchaseTasks(database, support.identity().owner, task.nodeSeedHashHex, () => support.identity().network).list();
      const activeTask = purchaseTasks.some(row => row.state === "active");
      await (activeTask || (task.restored && purchaseTasks.length > 0) ? buyer.resume(task.nodeSeedHashHex, true) : buyer.download(task.nodeSeedHashHex, true));
      const accepted = buyer.registerOffer({
        sessionId: task.sessionId!,
        seedHashHex: task.nodeSeedHashHex,
        publicKeyHex: task.sellerPublicKeyHex,
        requestMessageId: program.snapshot.requestMessageId!,
        async send(frame, signal) { await lane({ type: "streamseed-node-send", sessionId: task.sessionId!, frame }, signal); },
        async close() { await lane({ type: "streamseed-node-close", sessionId: task.sessionId!, reason: "buyer_stopped" }, lifecycle); },
      });
      if (!accepted) throw new Error("StreamSeed 节点下载需求已停止");
      task.status = "active";
      if (controlSessionId) {
        // The seller opens the BitFS file stream in response to this request,
        // including when the seller also opened the control stream.
        await lane({ type: "streamseed-node-expect", controlSessionId, nodeSessionId: task.sessionId! }, lifecycle);
        await lane({ type: "streamseed-control-send", sessionId: controlSessionId, frame: task.requestBytes! }, lifecycle);
      } else {
        const sessionId = crypto.randomUUID();
        const webrtcSessionId = newSessionID();
        program.controls.set(sessionId, task.sellerPublicKeyHex);
        controlDemands.set(sessionId, program.snapshot.requestMessageId!);
        try {
          await control({ type: "streamseed.control.connect", streamIdHex: program.streamIdHex,
            sellerPublicKeyHex: task.sellerPublicKeyHex, requestMessageId: program.snapshot.requestMessageId!,
            sessionId, webrtcSessionId, firstFrame: task.requestBytes! }, lifecycle);
        } catch (error) {
          program.controls.delete(sessionId);
          controlDemands.delete(sessionId);
          throw error;
        }
      }
      if (task.outboxIdHex) await store.markControlOutbound(task.outboxIdHex, "sent", Date.now());
    } catch (error) {
      task.status = "queued";
      task.retryAtMs = Date.now() + RETRY_DELAY_MS;
      if (error instanceof StreamSeedPurchaseError && error.code === "RATE_LIMITED") task.retryAtMs = Date.now() + RETRY_DELAY_MS;
      trace("node.start.failed", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, error });
      if (!program.stopped) setTimeout(() => { void pump(program); }, RETRY_DELAY_MS);
    }
  }

  function createNodeBuyer(program: ProgramState, task: NodeTask, quote: StreamSeedVerifiedQuote): BitfsBuyer {
    let finishBuyer!: () => void;
    task.buyerFinished = new Promise(resolve => { finishBuyer = resolve; });
    return createBitfsBuyer({
      ...support.buyerOptions,
      async settings() {
        const settings = await options.service.getBitfsBuyerSettings();
        return {
          ...settings,
          poolBlocks: settings.streamSeedPoolBlocks,
          maxFullBlockPriceSatoshis: quote.body.fullBlockPriceSatoshis.toString(10),
        };
      },
      async publishDemand(seedHashHex, signal, onPrepared) {
        signal.throwIfAborted();
        if (!program.snapshot.requestMessageId || program.snapshot.expiresAtMs === null) throw new Error("StreamSeed 节目级请求缺失");
        await purchaseDestinations(database).bind(seedHashHex, program.snapshot.requestMessageId);
        onPrepared(program.snapshot.requestMessageId);
        return { requestMessageId: program.snapshot.requestMessageId, expiresAtMs: program.snapshot.expiresAtMs };
      },
      // The program Hash demand belongs to follow, not to an individual node.
      async withdrawDemand() { },
      async commit(verified, signal) {
        await commitNode(program, task, verified, signal);
      },
      onStopped(_seedHashHex, committed) {
        finishBuyer();
        if (committed || task.status === "settling") {
          task.status = "completed";
          // BitFS releases the download slot after calling onStopped.
          queueMicrotask(() => { void pump(program); });
          return;
        }
        if (program.stopped || task.status === "stopping") task.status = "stopping";
        else if (task.status !== "completed") {
          task.status = "queued";
          task.retryAtMs = Date.now();
          void pump(program);
        }
        trace("node.stopped", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, committed });
      },
      onError(seedHashHex, error) {
        trace("node.failed", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, error });
        if (task.status !== "settling" && task.status !== "completed" && !program.stopped) {
          task.status = "queued";
          task.retryAtMs = Date.now() + RETRY_DELAY_MS;
          setTimeout(() => { void pump(program); }, RETRY_DELAY_MS);
        }
      },
    });
  }

  async function commitNode(program: ProgramState, task: NodeTask, verified: BitfsVerifiedDownload, signal: AbortSignal): Promise<void> {
    const { seedHashHex, blockHashes, manifest } = verified;
    // 购买方从节目级原请求恢复（绑定在 publishDemand 时写入）；无应用绑定即钱包发起。
    const initiator = program.snapshot.requestMessageId
      ? await purchaseDestinations(database).read(seedHashHex, program.snapshot.requestMessageId)
      : undefined;
    await options.content.commit({
      seedHashHex,
      seedBytes: verified.seedBytes,
      fileName: manifest.recommendedFilename,
      mediaType: manifest.mediaType ?? "application/octet-stream",
      signal,
      sourcePublicKeyHex: initiator ?? support.identity().owner,
      directorySegments: ["apps", initiator ?? support.identity().owner],
      readBlock: (_index, hash) => verified.readBlock(hash),
    });
    if (seedHashHex === program.streamIdHex) await store.registerProgram(program.streamIdHex, signal);
    else await store.registerNode({ streamIdHex: program.streamIdHex, nodeId: task.nodeId, nodeSeedHashHex: seedHashHex }, signal);
    task.status = "settling";
    if (task.outboxIdHex) {
      try { await store.markControlOutbound(task.outboxIdHex, "confirmed", Date.now()); }
      catch (error) { trace("node.outbox-confirm.failed", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, error }); }
    }
    try {
      await control({ type: "streamseed.node.stored", streamIdHex: program.streamIdHex, nodeId: task.nodeId, nodeSeedHashHex: seedHashHex, sellerPublicKeyHex: task.sellerPublicKeyHex }, signal);
    } catch (error) {
      trace("node.index-notify.failed", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, error });
    }
    trace("node.committed", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, seedHashHex, blockCount: blockHashes.length });
  }

  async function acceptProgramQuote(program: ProgramState, sellerPublicKeyHex: string, frame: Uint8Array): Promise<void> {
    const settings = await options.service.getBitfsBuyerSettings();
    const quote = await program.purchase.acceptProgramQuote({
      frame,
      remotePublicKeyHex: sellerPublicKeyHex,
      programSeedHashHex: program.streamIdHex,
      demandIdHex: program.snapshot.demandIdHex!,
      demandDigestHex: program.snapshot.demandDigestHex!,
      maxFullBlockPriceSatoshis: BigInt(settings.maxFullBlockPriceSatoshis),
    });
    await saveQuote(program, quote);
    program.expiredSellers.delete(sellerPublicKeyHex);
    program.quotes.set(sellerPublicKeyHex, quote);
    await ensureProgramObjects(program);
    // Re-register the same offer/session and resend exact persisted requests.
    // No new requestId or BitFS purchase task is created for a reconnect.
    for (const task of program.tasks.values()) {
      if (task.status === "settling" || task.status === "completed" || !task.requestBytes || task.sellerPublicKeyHex !== sellerPublicKeyHex) continue;
      if ([...program.tasks.values()].some(other => other !== task && other.nodeSeedHashHex === task.nodeSeedHashHex
        && other.status !== "completed" && other.status !== "failed")) continue;
      // A reconnect may carry a fresh ProgramQuote. Keep the exact persisted
      // NodeRequest bound to its original quote while that request is valid.
      task.status = "queued";
      task.retryAtMs = 0;
    }
    void pump(program);
  }

  async function acceptControlError(program: ProgramState, sellerPublicKeyHex: string, frame: Uint8Array, requestIdHex: string): Promise<void> {
    const task = [...program.tasks.values()].find(candidate => candidate.requestIdHex === requestIdHex && candidate.sellerPublicKeyHex === sellerPublicKeyHex);
    if (!task) return;
    const code = program.purchase.acceptControlError({ frame, remotePublicKeyHex: sellerPublicKeyHex, requestIdHex });
    if (task.sessionId) await lane({ type: "streamseed-node-close", sessionId: task.sessionId, reason: "control_error" }, lifecycle);
    trace("control.error", { streamIdHex: program.streamIdHex, nodeId: task.nodeId, requestIdHex, code });
    const contentFailure = code === CONTROL_ERROR_CODES.PROGRAM_NOT_FOUND || code === CONTROL_ERROR_CODES.PROGRAM_UNVERIFIED
      || code === CONTROL_ERROR_CODES.NODE_NOT_IN_PROGRAM || code === CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE
      || code === CONTROL_ERROR_CODES.PRICE_MISMATCH || code === CONTROL_ERROR_CODES.ARCHIVE_INCOMPLETE
      || code === CONTROL_ERROR_CODES.SEQUENCE_CONFLICT;
    if (contentFailure) {
      const alternative = [...program.quotes].find(([seller, quote]) => seller !== sellerPublicKeyHex
        && quote.body.expiresAtMs > BigInt(Date.now()))?.[0];
      if (alternative) {
        task.status = "stopping";
        if (task.buyer) await task.buyer.stop(task.nodeSeedHashHex);
        task.status = "failed";
        if (task.sessionId) sessionTasks.delete(task.sessionId);
        await requestNode(program, task.nodeId, task.nodeSeedHashHex, alternative);
        return;
      }
    }
    task.status = "queued";
    task.retryAtMs = Date.now() + RETRY_DELAY_MS;
    setTimeout(() => { void pump(program); }, RETRY_DELAY_MS);
  }

  async function onTransportEvent(raw: unknown): Promise<boolean> {
    const event = raw as WireEvent;
    if (typeof event.sessionId !== "string") return false;
    if (event.type === "bitfs-webrtc-streamseed-control-frame") {
      if (!(event.frame instanceof Uint8Array) || typeof event.remotePublicKeyHex !== "string") return false;
      let decoded: ReturnType<typeof decodeControl>;
      try { decoded = decodeControl(event.frame); }
      catch { return false; }
      if (decoded.kind === 1 && decoded.quote) {
        const streamIdHex = bytesToHex(decoded.quote.programSeedHash);
        const program = programs.get(streamIdHex);
        if (!program || program.stopped || !program.snapshot.requestMessageId
          || program.controls.get(event.sessionId) !== event.remotePublicKeyHex.toLowerCase()) return false;
        try {
          await serial(program, async () => { await acceptProgramQuote(program, event.remotePublicKeyHex as string, event.frame as Uint8Array); });
        } catch (error) {
          trace("quote.rejected", { streamIdHex, error });
          throw error;
        }
        return true;
      }
      if (decoded.kind === 3 && decoded.errorBody) {
        const requestIdHex = bytesToHex(decoded.errorBody.requestId);
        const route = [...sessionTasks.values()].find(({ task }) => task.requestIdHex === requestIdHex);
        if (!route || route.program.controls.get(event.sessionId) !== event.remotePublicKeyHex.toLowerCase()) return false;
        await serial(route.program, async () => { await acceptControlError(route.program, route.task.sellerPublicKeyHex, event.frame as Uint8Array, requestIdHex); });
        return true;
      }
      return false;
    }
    if (event.type === "bitfs-webrtc-streamseed-control-closed") {
      for (const program of programs.values()) {
        const seller = program.controls.get(event.sessionId);
        if (seller) {
          program.controls.delete(event.sessionId);
          controlDemands.delete(event.sessionId);
          if (!program.stopped) void pump(program);
        }
      }
      return false;
    }
    if (event.type === "bitfs-webrtc-session-closed") {
      for (const program of programs.values()) if (program.controls.delete(event.sessionId)) {
        controlDemands.delete(event.sessionId);
        if (!program.stopped) void pump(program);
      }
      return false;
    }
    const route = sessionTasks.get(event.sessionId);
    if (!route) return false;
    let input: BitfsBuyerTransportEvent;
    if (event.type === "bitfs-webrtc-streamseed-node-frame" && event.frame instanceof Uint8Array) {
      input = { type: "frame", sessionId: event.sessionId, frame: event.frame };
    } else if (event.type === "bitfs-webrtc-streamseed-node-closed") {
      input = { type: "closed", sessionId: event.sessionId };
    } else if (event.type === "bitfs-webrtc-meter" && typeof event.bytesIn === "number") {
      input = { type: "progress", sessionId: event.sessionId, bytesIn: event.bytesIn };
    } else return false;
    const accepted = await (route.task.buyer?.onTransportEvent(input) ?? Promise.resolve(false));
    if (input.type === "closed" && (route.task.status === "active" || route.task.status === "preparing") && !route.program.stopped) {
      route.task.status = "queued";
      route.task.retryAtMs = 0;
      void pump(route.program);
    }
    return accepted !== false;
  }

  async function acceptControlOffer(offer: ControlOffer): Promise<unknown> {
    assertOpen();
    // The seller can reply as soon as the public demand reaches the gateway.
    // Wait for the Window to install the corresponding local follow snapshot.
    await pendingFollows.get(offer.streamIdHex);
    let program = programs.get(offer.streamIdHex);
    if (!program) {
      await resumeFollows();
      program = programs.get(offer.streamIdHex);
    }
    if (!program || program.stopped || program.snapshot.requestMessageId !== offer.requestMessageId) throw new Error("StreamSeed 控制 offer 不属于当前节目需求");
    const existingSeller = program.quotes.get(offer.publicKeyHex.toLowerCase());
    if (existingSeller && existingSeller.body.expiresAtMs <= BigInt(Date.now())) program.quotes.delete(offer.publicKeyHex.toLowerCase());
    program.controls.set(offer.sessionId, offer.publicKeyHex.toLowerCase());
    controlDemands.set(offer.sessionId, offer.requestMessageId);
    try {
      return await lane({ type: "streamseed-control-accept", sessionId: offer.sessionId, requestMessageId: offer.requestMessageId,
        webrtcSessionId: offer.webrtcSessionId, publicKeyHex: offer.publicKeyHex, offerSdp: offer.offerSdp }, lifecycle);
    } catch (error) {
      program.controls.delete(offer.sessionId);
      controlDemands.delete(offer.sessionId);
      throw error;
    }
  }

  async function stopFollow(streamIdHex: string): Promise<void> {
    const program = programs.get(streamIdHex);
    if (!program) return;
    if (program.stopped) return program.stopping;
    program.stopped = true;
    program.pending.length = 0;
    program.stopping = serial(program, async () => {
      await Promise.allSettled([...program.tasks.values()].map(task => {
        if (task.status === "completed" || !task.buyer) return;
        if (task.status === "settling") return task.buyerFinished;
        task.status = "stopping";
        return task.buyer.stop(task.nodeSeedHashHex);
      }));
    });
    return program.stopping;
  }

  async function stop(): Promise<void> {
    if (closed) return;
    closed = true;
    await Promise.allSettled([...programs.values()].map(program => serial(program, async () => {
      program.stopped = true;
      await Promise.allSettled([...program.tasks.values()].filter(task => task.buyer).map(task => task.buyer!.stop(task.nodeSeedHashHex)));
    })));
  }

  return {
    followProgram,
    resumeFollows,
    stopFollow,
    acceptControlOffer,
    onTransportEvent,
    programStreamId(seedHashHex: string) { return seedPrograms.get(seedHashHex); },
    async enqueueNode(input: { streamIdHex: string; nodeId: string; nodeSeedHashHex: string; sellerPublicKeyHex: string }) {
      let program = programs.get(input.streamIdHex);
      if (!program) {
        await resumeFollows();
        program = programs.get(input.streamIdHex);
      }
      if (program) await requestNode(program, input.nodeId, input.nodeSeedHashHex, input.sellerPublicKeyHex).catch(error => trace("node.enqueue.failed", { ...input, error }));
    },
    stop,
  };
}

export type StreamSeedBuyerWindowRuntime = ReturnType<typeof createStreamSeedBuyerWindowRuntime>;

function taskKey(nodeId: string, nodeSeedHashHex: string, sellerPublicKeyHex: string): string {
  return `${nodeId}|${nodeSeedHashHex}|${sellerPublicKeyHex}`;
}

function parseQuoteMeta(value: unknown): PersistedQuoteMeta {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("StreamSeed ProgramQuote 元数据无效");
  const row = value as Record<string, unknown>;
  const keys = ["streamIdHex", "sellerPublicKeyHex", "demandIdHex", "demandDigestHex", "expiresAtMs", "blockPriceSatoshis", "hasEnd", "endNodeId", "endNodeSeedHashHex", "quoteDigestHex"];
  if (Object.keys(row).some(key => !keys.includes(key))) throw new Error("StreamSeed ProgramQuote 元数据含未知字段");
  if (typeof row.expiresAtMs !== "string" || !/^(0|[1-9][0-9]*)$/u.test(row.expiresAtMs)
    || typeof row.blockPriceSatoshis !== "string" || !/^(0|[1-9][0-9]*)$/u.test(row.blockPriceSatoshis)
    || typeof row.hasEnd !== "boolean") throw new Error("StreamSeed ProgramQuote 元数据字段无效");
  return {
    streamIdHex: assertHash(row.streamIdHex),
    sellerPublicKeyHex: assertPublicKey(row.sellerPublicKeyHex),
    demandIdHex: assertHash(row.demandIdHex),
    demandDigestHex: assertHash(row.demandDigestHex),
    expiresAtMs: row.expiresAtMs,
    blockPriceSatoshis: row.blockPriceSatoshis,
    hasEnd: row.hasEnd,
    endNodeId: assertNodeId(row.endNodeId),
    endNodeSeedHashHex: assertHash(row.endNodeSeedHashHex),
    quoteDigestHex: assertHash(row.quoteDigestHex),
  };
}

function assertHash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value)) throw new TypeError("StreamSeed hash 必须是 64 位小写 hex");
  return value;
}

function assertPublicKey(value: unknown): string {
  if (typeof value !== "string" || !PUBLIC_KEY.test(value)) throw new TypeError("StreamSeed 卖方公钥无效");
  return value;
}

function assertNodeId(value: unknown): string {
  if (typeof value !== "string" || !NODE_ID.test(value) || BigInt(value) > UINT64_MAX) throw new TypeError("StreamSeed nodeId 必须是 canonical uint64 十进制");
  return value;
}

function persistedRequestExpired(task: NodeTask): boolean {
  if (!task.requestBytes) return true;
  try {
    const message = decodeControl(task.requestBytes);
    return !message.request || message.request.expiresAtMs <= BigInt(Date.now());
  } catch {
    return true;
  }
}

function assertNode(nodeId: string, nodeSeedHashHex: string): void {
  assertNodeId(nodeId);
  assertHash(nodeSeedHashHex);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function isCas(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "storage_conflict" || code === "precondition_failed" || code === "if_revision_mismatch" || code === "if_none_match_failed";
}

function trace(name: string, facts: Record<string, unknown>): void {
  if ((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV) console.debug(`[msfile.streamseed.buyer] ${name}`, facts);
}
