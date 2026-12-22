import { parse } from "bitfs-protocol";
import { BITFS_PROTOCOL_ID, MAX_WIRE_FRAME_BYTES, readArtifacts, writeArtifact } from "bitfs-protocol/transport";
import { setStreamFrameMeter, readUvarintFrames, writeUvarintFrame, type StreamFrameMeter } from "bitcoin-libp2p/stream";
import { authenticateConnection } from "bitcoin-libp2p/libp2p";
import { bytesToHex, hexToBytes, peerIdFromPublicKeyBytes } from "bitcoin-libp2p/identity";
import { CONTROL_PROTOCOL_ID, MAX_CONTROL_MESSAGE_BYTES } from "streamseed";
import { MSFILE_BITFS_BUYER_LIMITS, traceDev } from "@keymaster/contracts";
import type {
  WebRTCInterconnectConnectionEvent,
  WebRTCInterconnectDialer,
  WebRTCInterconnectEnvelope,
  WebRTCInterconnectSignal
} from "bitcoin-libp2p/webrtc-interconnect";
import type { WindowWebRtcInterconnectContext } from "@keymaster/contracts/window-p2p";

const MAX_QUEUED_SEND_BYTES = 2 * (MAX_WIRE_FRAME_BYTES + 10);
const MAX_PENDING_INBOUND_STREAMS = 8;
const MAX_PENDING_INBOUND_CONNECTIONS = 32;
const TEARDOWN_TIMEOUT_MS = 250;
const GRACEFUL_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_SIGNAL_TIMEOUT_MS = 30_000;

export type BitfsWebRtcStreamEvent =
  | { type: "bitfs-webrtc-quote-sent"; sessionId: string; webrtcSessionId: string; ownerRunGeneration: string }
  | {
    type: "bitfs-webrtc-streamseed-control-frame";
    sessionId: string;
    webrtcSessionId: string;
    connectionId: string;
    ownerRunGeneration: string;
    remotePublicKeyHex: string;
    frame: Uint8Array;
  }
  | {
    type: "bitfs-webrtc-streamseed-control-closed";
    sessionId: string;
    webrtcSessionId: string;
    connectionId: string;
    ownerRunGeneration: string;
    reason: string;
  }
  | {
    type: "bitfs-webrtc-streamseed-node-frame";
    sessionId: string;
    webrtcSessionId: string;
    connectionId: string;
    ownerRunGeneration: string;
    remotePublicKeyHex: string;
    frame: Uint8Array;
  }
  | {
    type: "bitfs-webrtc-streamseed-node-closed";
    sessionId: string;
    webrtcSessionId: string;
    connectionId: string;
    ownerRunGeneration: string;
    reason: string;
  }
  | {
    type: "bitfs-webrtc-frame";
    sessionId: string;
    webrtcSessionId: string;
    ownerRunGeneration: string;
    frame: Uint8Array;
    direction: "inbound" | "outbound";
    /** 帧完整到达时刻（本地时钟毫秒，解析与校验之前）。 */
    receivedAt: number;
  }
  | {
    type: "bitfs-webrtc-session-closed";
    sessionId: string;
    webrtcSessionId: string;
    ownerRunGeneration: string;
    reason: string;
    errorCode?: string;
    errorMessage?: string;
    errorName?: string;
  }
  | {
    type: "bitfs-webrtc-runtime-error";
    sessionId: string;
    webrtcSessionId: string;
    ownerRunGeneration: string;
    direction: "inbound" | "outbound";
    message: string;
    name: string;
  }
  | {
    type: "bitfs-webrtc-signal-outbound";
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    publicKeyHex: string;
    ownerRunGeneration: string;
    envelope: WebRTCInterconnectEnvelope;
  };

export type BitfsWebRtcHost = Parameters<WebRTCInterconnectDialer["dial"]>[0];
type BitfsConnection = Awaited<ReturnType<BitfsWebRtcHost["dial"]>>;
type BitfsStream = Awaited<ReturnType<BitfsConnection["newStream"]>>;
type BitfsArtifact = ReturnType<typeof parse>;
type BitfsStreamLike = {
  send(data: Uint8Array): boolean;
  close(): Promise<void>;
  abort(error: Error): void;
  addEventListener(type: string, listener: (event: Event) => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  readonly writableNeedsDrain: boolean;
  readonly status?: string;
  readonly writeStatus?: string;
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

interface PendingInbound {
  connection: BitfsConnection;
  streams: BitfsStreamLike[];
  candidates: Set<SessionEntry>;
}

interface SessionEntry {
  sessionId: string;
  requestMessageId: string;
  webrtcSessionId: string;
  publicKeyHex: string;
  publicKey: Uint8Array;
  remotePeerId: ReturnType<typeof peerIdFromPublicKeyBytes>;
  localPeerId: ReturnType<typeof peerIdFromPublicKeyBytes>;
  ownerRunGeneration: string;
  connectionId: string;
  attemptId: string;
  direction: "inbound" | "outbound";
  protocol: "bitfs" | "streamseed-control";
  controller: AbortController;
  ready: Deferred<SessionEntry>;
  remoteEnd: Deferred<boolean>;
  unregister: () => void;
  abortCleanup?: () => void;
  connection?: BitfsConnection;
  connectionVerified: boolean;
  stream?: BitfsStreamLike;
  firstFrame?: Uint8Array;
  installPromise?: Promise<void>;
  readerStarted: boolean;
  sendQueue: Promise<void>;
  queuedSendBytes: number;
  closePromise?: Promise<void>;
  closed: boolean;
  remoteSequence: number;
}

interface StreamSeedControlEntry {
  sessionId: string;
  webrtcSessionId: string;
  connectionId: string;
  ownerRunGeneration: string;
  remotePublicKeyHex: string;
  connection: BitfsConnection;
  stream: BitfsStreamLike;
  controller: AbortController;
  sendQueue: Promise<void>;
  queuedSendBytes: number;
  closed: boolean;
  closePromise?: Promise<void>;
}

interface StreamSeedNodeEntry {
  sessionId: string;
  webrtcSessionId: string;
  connectionId: string;
  ownerRunGeneration: string;
  remotePublicKeyHex: string;
  control: StreamSeedControlEntry;
  stream: BitfsStreamLike;
  controller: AbortController;
  sendQueue: Promise<void>;
  queuedSendBytes: number;
  closed: boolean;
  closePromise?: Promise<void>;
}

export interface BitfsWebRtcStreamRuntimeOptions {
  interconnect: WindowWebRtcInterconnectContext;
  host: BitfsWebRtcHost;
  stunServers(): readonly string[];
  emit(event: BitfsWebRtcStreamEvent, transfer?: Transferable[]): Promise<void> | void;
  onError?(error: unknown, context: { sessionId: string; webrtcSessionId: string; direction: "inbound" | "outbound" }): void;
  ownerRunGeneration: string;
  signalTimeoutMs?: number;
  /** 每条流的帧计量器；由宿主提供，流建立时挂载，库只负责转发字节与帧事件。 */
  streamMeter?(input: { sessionId: string; webrtcSessionId: string; direction: "inbound" | "outbound" }): StreamFrameMeter | undefined;
}

export class BitfsWebRtcStreamRuntime {
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly registering = new Map<string, Deferred<void>>();
  private readonly connectionOwners = new Map<BitfsConnection, SessionEntry>();
  private readonly retiredConnections = new WeakSet<object>();
  private readonly connectionIdOwners = new Map<string, SessionEntry>();
  private readonly attemptOwners = new Map<string, SessionEntry>();
  private readonly pendingInbound = new Map<BitfsConnection, PendingInbound>();
  private readonly pendingInboundControls = new Map<BitfsConnection, { stream: BitfsStreamLike; candidates: Set<SessionEntry> }>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly streamSeedControls = new Map<string, StreamSeedControlEntry>();
  private readonly streamSeedControlConnections = new Map<string, StreamSeedControlEntry>();
  private readonly streamSeedNodes = new Map<string, StreamSeedNodeEntry>();
  private readonly expectedInboundNodeSessions = new Map<string, Set<string>>();
  private readonly dialHost: BitfsWebRtcHost;
  private readonly unsubscribeConnection: () => void;
  private readonly handlerReady: Promise<void>;
  private readonly controlHandlerReady: Promise<void>;
  private handlerRegistered = false;
  private controlHandlerRegistered = false;
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(private readonly options: BitfsWebRtcStreamRuntimeOptions) {
    const host = options.host;
    const dial: BitfsWebRtcHost["dial"] = (address, dialOptions) => host.dial(address, { ...dialOptions, force: true });
    // A connection belongs to one BitFS session even while a different session for the peer is closing.
    this.dialHost = Object.create(host, { dial: { value: dial } });
    options.interconnect.setStunServers(options.stunServers());
    // A node may finish verification before its file stream settles. The next
    // node can open on the same StreamSeed connection while that stream closes.
    this.handlerReady = this.options.host.handle(BITFS_PROTOCOL_ID, (stream, connection) => this.onInboundStream(stream, connection),
      { maxInboundStreams: 2 * MSFILE_BITFS_BUYER_LIMITS.maxConcurrentDownloads })
      .then(() => { this.handlerRegistered = true; });
    this.handlerReady.catch(error => {
      try { this.options.onError?.(error, { sessionId: "handler", webrtcSessionId: "handler", direction: "inbound" }); } catch { }
    });
    this.controlHandlerReady = this.options.host.handle(CONTROL_PROTOCOL_ID, (stream, connection) => this.onInboundStreamSeedControl(stream, connection), { maxInboundStreams: 32 })
      .then(() => { this.controlHandlerRegistered = true; });
    this.controlHandlerReady.catch(error => {
      try { this.options.onError?.(error, { sessionId: "streamseed-control-handler", webrtcSessionId: "streamseed-control-handler", direction: "inbound" }); } catch { }
    });
    this.unsubscribeConnection = options.interconnect.onConnection(event => {
      void this.onConnection(event).catch(error => this.reportConnectionError(event, error));
    });
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  async createOffer(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    firstFrame: Uint8Array;
    ownerRunGeneration: string;
    signal?: AbortSignal;
  }): Promise<{ started: true }> {
    const firstFrame = parse(input.firstFrame.slice()).bytes();
    this.assertFrameSize(firstFrame);
    return this.startOffer({ ...input, firstFrame }, "bitfs");
  }

  async createControlOffer(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    firstFrame: Uint8Array;
    ownerRunGeneration: string;
    signal?: AbortSignal;
  }): Promise<{ started: true }> {
    const firstFrame = input.firstFrame.slice();
    this.assertControlFrameSize(firstFrame);
    return this.startOffer({ ...input, firstFrame }, "streamseed-control");
  }

  private async startOffer(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    firstFrame: Uint8Array;
    ownerRunGeneration: string;
    signal?: AbortSignal;
  }, protocol: "bitfs" | "streamseed-control"): Promise<{ started: true }> {
    this.assertOpen(input.sessionId, input.ownerRunGeneration, input.signal);
    if (this.sessions.has(input.sessionId)) throw new Error("BitFS WebRTC session id already exists");
    await this.handlerReady;
    if (protocol === "streamseed-control") await this.controlHandlerReady;
    this.assertOpen(input.sessionId, input.ownerRunGeneration, input.signal);
    if (this.sessions.has(input.sessionId)) throw new Error("BitFS WebRTC session id already exists");
    const entry = this.createEntry(input, "outbound", input.firstFrame, protocol);
    this.bindAbortSignal(entry, input.signal);
    this.sessions.set(entry.sessionId, entry);
    try {
      if (entry.controller.signal.aborted) throw normalizeError(entry.controller.signal.reason, "The operation was aborted", "AbortError");
      const dial = this.options.interconnect.dialer.dial(this.dialHost, {
        remotePeerId: entry.remotePeerId,
        publicKey: entry.publicKey,
        connectionId: entry.connectionId,
        attemptId: entry.attemptId,
        signal: entry.controller.signal,
        timeoutMs: this.signalTimeoutMs()
      });
      void Promise.resolve(dial)
        .then(result => this.onDialResult(entry, result))
        .catch(async error => {
          this.reportError(entry, error);
          await this.closeEntry(entry, "dial_failed", true, error);
        });
    } catch (error) {
      this.reportError(entry, error);
      await this.closeEntry(entry, "dial_failed", true, error);
      throw error;
    }
    return { started: true };
  }

  async acceptOffer(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    offerSdp: string;
    ownerRunGeneration: string;
    signal: AbortSignal;
    register: () => Promise<AbortSignal | undefined>;
  }): Promise<{ accepted: true }> {
    // 目的地落盘期间 ICE 可能先到。只等会话登记，等待连接就绪会反过来阻塞 ICE。
    const { sessionId, register, ...offer } = input;
    if (this.registering.has(sessionId) || this.sessions.has(sessionId)) throw new Error("BitFS WebRTC session id already exists");
    const registered = deferred<void>();
    this.registering.set(sessionId, registered);
    const release = () => {
      if (this.registering.get(sessionId) === registered) this.registering.delete(sessionId);
      registered.resolve();
    };
    try {
      const downloadSignal = await register();
      if (!downloadSignal) throw new Error("BitFS 下载需求已停止");
      return await this.acceptOfferInternal({
        ...offer, sessionId, signal: AbortSignal.any([offer.signal, downloadSignal]),
      }, "bitfs", release);
    } finally {
      release();
    }
  }

  /** 接受 StreamSeed 控制 offer；ready 只代表控制 handler 已接入，不等待 BitFS 首流。 */
  async acceptControlOffer(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    offerSdp: string;
    ownerRunGeneration: string;
    signal?: AbortSignal;
  }): Promise<{ accepted: true }> {
    return this.acceptOfferInternal(input, "streamseed-control");
  }

  private async acceptOfferInternal(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    offerSdp: string;
    ownerRunGeneration: string;
    signal?: AbortSignal;
  }, protocol: "bitfs" | "streamseed-control", onRegistered?: () => void): Promise<{ accepted: true }> {
    this.assertOpen(input.sessionId, input.ownerRunGeneration, input.signal);
    if (this.sessions.has(input.sessionId)) throw new Error("BitFS WebRTC session id already exists");
    if (typeof input.offerSdp !== "string" || input.offerSdp.length === 0 || input.offerSdp.length > 256_000) {
      throw new Error("BitFS WebRTC offer SDP is invalid");
    }
    await this.handlerReady;
    if (protocol === "streamseed-control") await this.controlHandlerReady;
    this.assertOpen(input.sessionId, input.ownerRunGeneration, input.signal);
    if (this.sessions.has(input.sessionId)) throw new Error("BitFS WebRTC session id already exists");
    const entry = this.createEntry(input, "inbound", undefined, protocol);
    this.bindAbortSignal(entry, input.signal);
    this.sessions.set(entry.sessionId, entry);
    try {
      if (entry.controller.signal.aborted) throw normalizeError(entry.controller.signal.reason, "The operation was aborted", "AbortError");
      this.options.interconnect.deliver(this.toEnvelope(entry, { type: "offer", sdp: input.offerSdp }));
      onRegistered?.();
      if (protocol === "streamseed-control") {
        // Acknowledge registration so the Worker can deliver trickle ICE.
        void this.waitReady(entry, input.signal).catch(async error => {
          this.reportError(entry, error);
          await this.closeEntry(entry, "answer_failed", true, error);
        });
        return { accepted: true };
      }
      await this.waitReady(entry, input.signal);
      // The download signal cancels setup. Established streams are closed by the lane.
      entry.abortCleanup?.();
      return { accepted: true };
    } catch (error) {
      await this.closeEntry(entry, "answer_failed", true, error);
      throw error;
    }
  }

  async applySignal(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    signal: Record<string, unknown>;
    ownerRunGeneration: string;
  }): Promise<void> {
    const pending = this.registering.get(input.sessionId);
    if (pending) await pending.promise;
    const entry = this.sessions.get(input.sessionId);
    if (!entry || entry.closed) throw new Error("BitFS WebRTC session is not open");
    this.assertEntryRelation(entry, input.requestMessageId, input.webrtcSessionId, input.peerPublicKeyHex, input.ownerRunGeneration);
    const signal = this.toSdkSignal(input.signal);
    this.options.interconnect.deliver(this.toEnvelope(entry, signal));
  }

  async send(sessionId: string, frame: Uint8Array): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.closed || entry.stream == null) throw new Error("BitFS WebRTC stream is not open");
    const artifact = parse(frame.slice());
    const bytes = artifact.bytes();
    this.assertFrameSize(bytes);
    const queuedBytes = bytes.byteLength + uvarintSize(bytes.byteLength);
    this.reserveSend(entry, queuedBytes);
    const operation = entry.sendQueue.catch(() => undefined).then(async () => {
      if (entry.closed || entry.stream == null) throw new Error("BitFS WebRTC stream is not open");
      await this.writeArtifactAndWait(entry, artifact);
    });
    entry.sendQueue = operation.catch(() => undefined);
    try {
      await operation;
    } finally {
      entry.queuedSendBytes = Math.max(0, entry.queuedSendBytes - queuedBytes);
    }
  }

  async close(sessionId: string, reason = "closed"): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      await this.closeEntry(entry, reason, false);
      return;
    }
    const control = this.streamSeedControls.get(sessionId);
    if (control) {
      await Promise.all([...this.streamSeedNodes.values()].filter(node => node.control === control).map(node => this.closeNodeEntry(node, reason, false)));
      await this.closeControlEntry(control, reason, false, true);
      return;
    }
    const closing = this.closing.get(sessionId);
    if (closing != null) await closing;
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return await this.disposePromise;
    if (this.disposed) return;
    this.disposed = true;
    for (const pending of this.registering.values()) pending.resolve();
    this.registering.clear();
    try { this.unsubscribeConnection(); } catch { }
    this.abortAllPending("BitFS WebRTC runtime disposed");
    const entries = [...this.sessions.values()];
    const controls = [...this.streamSeedControls.values()];
    const nodes = [...this.streamSeedNodes.values()];
    this.expectedInboundNodeSessions.clear();
    const closing = [...this.closing.values()];
    this.disposePromise = (async () => {
      await Promise.allSettled([
        ...entries.map(entry => this.closeEntry(entry, "runtime_disposed", false)),
        ...nodes.map(node => this.closeNodeEntry(node, "runtime_disposed", false)),
        ...controls.map(control => this.closeControlEntry(control, "runtime_disposed", false, true)),
        ...closing
      ]);
      await settleWithin(this.handlerReady, TEARDOWN_TIMEOUT_MS);
      await settleWithin(this.controlHandlerReady, TEARDOWN_TIMEOUT_MS);
      if (this.handlerRegistered) await closeHostHandler(this.options.host, BITFS_PROTOCOL_ID);
      else void this.handlerReady.then(() => {
        if (this.disposed && this.handlerRegistered) return closeHostHandler(this.options.host, BITFS_PROTOCOL_ID);
        return undefined;
      }).catch(() => undefined);
      if (this.controlHandlerRegistered) await closeHostHandler(this.options.host, CONTROL_PROTOCOL_ID);
      else void this.controlHandlerReady.then(() => {
        if (this.disposed && this.controlHandlerRegistered) return closeHostHandler(this.options.host, CONTROL_PROTOCOL_ID);
        return undefined;
      }).catch(() => undefined);
    })();
    await this.disposePromise;
  }

  private bindAbortSignal(entry: SessionEntry, signal?: AbortSignal): void {
    if (signal == null) return;
    const abort = (): void => {
      entry.controller.abort(normalizeError(signal.reason, "BitFS WebRTC setup was cancelled", "AbortError"));
    };
    const cleanup = (): void => signal.removeEventListener("abort", abort);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    entry.abortCleanup = cleanup;
  }

  private createEntry(input: {
    sessionId: string;
    requestMessageId: string;
    webrtcSessionId: string;
    peerPublicKeyHex: string;
    ownerRunGeneration: string;
    firstFrame?: Uint8Array;
  }, direction: "inbound" | "outbound", firstFrame?: Uint8Array, protocol: "bitfs" | "streamseed-control" = "bitfs"): SessionEntry {
    const publicKeyHex = input.peerPublicKeyHex.toLowerCase();
    const publicKey = hexToBytes(publicKeyHex);
    const remotePeerId = peerIdFromPublicKeyBytes(publicKey);
    const localPeerId = this.options.host.peerId;
    const connectionId = input.webrtcSessionId;
    const attemptId = crypto.randomUUID();
    if (this.connectionIdOwners.has(connectionId) || this.attemptOwners.has(attemptId)) {
      throw new Error("BitFS WebRTC connection relation is already registered");
    }
    const controller = new AbortController();
    const ready = deferred<SessionEntry>();
    ready.promise.catch(() => undefined);
    let entry!: SessionEntry;
    const unregister = this.options.interconnect.register(connectionId, envelope => {
      if (entry.closed || this.disposed || this.sessions.get(input.sessionId) !== entry) {
        throw new Error("BitFS WebRTC session is closed");
      }
      return this.options.emit({
        type: "bitfs-webrtc-signal-outbound",
        sessionId: input.sessionId,
        requestMessageId: input.requestMessageId,
        webrtcSessionId: input.webrtcSessionId,
        publicKeyHex,
        ownerRunGeneration: input.ownerRunGeneration,
        envelope
      });
    });
    entry = {
      sessionId: input.sessionId,
      requestMessageId: input.requestMessageId,
      webrtcSessionId: input.webrtcSessionId,
      publicKeyHex,
      publicKey,
      remotePeerId,
      localPeerId,
      ownerRunGeneration: input.ownerRunGeneration,
      connectionId,
      attemptId,
      direction,
      protocol,
      controller,
      ready,
      remoteEnd: deferred<boolean>(),
      unregister,
      connectionVerified: false,
      readerStarted: false,
      ...(firstFrame === undefined ? {} : { firstFrame: firstFrame.slice() }),
      sendQueue: Promise.resolve(),
      queuedSendBytes: 0,
      closed: false,
      remoteSequence: 0
    };
    this.connectionIdOwners.set(connectionId, entry);
    this.attemptOwners.set(attemptId, entry);
    return entry;
  }

  private onInboundStream(stream: BitfsStream, connection: BitfsConnection): void {
    const inbound = stream as unknown as BitfsStreamLike;
    if (this.disposed) {
      this.abortStream(inbound, "BitFS WebRTC runtime is disposed");
      return;
    }
    if (this.retiredConnections.has(connection)) {
      this.abortStream(inbound, "BitFS WebRTC connection is closed");
      return;
    }
    const owner = this.connectionOwners.get(connection);
    if (owner) {
      if (owner.protocol === "streamseed-control") {
        this.acceptExpectedInboundNode(owner, inbound, connection);
        return;
      }
      this.acceptInboundStream(owner, inbound, connection);
      return;
    }
    const fallback = this.uniqueInboundPeerEntry(connection);
    if (fallback && (fallback.connection == null || fallback.connection === connection)) {
      if (this.bindConnection(fallback, connection, false)) this.acceptInboundStream(fallback, inbound, connection);
      else this.abortStream(inbound, "BitFS WebRTC stream connection is already owned");
      return;
    }
    this.queuePendingInbound(inbound, connection);
  }

  private acceptExpectedInboundNode(owner: SessionEntry, stream: BitfsStreamLike, connection: BitfsConnection): void {
    const expected = this.expectedInboundNodeSessions.get(owner.sessionId);
    const sessionId = expected?.values().next().value as string | undefined;
    const control = this.streamSeedControls.get(owner.sessionId);
    if (!sessionId || !control || owner.closed || owner.protocol !== "streamseed-control" || this.streamSeedNodes.has(sessionId)) {
      this.abortStream(stream, "StreamSeed inbound node stream has no expected session");
      return;
    }
    expected!.delete(sessionId);
    if (expected!.size === 0) this.expectedInboundNodeSessions.delete(owner.sessionId);
    const node: StreamSeedNodeEntry = {
      sessionId,
      webrtcSessionId: owner.webrtcSessionId,
      connectionId: owner.connectionId,
      ownerRunGeneration: owner.ownerRunGeneration,
      remotePublicKeyHex: owner.publicKeyHex,
      control,
      stream,
      controller: new AbortController(),
      sendQueue: Promise.resolve(),
      queuedSendBytes: 0,
      closed: false,
    };
    this.streamSeedNodes.set(sessionId, node);
    const meter = this.options.streamMeter?.({ sessionId, webrtcSessionId: owner.webrtcSessionId, direction: "inbound" });
    if (meter) setStreamFrameMeter(stream as unknown as Parameters<typeof setStreamFrameMeter>[0], meter);
    this.startNodeReadLoop(node);
  }

  private acceptInboundStream(entry: SessionEntry, stream: BitfsStreamLike, connection: BitfsConnection): void {
    if (entry.closed || entry.direction !== "inbound" || entry.connection !== connection) {
      this.abortStream(stream, "BitFS WebRTC stream does not belong to an active inbound session");
      return;
    }
    void this.attachInbound(entry, stream).catch(async error => {
      this.reportError(entry, error);
      await this.closeEntry(entry, "stream_error", true, error);
    });
  }

  private queuePendingInbound(stream: BitfsStreamLike, connection: BitfsConnection): void {
    if (this.disposed) {
      this.abortStream(stream, "BitFS WebRTC runtime is disposed");
      return;
    }
    let pending = this.pendingInbound.get(connection);
    if (pending == null) {
      if (this.pendingInbound.size >= MAX_PENDING_INBOUND_CONNECTIONS) {
        this.abortStream(stream, "BitFS WebRTC pending stream limit reached");
        return;
      }
      pending = { connection, streams: [], candidates: new Set(this.peerCandidates(connection)) };
      this.pendingInbound.set(connection, pending);
    }
    if (pending.streams.length >= MAX_PENDING_INBOUND_STREAMS) {
      this.abortStream(stream, "BitFS WebRTC pending stream limit reached");
      return;
    }
    for (const candidate of this.peerCandidates(connection)) pending.candidates.add(candidate);
    pending.streams.push(stream);
  }

  private async onConnection(event: WebRTCInterconnectConnectionEvent): Promise<void> {
    const mapped = this.connectionOwners.get(event.connection);
    if (mapped && !this.eventMatchesEntry(mapped, event)) {
      if (!mapped.connectionVerified) {
        this.abortStream(mapped.stream, "BitFS WebRTC connection relation does not match the session");
        await this.closeEntry(mapped, "connection_mismatch", true, new Error("BitFS WebRTC connection relation does not match the session"));
      }
      return;
    }
    const entry = this.entryForConnectionEvent(event);
    if (!entry || entry.closed || !samePeer(entry.remotePeerId, event.remotePeerId)) return;
    if (entry.connection != null && entry.connection !== event.connection) {
      if (!entry.connectionVerified) {
        this.abortStream(entry.stream, "BitFS WebRTC connection relation does not match the session");
        await this.closeEntry(entry, "connection_mismatch", true, new Error("BitFS WebRTC connection relation does not match the session"));
      }
      return;
    }
    if (!this.bindConnection(entry, event.connection, true)) return;
    const pending = this.takePending(event.connection);
    if (entry.direction === "outbound") {
      this.abortStreams(pending, "BitFS WebRTC unexpected inbound stream");
      try {
        await this.install(entry, event.connection);
      } catch (error) {
        if (!entry.closed) {
          this.reportError(entry, error);
          await this.closeEntry(entry, "connection_failed", true, error);
        }
      }
      return;
    }
    const controlStream = this.takePendingControl(event.connection);
    if (controlStream) {
      try { await this.attachInboundControl(entry, controlStream, event.connection); }
      catch (error) {
        this.abortStream(controlStream, "StreamSeed control stream routing failed");
        if (!entry.closed) {
          this.reportError(entry, error);
          await this.closeEntry(entry, "stream_error", true, error);
        }
        return;
      }
    }
    for (let index = 0; index < pending.length; index += 1) {
      try {
        await this.attachInbound(entry, pending[index]!);
      } catch (error) {
        this.abortStreams(pending.slice(index + 1), "BitFS WebRTC inbound stream routing failed");
        if (!entry.closed) {
          this.reportError(entry, error);
          await this.closeEntry(entry, "stream_error", true, error);
        }
        return;
      }
    }
  }

  private entryForConnectionEvent(event: WebRTCInterconnectConnectionEvent): SessionEntry | undefined {
    const owner = this.connectionOwners.get(event.connection);
    if (owner) return this.eventMatchesEntry(owner, event) ? owner : undefined;
    const byConnectionId = this.connectionIdOwners.get(event.connectionId);
    if (byConnectionId && this.eventMatchesEntry(byConnectionId, event)) return byConnectionId;
    const byAttempt = this.attemptOwners.get(event.attemptId);
    if (byAttempt && this.eventMatchesEntry(byAttempt, event)) return byAttempt;
    return undefined;
  }

  private eventMatchesEntry(entry: SessionEntry, event: WebRTCInterconnectConnectionEvent): boolean {
    return entry.connectionId === event.connectionId
      && entry.attemptId === event.attemptId
      && samePeer(entry.remotePeerId, event.remotePeerId);
  }

  private peerCandidates(connection: BitfsConnection): SessionEntry[] {
    return [...this.sessions.values()].filter(entry => !entry.closed
      && entry.direction === "inbound"
      && samePeer(entry.remotePeerId, connection.remotePeer));
  }

  private uniqueInboundPeerEntry(connection: BitfsConnection): SessionEntry | undefined {
    const candidates = this.peerCandidates(connection);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private bindConnection(entry: SessionEntry, connection: BitfsConnection, verified: boolean): boolean {
    const owner = this.connectionOwners.get(connection);
    if (owner != null && owner !== entry) return false;
    if (entry.connection != null && entry.connection !== connection) return false;
    entry.connection = connection;
    this.retiredConnections.delete(connection);
    if (verified) entry.connectionVerified = true;
    this.connectionOwners.set(connection, entry);
    this.connectionIdOwners.set(entry.connectionId, entry);
    this.attemptOwners.set(entry.attemptId, entry);
    return true;
  }

  private takePending(connection: BitfsConnection): BitfsStreamLike[] {
    const pending = this.pendingInbound.get(connection);
    if (pending == null) return [];
    this.pendingInbound.delete(connection);
    return pending.streams;
  }

  private takePendingControl(connection: BitfsConnection): BitfsStreamLike | undefined {
    const pending = this.pendingInboundControls.get(connection);
    if (pending == null) return undefined;
    this.pendingInboundControls.delete(connection);
    return pending.stream;
  }

  private async onDialResult(entry: SessionEntry, result: Awaited<ReturnType<WebRTCInterconnectDialer["dial"]>>): Promise<void> {
    const resultPeer = result.remotePeerId ?? result.connection.remotePeer;
    const matches = result.connectionId === entry.connectionId
      && result.attemptId === entry.attemptId
      && (resultPeer == null || samePeer(entry.remotePeerId, resultPeer));
    if (!matches) {
      await closeConnectionWithin(result.connection);
      throw new Error("BitFS WebRTC dial connection relation does not match the session");
    }
    if (entry.closed) {
      await closeConnectionWithin(result.connection);
      return;
    }
    if (!this.bindConnection(entry, result.connection, true)) {
      if (!this.connectionOwners.has(result.connection)) await closeConnectionWithin(result.connection);
      throw new Error("BitFS WebRTC dial connection is already owned");
    }
    await this.install(entry, result.connection);
  }

  private async install(entry: SessionEntry, connection: BitfsConnection): Promise<void> {
    if (entry.closed) return;
    if (entry.connection != null && entry.connection !== connection) throw new Error("BitFS WebRTC connection is not assigned to the session");
    if (!entry.connectionVerified && !this.bindConnection(entry, connection, true)) throw new Error("BitFS WebRTC connection is already owned");
    if (entry.installPromise != null) return await entry.installPromise;
    const install = (async () => {
      if (entry.protocol === "streamseed-control") {
        await this.installControlStream(entry, connection);
        return;
      }
      const stream = await connection.newStream(BITFS_PROTOCOL_ID, { signal: entry.controller.signal });
      const typedStream = stream as unknown as BitfsStreamLike;
      if (entry.closed || this.connectionOwners.get(connection) !== entry) {
        this.abortStream(typedStream, "BitFS WebRTC session closed while opening stream");
        throw new Error("BitFS WebRTC session is closed");
      }
      entry.stream = typedStream;
      this.attachStreamMeter(entry);
      if (entry.firstFrame != null) {
        const firstWrite = entry.sendQueue.catch(() => undefined).then(async () => {
          if (entry.closed) throw new Error("BitFS WebRTC session is not open");
          await this.writeFrame(entry, entry.firstFrame!);
        });
        entry.sendQueue = firstWrite.catch(() => undefined);
        await firstWrite;
        if (parse(entry.firstFrame).kind === 1 && !entry.closed) {
          await this.options.emit({ type: "bitfs-webrtc-quote-sent", sessionId: entry.sessionId,
            webrtcSessionId: entry.webrtcSessionId, ownerRunGeneration: entry.ownerRunGeneration });
        }
      }
      if (entry.closed) throw new Error("BitFS WebRTC session is closed");
      entry.ready.resolve(entry);
      this.startReadLoop(entry);
    })();
    entry.installPromise = install;
    try {
      await install;
    } catch (error) {
      if (entry.installPromise === install) entry.installPromise = undefined;
      throw error;
    }
  }

  private installControlStream(entry: SessionEntry, connection: BitfsConnection): Promise<void> {
    return (async () => {
      const stream = await connection.newStream(CONTROL_PROTOCOL_ID, { signal: entry.controller.signal });
      const typedStream = stream as unknown as BitfsStreamLike;
      if (entry.closed || this.connectionOwners.get(connection) !== entry) {
        this.abortStream(typedStream, "StreamSeed control session closed while opening stream");
        throw new Error("StreamSeed control session is closed");
      }
      const control: StreamSeedControlEntry = {
        sessionId: entry.sessionId,
        webrtcSessionId: entry.webrtcSessionId,
        connectionId: entry.connectionId,
        ownerRunGeneration: entry.ownerRunGeneration,
        remotePublicKeyHex: entry.publicKeyHex,
        connection,
        stream: typedStream,
        controller: entry.controller,
        sendQueue: Promise.resolve(),
        queuedSendBytes: 0,
        closed: false,
      };
      this.registerControl(control);
      entry.stream = typedStream;
      if (entry.firstFrame != null) await this.writeControlFrame(control, entry.firstFrame);
      if (entry.closed) throw new Error("StreamSeed control session is closed");
      if (!entry.closed) await this.options.emit({ type: "bitfs-webrtc-quote-sent", sessionId: entry.sessionId,
        webrtcSessionId: entry.webrtcSessionId, ownerRunGeneration: entry.ownerRunGeneration });
      entry.ready.resolve(entry);
      this.startControlReadLoop(control);
    })();
  }

  private onInboundStreamSeedControl(stream: BitfsStream, connection: BitfsConnection): void {
    const typedStream = stream as unknown as BitfsStreamLike;
    if (this.disposed) {
      this.abortStream(typedStream, "BitFS WebRTC runtime is disposed");
      return;
    }
    let remotePublicKeyHex: string;
    try {
      const authenticated = authenticateConnection(connection);
      if (authenticated.publicKey.byteLength !== 33) throw new Error("StreamSeed control requires a compressed secp256k1 remote key");
      remotePublicKeyHex = bytesToHex(authenticated.publicKey);
    } catch {
      this.abortStream(typedStream, "StreamSeed control connection is not authenticated");
      return;
    }
    const owner = this.connectionOwners.get(connection);
    if (owner && owner.protocol === "streamseed-control" && owner.direction === "inbound") {
      try { this.attachInboundControl(owner, typedStream, connection); }
      catch { this.abortStream(typedStream, "StreamSeed control stream relation is invalid"); }
      return;
    }
    const candidates = new Set(this.peerCandidates(connection).filter(entry => entry.protocol === "streamseed-control"
      && (entry.connection == null || entry.connection === connection)));
    if (candidates.size === 1) {
      const entry = [...candidates][0]!;
      try {
        if (this.bindConnection(entry, connection, true)) this.attachInboundControl(entry, typedStream, connection);
        else this.abortStream(typedStream, "StreamSeed control connection is already owned");
      } catch { this.abortStream(typedStream, "StreamSeed control stream relation is invalid"); }
      return;
    }
    if (candidates.size === 0) {
      const connectionId = connection.id;
      if (this.streamSeedControlConnections.has(connectionId)) {
        this.abortStream(typedStream, "StreamSeed control stream already exists for this connection");
        return;
      }
      const control: StreamSeedControlEntry = {
        sessionId: `streamseed-control-${connectionId}`,
        webrtcSessionId: connectionId,
        connectionId,
        ownerRunGeneration: this.options.ownerRunGeneration,
        remotePublicKeyHex,
        connection,
        stream: typedStream,
        controller: new AbortController(),
        sendQueue: Promise.resolve(),
        queuedSendBytes: 0,
        closed: false,
      };
      this.registerControl(control);
      this.startControlReadLoop(control);
      return;
    }
    if (this.pendingInboundControls.size >= MAX_PENDING_INBOUND_CONNECTIONS) {
      this.abortStream(typedStream, "StreamSeed pending control stream limit reached");
      return;
    }
    this.pendingInboundControls.set(connection, { stream: typedStream, candidates });
  }

  private attachInboundControl(entry: SessionEntry, stream: BitfsStreamLike, connection: BitfsConnection): void {
    if (entry.closed || entry.direction !== "inbound" || entry.protocol !== "streamseed-control" || entry.stream != null
      || this.sessions.get(entry.sessionId) !== entry) {
      this.abortStream(stream, "StreamSeed control stream does not belong to the accepted offer");
      return;
    }
    if (!this.bindConnection(entry, connection, true)) throw new Error("StreamSeed control connection is already owned");
    const control: StreamSeedControlEntry = {
      sessionId: entry.sessionId,
      webrtcSessionId: entry.webrtcSessionId,
      connectionId: entry.connectionId,
      ownerRunGeneration: entry.ownerRunGeneration,
      remotePublicKeyHex: entry.publicKeyHex,
      connection,
      stream,
      controller: entry.controller,
      sendQueue: Promise.resolve(),
      queuedSendBytes: 0,
      closed: false,
    };
    this.registerControl(control);
    entry.stream = stream;
    this.attachStreamMeter(entry);
    entry.ready.resolve(entry);
    this.startControlReadLoop(control);
  }

  private registerControl(control: StreamSeedControlEntry): void {
    if (this.streamSeedControls.has(control.sessionId) || this.streamSeedControlConnections.has(control.connectionId)) {
      throw new Error("StreamSeed control relation is already registered");
    }
    this.streamSeedControls.set(control.sessionId, control);
    this.streamSeedControlConnections.set(control.connectionId, control);
  }

  async sendControl(sessionId: string, frame: Uint8Array): Promise<void> {
    const control = this.streamSeedControls.get(sessionId);
    if (!control || control.closed) throw new Error("StreamSeed control stream is not open");
    const bytes = frame.slice();
    this.assertControlFrameSize(bytes);
    const queued = bytes.byteLength + uvarintSize(bytes.byteLength);
    this.reserveControlSend(control, queued);
    const operation = control.sendQueue.catch(() => undefined).then(async () => {
      if (control.closed) throw new Error("StreamSeed control stream is not open");
      await this.writeControlFrame(control, bytes);
    });
    control.sendQueue = operation.catch(() => undefined);
    try { await operation; }
    finally { control.queuedSendBytes = Math.max(0, control.queuedSendBytes - queued); }
  }

  async failControl(sessionId: string, reason = "malformed_control"): Promise<void> {
    const control = this.streamSeedControls.get(sessionId);
    if (control) await this.closeControlEntry(control, reason, true, false);
  }

  expectNodeOnControl(controlSessionId: string, nodeSessionId: string): void {
    const expected = this.expectedInboundNodeSessions.get(controlSessionId) ?? new Set<string>();
    if (!nodeSessionId || nodeSessionId.length > 160 || expected?.has(nodeSessionId)) throw new Error("StreamSeed expected node session id is invalid or duplicate");
    expected.add(nodeSessionId);
    this.expectedInboundNodeSessions.set(controlSessionId, expected);
  }

  async openNodeOnControl(controlSessionId: string, input: {
    sessionId: string;
    firstFrame: Uint8Array;
    signal?: AbortSignal;
  }): Promise<void> {
    const control = this.streamSeedControls.get(controlSessionId);
    if (!control || control.closed) throw new Error("StreamSeed control stream is not open");
    if (this.streamSeedNodes.has(input.sessionId)) throw new Error("StreamSeed node stream session id already exists");
    if (this.streamSeedNodes.size >= 128) throw new Error("StreamSeed node stream limit reached");
    input.signal?.throwIfAborted();
    const first = parse(input.firstFrame.slice()).bytes();
    this.assertFrameSize(first);
    const stream = await control.connection.newStream(BITFS_PROTOCOL_ID, { signal: input.signal ?? control.controller.signal });
    const typedStream = stream as unknown as BitfsStreamLike;
    const node: StreamSeedNodeEntry = {
      sessionId: input.sessionId,
      webrtcSessionId: control.webrtcSessionId,
      connectionId: control.connectionId,
      ownerRunGeneration: control.ownerRunGeneration,
      remotePublicKeyHex: control.remotePublicKeyHex,
      control,
      stream: typedStream,
      controller: new AbortController(),
      sendQueue: Promise.resolve(),
      queuedSendBytes: 0,
      closed: false,
    };
    this.streamSeedNodes.set(node.sessionId, node);
    const meter = this.options.streamMeter?.({ sessionId: node.sessionId, webrtcSessionId: node.webrtcSessionId, direction: "outbound" });
    if (meter) setStreamFrameMeter(typedStream as unknown as Parameters<typeof setStreamFrameMeter>[0], meter);
    try {
      if (typedStream.writableNeedsDrain) await waitForDrain(typedStream, input.signal ?? control.controller.signal);
      if (!writeArtifact(typedStream as unknown as Parameters<typeof writeArtifact>[0], parse(first))) {
        await waitForDrain(typedStream, input.signal ?? control.controller.signal);
      }
      this.startNodeReadLoop(node);
    } catch (error) {
      await this.closeNodeEntry(node, "stream_error", false);
      throw error;
    }
  }

  async sendNode(sessionId: string, frame: Uint8Array): Promise<void> {
    const node = this.streamSeedNodes.get(sessionId);
    if (!node || node.closed) throw new Error("StreamSeed node stream is not open");
    const artifact = parse(frame.slice());
    const bytes = artifact.bytes();
    this.assertFrameSize(bytes);
    const queued = bytes.byteLength + uvarintSize(bytes.byteLength);
    this.reserveControlSend(node, queued);
    const operation = node.sendQueue.catch(() => undefined).then(async () => {
      if (node.closed) throw new Error("StreamSeed node stream is not open");
      if (node.stream.writableNeedsDrain) await waitForDrain(node.stream, node.controller.signal);
      if (!writeArtifact(node.stream as unknown as Parameters<typeof writeArtifact>[0], artifact)) await waitForDrain(node.stream, node.controller.signal);
    });
    node.sendQueue = operation.catch(() => undefined);
    try { await operation; }
    finally { node.queuedSendBytes = Math.max(0, node.queuedSendBytes - queued); }
  }

  async closeNode(sessionId: string, reason = "closed"): Promise<void> {
    for (const [controlId, expected] of this.expectedInboundNodeSessions) {
      if (expected.delete(sessionId) && expected.size === 0) this.expectedInboundNodeSessions.delete(controlId);
    }
    const node = this.streamSeedNodes.get(sessionId);
    if (node) await this.closeNodeEntry(node, reason, true);
  }

  private startControlReadLoop(control: StreamSeedControlEntry): void {
    void this.readControlLoop(control);
  }

  private async readControlLoop(control: StreamSeedControlEntry): Promise<void> {
    let reason = "remote_closed";
    try {
      for await (const frame of readUvarintFrames(control.stream as unknown as Parameters<typeof readUvarintFrames>[0], {
        signal: control.controller.signal,
        maxInboundFrameBytes: MAX_CONTROL_MESSAGE_BYTES,
        maxBufferedBytes: MAX_CONTROL_MESSAGE_BYTES + 10,
        maxBufferedFrames: 16,
      })) {
        if (control.closed || this.streamSeedControls.get(control.sessionId) !== control) return;
        this.assertControlFrameSize(frame);
        await this.options.emit({
          type: "bitfs-webrtc-streamseed-control-frame",
          sessionId: control.sessionId,
          webrtcSessionId: control.webrtcSessionId,
          connectionId: control.connectionId,
          ownerRunGeneration: control.ownerRunGeneration,
          remotePublicKeyHex: control.remotePublicKeyHex,
          frame: frame.slice(),
        }, [frame.buffer]);
      }
    } catch {
      reason = control.controller.signal.aborted || control.closed ? "local_closed" : "stream_error";
    }
    // A malformed control frame closes only the control stream. Existing Node
    // streams on the authenticated connection remain independent.
    await this.closeControlEntry(control, reason, true, false);
  }

  private async writeControlFrame(control: StreamSeedControlEntry, frame: Uint8Array): Promise<void> {
    if (control.closed) throw new Error("StreamSeed control stream is not open");
    if (control.controller.signal.aborted) throw normalizeError(control.controller.signal.reason, "StreamSeed control stream is closed", "AbortError");
    if (control.stream.writableNeedsDrain) await waitForDrain(control.stream, control.controller.signal);
    if (control.closed) throw new Error("StreamSeed control stream is not open");
    if (!writeUvarintFrame(control.stream as unknown as Parameters<typeof writeUvarintFrame>[0], frame)) {
      await waitForDrain(control.stream, control.controller.signal);
    }
  }

  private startNodeReadLoop(node: StreamSeedNodeEntry): void {
    void this.readNodeLoop(node);
  }

  private async readNodeLoop(node: StreamSeedNodeEntry): Promise<void> {
    let reason = "remote_closed";
    try {
      for await (const artifact of readArtifacts(node.stream as unknown as Parameters<typeof readArtifacts>[0], {
        signal: node.controller.signal,
        maxInboundFrameBytes: MAX_WIRE_FRAME_BYTES,
        maxBufferedBytes: MAX_WIRE_FRAME_BYTES + 10,
        maxBufferedFrames: 64,
      })) {
        if (node.closed || this.streamSeedNodes.get(node.sessionId) !== node) return;
        const frame = artifact.bytes();
        await this.options.emit({
          type: "bitfs-webrtc-streamseed-node-frame",
          sessionId: node.sessionId,
          webrtcSessionId: node.webrtcSessionId,
          connectionId: node.connectionId,
          ownerRunGeneration: node.ownerRunGeneration,
          remotePublicKeyHex: node.remotePublicKeyHex,
          frame,
        }, [frame.buffer]);
      }
    } catch {
      reason = node.controller.signal.aborted || node.closed ? "local_closed" : "stream_error";
    }
    await this.closeNodeEntry(node, reason, true);
  }

  private async closeControlEntry(control: StreamSeedControlEntry, reason: string, notify: boolean, closeConnection: boolean): Promise<void> {
    if (control.closed) {
      if (control.closePromise != null) await control.closePromise;
      return;
    }
    control.closed = true;
    if (this.streamSeedControls.get(control.sessionId) === control) this.streamSeedControls.delete(control.sessionId);
    if (this.streamSeedControlConnections.get(control.connectionId) === control) this.streamSeedControlConnections.delete(control.connectionId);
    this.expectedInboundNodeSessions.delete(control.sessionId);
    const accepted = this.sessions.get(control.sessionId);
    if (accepted && accepted.protocol === "streamseed-control" && !accepted.closed) {
      accepted.closed = true;
      this.sessions.delete(accepted.sessionId);
      this.detachEntry(accepted);
      try { accepted.abortCleanup?.(); } catch { }
      accepted.ready.reject(new Error("StreamSeed control session closed"));
    }
    try { control.controller.abort(new DOMException("StreamSeed control stream closed", "AbortError")); } catch { }
    const work = (async () => {
      this.abortStream(control.stream, "StreamSeed control stream closed");
      await Promise.all([
        closeStreamWithin(control.stream),
        ...(closeConnection ? [closeConnectionWithin(control.connection)] : []),
      ]);
      if (notify) await emitWithin(this.options.emit, {
        type: "bitfs-webrtc-streamseed-control-closed",
        sessionId: control.sessionId,
        webrtcSessionId: control.webrtcSessionId,
        connectionId: control.connectionId,
        ownerRunGeneration: control.ownerRunGeneration,
        reason: /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : "stream_error",
      });
    })();
    control.closePromise = work;
    await work;
    if (!closeConnection && ![...this.streamSeedNodes.values()].some(node => node.control === control)) {
      await closeConnectionWithin(control.connection);
    }
  }

  private async closeNodeEntry(node: StreamSeedNodeEntry, reason: string, notify: boolean): Promise<void> {
    if (node.closed) {
      if (node.closePromise != null) await node.closePromise;
      return;
    }
    node.closed = true;
    this.streamSeedNodes.delete(node.sessionId);
    node.controller.abort(new DOMException("StreamSeed node stream closed", "AbortError"));
    const work = (async () => {
      this.abortStream(node.stream, "StreamSeed node stream closed");
      await closeStreamWithin(node.stream);
      if (notify) await emitWithin(this.options.emit, {
        type: "bitfs-webrtc-streamseed-node-closed",
        sessionId: node.sessionId,
        webrtcSessionId: node.webrtcSessionId,
        connectionId: node.connectionId,
        ownerRunGeneration: node.ownerRunGeneration,
        reason: /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : "stream_error",
      });
    })();
    node.closePromise = work;
    await work;
    if (node.control.closed && ![...this.streamSeedNodes.values()].some(other => other.control === node.control)) {
      await closeConnectionWithin(node.control.connection);
    }
  }

  private reserveControlSend(entry: { queuedSendBytes: number }, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_QUEUED_SEND_BYTES
      || entry.queuedSendBytes > MAX_QUEUED_SEND_BYTES - bytes) {
      throw new Error("StreamSeed stream send queue limit reached");
    }
    entry.queuedSendBytes += bytes;
  }

  private assertControlFrameSize(frame: Uint8Array): void {
    if (frame.byteLength === 0 || frame.byteLength > MAX_CONTROL_MESSAGE_BYTES) throw new Error("StreamSeed control frame size is invalid");
  }

  private attachStreamMeter(entry: SessionEntry): void {
    if (entry.stream == null) return;
    const meter = this.options.streamMeter?.({
      sessionId: entry.sessionId,
      webrtcSessionId: entry.webrtcSessionId,
      direction: entry.direction,
    });
    if (meter != null) setStreamFrameMeter(entry.stream as unknown as Parameters<typeof setStreamFrameMeter>[0], meter);
  }

  private async attachInbound(entry: SessionEntry, stream: BitfsStreamLike): Promise<void> {
    if (entry.closed || entry.direction !== "inbound" || entry.stream != null) {
      this.abortStream(stream, "BitFS WebRTC stream is already attached");
      return;
    }
    entry.stream = stream;
    this.attachStreamMeter(entry);
    if (entry.firstFrame != null) await this.writeFrame(entry, entry.firstFrame);
    if (entry.closed) throw new Error("BitFS WebRTC session is closed");
    entry.ready.resolve(entry);
    this.startReadLoop(entry);
  }

  private startReadLoop(entry: SessionEntry): void {
    if (entry.readerStarted || entry.stream == null) return;
    entry.readerStarted = true;
    void this.readLoop(entry);
  }

  private async readLoop(entry: SessionEntry): Promise<void> {
    if (entry.stream == null) return;
    try {
      for await (const artifact of readArtifacts(entry.stream as unknown as Parameters<typeof readArtifacts>[0], {
        signal: entry.controller.signal,
        maxInboundFrameBytes: MAX_WIRE_FRAME_BYTES,
        maxBufferedBytes: MAX_WIRE_FRAME_BYTES + 10,
        maxBufferedFrames: 64
      })) {
        if (entry.closed) continue;
        if (this.sessions.get(entry.sessionId) !== entry) return;
        const frame = artifact.bytes();
        if (frame.byteLength === 0 || frame.byteLength > MAX_WIRE_FRAME_BYTES) throw new Error("BitFS WebRTC frame size is invalid");
        const exact = parse(frame.slice()).bytes();
        if (exact.byteLength !== frame.byteLength || exact.some((byte, index) => byte !== frame[index])) throw new Error("Non-canonical BitFS Artifact");
        await this.options.emit({
          type: "bitfs-webrtc-frame",
          sessionId: entry.sessionId,
          webrtcSessionId: entry.webrtcSessionId,
          ownerRunGeneration: entry.ownerRunGeneration,
          frame: exact,
          direction: entry.direction,
          receivedAt: Date.now()
        }, [exact.buffer]);
      }
      entry.remoteEnd.resolve(true);
      traceDev("keymaster.bitfs.webrtc", "close.remote-eof", () => ({ sessionId: entry.sessionId }));
      if (!entry.closed) await this.closeEntry(entry, "remote_closed", true);
    } catch (error) {
      entry.remoteEnd.resolve(false);
      if (entry.closed) return;
      this.reportError(entry, error);
      await this.closeEntry(entry, "stream_error", true, error);
    }
  }

  private async writeFrame(entry: SessionEntry, frame: Uint8Array): Promise<void> {
    if (entry.closed || entry.stream == null) throw new Error("BitFS WebRTC stream is not open");
    const artifact = parse(frame.slice());
    this.assertFrameSize(artifact.bytes());
    await this.writeArtifactAndWait(entry, artifact);
  }

  private async writeArtifactAndWait(entry: SessionEntry, artifact: BitfsArtifact): Promise<void> {
    if (entry.closed || entry.stream == null) throw new Error("BitFS WebRTC stream is not open");
    if (entry.stream.writableNeedsDrain) await waitForDrain(entry.stream, entry.controller.signal);
    if (entry.closed || entry.stream == null) throw new Error("BitFS WebRTC stream is not open");
    if (entry.controller.signal.aborted) throw normalizeError(entry.controller.signal.reason, "BitFS WebRTC stream is closed", "AbortError");
    if (!writeArtifact(entry.stream as unknown as Parameters<typeof writeArtifact>[0], artifact)) {
      await waitForDrain(entry.stream, entry.controller.signal);
    }
  }

  private assertFrameSize(frame: Uint8Array): void {
    if (frame.byteLength === 0 || frame.byteLength > MAX_WIRE_FRAME_BYTES) throw new Error("BitFS WebRTC frame size is invalid");
  }

  private reserveSend(entry: SessionEntry, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_QUEUED_SEND_BYTES
      || entry.queuedSendBytes > MAX_QUEUED_SEND_BYTES - bytes) {
      throw new Error("BitFS WebRTC send queue limit reached");
    }
    entry.queuedSendBytes += bytes;
  }

  private async waitReady(entry: SessionEntry, signal?: AbortSignal): Promise<void> {
    if (entry.closed) throw new Error("BitFS WebRTC session is not open");
    const signals = new Set<AbortSignal>([entry.controller.signal]);
    if (signal != null) signals.add(signal);
    await waitAbortable(entry.ready.promise, signals, this.signalTimeoutMs(), "BitFS WebRTC connection timed out");
  }

  private signalTimeoutMs(): number {
    const value = this.options.signalTimeoutMs ?? DEFAULT_SIGNAL_TIMEOUT_MS;
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_SIGNAL_TIMEOUT_MS;
  }

  private toEnvelope(entry: SessionEntry, signal: WebRTCInterconnectSignal): WebRTCInterconnectEnvelope {
    const sequence = entry.remoteSequence++;
    return {
      connectionId: entry.connectionId,
      attemptId: entry.attemptId,
      from: entry.remotePeerId.toString(),
      to: entry.localPeerId.toString(),
      sequence,
      expiresAtMs: Date.now() + 120_000,
      signal
    };
  }

  private toSdkSignal(signal: Record<string, unknown>): WebRTCInterconnectSignal {
    if (signal.type === "answer" && typeof signal.sdp === "string") return { type: "answer", sdp: signal.sdp };
    if (signal.type === "offer" && typeof signal.sdp === "string") return { type: "offer", sdp: signal.sdp };
    if (signal.type === "end-of-candidates") return { type: "end-of-candidates" };
    if (signal.type === "ice-candidate") {
      const candidate = signal.candidate;
      if (candidate == null || typeof candidate !== "object") return { type: "ice-candidate", candidate: null };
      const value = candidate as Record<string, unknown>;
      if (typeof value.candidate !== "string") throw new Error("BitFS WebRTC ICE candidate is invalid");
      return {
        type: "ice-candidate",
        candidate: {
          candidate: value.candidate,
          sdpMid: typeof value.sdp_mid === "string" ? value.sdp_mid : null,
          sdpMLineIndex: typeof value.sdp_m_line_index === "number" ? value.sdp_m_line_index : null,
          ...(typeof value.username_fragment === "string" ? { usernameFragment: value.username_fragment } : {})
        }
      };
    }
    throw new Error("BitFS WebRTC signal type is invalid");
  }

  private assertEntryRelation(entry: SessionEntry, requestMessageId: string, webrtcSessionId: string, publicKeyHex: string, ownerRunGeneration: string): void {
    if (entry.requestMessageId !== requestMessageId || entry.webrtcSessionId !== webrtcSessionId || entry.publicKeyHex !== publicKeyHex.toLowerCase() || entry.ownerRunGeneration !== ownerRunGeneration) {
      throw new Error("BitFS WebRTC signal relation does not match the session");
    }
  }

  private assertOpen(sessionId: string, ownerRunGeneration: string, signal?: AbortSignal): void {
    if (this.disposed) throw new Error("BitFS WebRTC runtime is disposed");
    if (signal?.aborted) throw new DOMException("BitFS WebRTC setup was cancelled", "AbortError");
    if (!sessionId || sessionId.length > 128) throw new TypeError("BitFS WebRTC session id is invalid");
    if (ownerRunGeneration !== this.options.ownerRunGeneration) throw new Error("BitFS WebRTC owner generation changed");
  }

  private reportError(entry: SessionEntry, error: unknown): void {
    try {
      this.options.onError?.(error, { sessionId: entry.sessionId, webrtcSessionId: entry.webrtcSessionId, direction: entry.direction });
    } catch {
    }
  }

  private reportConnectionError(event: WebRTCInterconnectConnectionEvent, error: unknown): void {
    const entry = this.connectionOwners.get(event.connection)
      ?? this.connectionIdOwners.get(event.connectionId)
      ?? this.attemptOwners.get(event.attemptId);
    if (entry) this.reportError(entry, error);
  }

  private async closeEntry(entry: SessionEntry, reason: string, notify: boolean, error?: unknown): Promise<void> {
    if (entry.closed) {
      if (entry.closePromise != null) await entry.closePromise;
      return;
    }
    entry.closed = true;
    this.sessions.delete(entry.sessionId);
    this.detachEntry(entry);
    this.cleanupPendingForEntry(entry);
    try { entry.abortCleanup?.(); } catch { }
    const graceful = entry.protocol === "bitfs" && (reason === "buyer_stopped" || reason === "remote_closed")
      && entry.stream !== undefined && entry.connection !== undefined;
    const closeReason = new DOMException("BitFS WebRTC session closed", "AbortError");
    if (!graceful) entry.controller.abort(closeReason);
    entry.ready.reject(new Error("BitFS WebRTC session closed"));
    const work = (async () => {
      if (entry.protocol === "streamseed-control") {
        const control = this.streamSeedControls.get(entry.sessionId);
        if (control) {
          await Promise.all([...this.streamSeedNodes.values()].filter(node => node.control === control).map(node => this.closeNodeEntry(node, reason, false)));
          await this.closeControlEntry(control, reason, false, false);
        }
      }
      const closedCleanly = graceful && await closeBitfsWithPeer(entry, reason === "remote_closed");
      if (!closedCleanly) {
        this.abortStream(entry.stream, "BitFS WebRTC session closed");
        this.abortConnection(entry.connection, "BitFS WebRTC session closed");
        await Promise.all([closeStreamWithin(entry.stream), closeConnectionWithin(entry.connection)]);
      }
      if (graceful) entry.controller.abort(closeReason);
      if (notify) {
        await emitWithin(this.options.emit, {
          type: "bitfs-webrtc-session-closed",
          sessionId: entry.sessionId,
          webrtcSessionId: entry.webrtcSessionId,
          ownerRunGeneration: entry.ownerRunGeneration,
          reason: /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : "transport_error",
          ...(error === undefined ? {} : {
            errorCode: typeof error === "object" && error != null && "code" in error && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "UNKNOWN",
            errorMessage: error instanceof Error ? error.message : String(error),
            errorName: error instanceof Error ? error.name : typeof error
          })
        });
      }
    })();
    entry.closePromise = work;
    this.closing.set(entry.sessionId, work);
    try {
      await work;
    } finally {
      if (this.closing.get(entry.sessionId) === work) this.closing.delete(entry.sessionId);
    }
  }

  private detachEntry(entry: SessionEntry): void {
    if (this.connectionIdOwners.get(entry.connectionId) === entry) this.connectionIdOwners.delete(entry.connectionId);
    if (this.attemptOwners.get(entry.attemptId) === entry) this.attemptOwners.delete(entry.attemptId);
    if (entry.connection != null && this.connectionOwners.get(entry.connection) === entry) {
      this.retiredConnections.add(entry.connection);
      this.connectionOwners.delete(entry.connection);
    }
    try { entry.unregister(); } catch { }
  }

  private cleanupPendingForEntry(entry: SessionEntry): void {
    for (const [connection, pending] of this.pendingInbound) {
      if (pending.candidates.delete(entry) || pending.connection === entry.connection || pending.candidates.size === 0) {
        this.pendingInbound.delete(connection);
        this.abortStreams(pending.streams, "BitFS WebRTC pending stream was closed");
      }
    }
    for (const [connection, pending] of this.pendingInboundControls) {
      if (pending.candidates.delete(entry) || pending.candidates.size === 0) {
        this.pendingInboundControls.delete(connection);
        this.abortStream(pending.stream, "StreamSeed pending control stream was closed");
      }
    }
  }

  private abortAllPending(reason: string): void {
    for (const pending of this.pendingInbound.values()) this.abortStreams(pending.streams, reason);
    this.pendingInbound.clear();
    for (const pending of this.pendingInboundControls.values()) this.abortStream(pending.stream, reason);
    this.pendingInboundControls.clear();
  }

  private abortStreams(streams: readonly BitfsStreamLike[], reason: string): void {
    for (const stream of streams) this.abortStream(stream, reason);
  }

  private abortStream(stream: BitfsStreamLike | undefined, reason: string): void {
    if (stream == null) return;
    try { stream.abort(new Error(reason)); } catch { }
  }

  private abortConnection(connection: BitfsConnection | undefined, reason: string): void {
    if (connection == null) return;
    try { connection.abort(new Error(reason)); } catch { }
  }
}

async function closeBitfsWithPeer(entry: SessionEntry, peerInitiated: boolean): Promise<boolean> {
  const stream = entry.stream!;
  const connection = entry.connection!;
  const startedAt = performance.now();
  const signal = AbortSignal.timeout(GRACEFUL_CLOSE_TIMEOUT_MS);
  const peerDisconnected = deferred<void>();
  const onClose = () => peerDisconnected.resolve();
  if (peerInitiated) {
    connection.addEventListener("close", onClose);
    if (connection.status === "closed") onClose();
  }
  let result = "failed";
  try {
    const handshake = (async () => {
      // Yamux FIN closes the local write side. The peer answers with its own FIN.
      await stream.close();
      traceDev("keymaster.bitfs.webrtc", "close.write-finished", () => ({ sessionId: entry.sessionId }));
      if (!await entry.remoteEnd.promise) throw new Error("BitFS stream ended without peer EOF");
      signal.throwIfAborted();
      // Let the initiator observe our FIN before closing the underlying connection.
      if (peerInitiated) await peerDisconnected.promise;
      else await connection.close({ signal });
    })();
    await waitAbortable(handshake, new Set([signal]), GRACEFUL_CLOSE_TIMEOUT_MS, "BitFS shutdown handshake timed out");
    result = "closed";
    return true;
  } catch {
    result = signal.aborted ? "timed-out" : "failed";
    return false;
  } finally {
    if (peerInitiated) connection.removeEventListener("close", onClose);
    traceDev("keymaster.bitfs.webrtc", "close.handshake", () => ({
      sessionId: entry.sessionId, peerInitiated, result,
      durationMs: Math.round(performance.now() - startedAt), timeoutMs: GRACEFUL_CLOSE_TIMEOUT_MS,
    }));
  }
}

async function closeHostHandler(host: BitfsWebRtcHost, protocol: string): Promise<void> {
  await settleWithin(Promise.resolve().then(() => host.unhandle(protocol)), TEARDOWN_TIMEOUT_MS);
}

async function closeStreamWithin(stream: BitfsStreamLike | undefined): Promise<void> {
  if (stream == null) return;
  const settled = await settleWithin(Promise.resolve().then(() => stream.close()), TEARDOWN_TIMEOUT_MS);
  if (!settled) abortStreamAfterTimeout(stream);
}

async function closeConnectionWithin(connection: BitfsConnection | undefined): Promise<void> {
  if (connection == null) return;
  const settled = await settleWithin(Promise.resolve().then(() => connection.close()), TEARDOWN_TIMEOUT_MS);
  if (!settled) {
    try { connection.abort(new Error("BitFS WebRTC connection close timed out")); } catch { }
  }
}

function abortStreamAfterTimeout(stream: BitfsStreamLike): void {
  try { stream.abort(new Error("BitFS WebRTC stream close timed out")); } catch { }
}

async function emitWithin(
  emit: (event: BitfsWebRtcStreamEvent, transfer?: Transferable[]) => Promise<void> | void,
  event: BitfsWebRtcStreamEvent,
): Promise<void> {
  await settleWithin(Promise.resolve().then(() => emit(event)), TEARDOWN_TIMEOUT_MS);
}

async function settleWithin(operation: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return await new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    operation.then(() => finish(true), () => finish(true));
  });
}

async function waitAbortable<T>(promise: Promise<T>, signals: ReadonlySet<AbortSignal>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  void promise.catch(() => undefined);
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanups: Array<() => void> = [];
    const finish = (error?: unknown, value?: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
      if (error === undefined) resolve(value as T);
      else reject(normalizeError(error, timeoutMessage));
    };
    const timer = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);
    for (const signal of signals) {
      if (settled) break;
      const onAbort = (): void => finish(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      const cleanup = (): void => signal.removeEventListener("abort", onAbort);
      cleanups.push(cleanup);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
    promise.then(value => finish(undefined, value), error => finish(error));
  });
}

async function waitForDrain(stream: BitfsStreamLike, signal: AbortSignal): Promise<void> {
  if (!stream.writableNeedsDrain) return;
  if (streamClosed(stream)) throw new Error("stream closed while waiting for drain");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      stream.removeEventListener("drain", onDrain);
      stream.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === undefined) resolve();
      else reject(normalizeError(error, "stream closed while waiting for drain"));
    };
    const onDrain = (): void => {
      if (streamClosed(stream)) finish(new Error("stream closed while waiting for drain"));
      else finish();
    };
    const onClose = (event: Event): void => {
      const value = (event as Event & { error?: unknown }).error;
      finish(value ?? new Error("stream closed while waiting for drain"));
    };
    const onAbort = (): void => finish(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    stream.addEventListener("drain", onDrain);
    if (settled) return;
    stream.addEventListener("close", onClose);
    if (settled) return;
    signal.addEventListener("abort", onAbort, { once: true });
    if (settled) return;
    if (signal.aborted) onAbort();
    else if (streamClosed(stream)) onClose(new Event("close"));
    else if (!stream.writableNeedsDrain) onDrain();
  });
}

function streamClosed(stream: BitfsStreamLike): boolean {
  return stream.status === "closing" || stream.status === "closed" || stream.status === "aborted" || stream.status === "reset" || stream.writeStatus === "closing" || stream.writeStatus === "closed";
}

function samePeer(expected: { equals(other: unknown): boolean; toString(): string }, actual: unknown): boolean {
  if (actual != null && typeof actual === "object" && "equals" in actual && typeof (actual as { equals?: unknown }).equals === "function") {
    return (actual as { equals(other: unknown): boolean }).equals(expected);
  }
  return String(actual) === expected.toString();
}

function uvarintSize(value: number): number {
  let size = 1;
  let remaining = value;
  while (remaining >= 128) {
    remaining = Math.floor(remaining / 128);
    size += 1;
  }
  return size;
}

function normalizeError(value: unknown, fallback: string, name = "Error"): Error {
  if (value instanceof Error) return value;
  const error = new Error(value === undefined ? fallback : String(value));
  error.name = name;
  return error;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
