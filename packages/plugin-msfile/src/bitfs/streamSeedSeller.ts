// StreamSeed 卖方核心：报价、归档声明、NodeRequest 验收和公开通知。
// 网络连接由 Window lane 提供；本模块只依赖已验证输入、持久存储和窄端口。

import type { ChannelPublishParams, ChannelPublishResult, MsFileSellerSettings } from "@keymaster/contracts";
import type { VerifiedHashRequest } from "bsv8-channel-protocol/hash-request";
import { createSellerQuote, sellerTailPriceSatoshis, type Signer } from "bitfs-protocol";
import {
  CONTROL_ERROR_CODES,
  buildControlError,
  buildProgramQuote,
  bytesToHex,
  ControlProtocolError,
  newChannelPublicKey,
  parseDigestHex,
  verifyControl,
  type ControlErrorCode,
  type ControlSigner,
} from "streamseed";
import { bitfsWorkflowFacts } from "./sdk.js";
import type { BitfsJournal } from "./journal.js";
import type { StreamSeedIndex } from "./streamSeedIndex.js";
import type { StreamSeedStore } from "./streamSeedStore.js";

export class StreamSeedSellerError extends Error {
  constructor(readonly code: ControlErrorCode, message: string) {
    super(message);
    this.name = "StreamSeedSellerError";
  }
}

export interface StreamSeedChannelPort {
  ownerPublicKeyHex: string;
  publish?(input: ChannelPublishParams, signal?: AbortSignal): Promise<ChannelPublishResult>;
  publishPublic?(input: ChannelPublishParams, signal?: AbortSignal): Promise<ChannelPublishResult>;
}

export interface StreamSeedNodeSessionInput {
  sessionId: string;
  requestMessageId: string;
  webrtcSessionId: string;
  connectionId: string;
  publicKeyHex: string;
  expectedPeerId: string;
  quoteBytes: Uint8Array;
  seedHashHex: string;
}

export interface StreamSeedSellerDependencies {
  ownerPublicKeyHex: string;
  store: StreamSeedStore;
  index: StreamSeedIndex;
  journal: BitfsJournal;
  signer: Signer;
  controlSigner: ControlSigner;
  settings(): Readonly<MsFileSellerSettings>;
  nowMs(): number;
  canSell(): boolean;
  startNodeSession(input: StreamSeedNodeSessionInput): Promise<boolean>;
}

export interface StreamSeedProgramQuoteResult {
  idHex: string;
  bytes: Uint8Array;
  streamIdHex: string;
  stateRevision: string;
}

export interface StreamSeedControlSendPort {
  send(bytes: Uint8Array): Promise<void>;
}

export interface StreamSeedNodeRequestResult {
  sessionId: string;
  requestIdHex: string;
  replayed: boolean;
}

export function streamSeedNotificationChannel(streamIdHex: string): string {
  return `bsv8.streamseed.v1.${assertHash(streamIdHex)}`;
}

export function createStreamSeedSeller(deps: StreamSeedSellerDependencies) {
  const owner = deps.ownerPublicKeyHex.toLowerCase();

  async function requireProgram(streamIdHex: string, signal?: AbortSignal) {
    try {
      const program = await deps.store.readProgram(streamIdHex, signal);
      if (!program) throw new Error("StreamSeed Program record is missing");
      return program;
    } catch (error) {
      if (isAbort(error)) throw error;
      deps.index.invalidate(streamIdHex);
      if (error instanceof StreamSeedSellerError) throw error;
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.PROGRAM_UNVERIFIED, "StreamSeed Program exact content is unavailable or unverified");
    }
  }

  async function requireNode(streamIdHex: string, nodeId: string, signal?: AbortSignal) {
    try {
      const node = await deps.store.readNode(streamIdHex, nodeId, signal);
      if (!node) throw new Error("StreamSeed Node record is missing");
      return node;
    } catch (error) {
      if (isAbort(error)) throw error;
      deps.index.invalidate(streamIdHex, nodeId);
      if (error instanceof StreamSeedSellerError) throw error;
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed Node exact content is unavailable or unverified");
    }
  }

  async function verifyArchive(streamIdHex: string, endNodeId: string, signal?: AbortSignal): Promise<void> {
    await requireProgram(streamIdHex, signal);
    let previous: { nodeId: string; nodeSeedHashHex: string } | undefined;
    const end = BigInt(endNodeId);
    const rows = deps.index.nodesFor(streamIdHex);
    if (end >= BigInt(rows.length)) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed archive chain is incomplete");
    for (let current = 0n; current <= end; current += 1n) {
      const nodeId = current.toString(10);
      const indexed = deps.index.getNode(streamIdHex, nodeId);
      if (!indexed || indexed.availability !== "available" || deps.index.hasConflict(streamIdHex, nodeId)) {
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed archive chain is incomplete");
      }
      if (deps.index.hasReferenceConflict(streamIdHex, indexed)) {
        deps.index.invalidate(streamIdHex, nodeId);
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed archive contains a conflicting historical reference");
      }
      const node = await requireNode(streamIdHex, nodeId, signal);
      if (node.record.kind === 3 && current !== end) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed archive END is not the chain tail");
      if (current === end && node.record.kind !== 3) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.ARCHIVE_INCOMPLETE, "StreamSeed archive tail is not END");
      const first = node.record.refs[0];
      if (previous && (!first || first.nodeId !== previous.nodeId || first.nodeSeedHashHex !== previous.nodeSeedHashHex)) {
        deps.index.invalidate(streamIdHex, nodeId);
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed archive reference does not match the formal chain");
      }
      previous = { nodeId: node.record.nodeId, nodeSeedHashHex: node.record.nodeSeedHashHex };
    }
  }

  async function quoteProgram(request: VerifiedHashRequest, signal?: AbortSignal): Promise<StreamSeedProgramQuoteResult> {
    if (!deps.canSell()) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed seller is not ready");
    if (request.expires_at_ms <= deps.nowMs()) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "StreamSeed Program demand expired");
    const streamIdHex = request.body.hash.toLowerCase();
    await requireProgram(streamIdHex, signal);
    const state = await deps.store.getStreamState(streamIdHex);
    const indexedEnd = deps.index.archive(streamIdHex);
    let endNode: { nodeId: string; nodeSeedHashHex: string } | undefined;
    if (state?.record.sealed || indexedEnd) {
      const endId = state?.record.sealed && state.record.latestNodeId !== null ? state.record.latestNodeId : indexedEnd?.nodeId;
      if (!endId) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.ARCHIVE_INCOMPLETE, "StreamSeed archive state is incomplete");
      // Never downgrade a previously sealed/corrupt archive to hasEnd=0.
      await verifyArchive(streamIdHex, endId, signal);
      const verifiedEnd = await requireNode(streamIdHex, endId, signal);
      endNode = { nodeId: verifiedEnd.record.nodeId, nodeSeedHashHex: verifiedEnd.record.nodeSeedHashHex };
    }
    const now = deps.nowMs();
    const settings = deps.settings();
    const demandId = decodeMessageID(request.message_id);
    const message = await buildProgramQuote({
      programSeedHash: parseDigestHex(streamIdHex),
      buyerPublicKey: newChannelPublicKey(hexToBytes(request.from_public_key)),
      sellerPublicKey: newChannelPublicKey(hexToBytes(owner)),
      demandId,
      demandDigest: parseDigestHex(request.digest),
      expiresAtMs: BigInt(now + settings.quoteLifetimeSeconds * 1_000),
      fullBlockPriceSatoshis: BigInt(settings.fullBlockPriceSatoshis),
      hasEnd: endNode !== undefined,
      endNodeId: endNode === undefined ? 0n : BigInt(endNode.nodeId),
      endNodeSeedHash: endNode === undefined ? parseDigestHex("0".repeat(64)) : parseDigestHex(endNode.nodeSeedHashHex),
    }, deps.controlSigner, signal);
    const prepared = await deps.store.prepareControlOutbound(message, {
      kind: message.kind,
      streamIdHex,
      peerPublicKeyHex: request.from_public_key,
      demandIdHex: bytesToHex(demandId),
    }, now);
    return { idHex: prepared.idHex, bytes: prepared.bytes, streamIdHex, stateRevision: state?.revision ?? "" };
  }

  async function handleNodeRequest(input: {
    frame: Uint8Array;
    remotePublicKeyHex: string;
    connectionId: string;
    webrtcSessionId: string;
    expectedPeerId: string;
    sendControl: StreamSeedControlSendPort["send"];
    signal?: AbortSignal;
  }): Promise<StreamSeedNodeRequestResult> {
    if (!deps.canSell()) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed seller is not ready");
    const remoteKey = hexToBytes(input.remotePublicKeyHex);
    let message: ReturnType<typeof verifyControl>;
    try {
      message = verifyControl(input.frame, 2, remoteKey);
    } catch (error) {
      throw mapControlError(error);
    }
    const body = message.request;
    if (!body) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.INVALID_BODY, "StreamSeed NodeRequest body is missing");
    const streamIdHex = bytesToHex(body.programSeedHash);
    const buyerPublicKeyHex = bytesToHex(body.buyerPublicKey);
    const requestIdHex = bytesToHex(body.requestId);
    const demandIdHex = bytesToHex(body.demandId);
    if (buyerPublicKeyHex !== input.remotePublicKeyHex.toLowerCase() || bytesToHex(body.sellerPublicKey) !== owner) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.IDENTITY_MISMATCH, "StreamSeed NodeRequest identity does not match the authenticated connection");
    }
    const now = deps.nowMs();
    if (body.expiresAtMs <= BigInt(now)) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "StreamSeed NodeRequest expired");
    const quote = await deps.store.restoreControlOutbound(bytesToHex(body.quoteDigest));
    if (!quote || quote.record.kind !== 1 || !quote.message.quote) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "StreamSeed NodeRequest quote is unknown");
    }
    if (await sha256Hex(quote.message.bytes) !== quote.record.idHex) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "StreamSeed ProgramQuote exact bytes do not match its outbox ID");
    try {
      verifyControl(quote.message.bytes, 1, hexToBytes(owner));
    } catch (error) {
      throw mapControlError(error);
    }
    const terms = quote.message.quote;
    if (quote.record.streamIdHex !== streamIdHex || quote.record.peerPublicKeyHex !== buyerPublicKeyHex
      || terms.programSeedHash.length !== 32 || bytesToHex(terms.programSeedHash) !== streamIdHex
      || bytesToHex(terms.buyerPublicKey) !== buyerPublicKeyHex || bytesToHex(terms.sellerPublicKey) !== owner
      || bytesToHex(terms.demandId) !== demandIdHex) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "StreamSeed NodeRequest does not match its ProgramQuote");
    }
    if (terms.expiresAtMs <= BigInt(now)) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "StreamSeed ProgramQuote expired");
    const program = await requireProgram(streamIdHex, input.signal);
    const nodeId = body.nodeId.toString(10);
    const nodeSeedHashHex = bytesToHex(body.nodeSeedHash);
    const isProgramRequest = nodeSeedHashHex === streamIdHex;
    if (isProgramRequest && body.nodeId !== 0n) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "ProgramInfo request must use node ID 0");
    }
    let fileMeta = program.meta;
    if (!isProgramRequest) {
      const indexed = deps.index.sellableNode(streamIdHex, nodeId);
      if (!indexed || indexed.nodeSeedHashHex !== nodeSeedHashHex) {
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.NODE_NOT_IN_PROGRAM, "StreamSeed target node is not in the verified program index");
      }
      const node = await requireNode(streamIdHex, nodeId, input.signal);
      if (node.record.nodeSeedHashHex !== nodeSeedHashHex) {
        deps.index.invalidate(streamIdHex, nodeId);
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed target node identity changed");
      }
      if (node.record.kind === 3) {
        if (!terms.hasEnd || terms.endNodeId !== body.nodeId || bytesToHex(terms.endNodeSeedHash) !== nodeSeedHashHex) {
          throw new StreamSeedSellerError(CONTROL_ERROR_CODES.ARCHIVE_INCOMPLETE, "StreamSeed END was not declared by the ProgramQuote");
        }
        await verifyArchive(streamIdHex, nodeId, input.signal);
      } else if (terms.hasEnd && body.nodeId >= terms.endNodeId) {
        throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed DATA request crosses the declared END");
      }
      fileMeta = node.meta;
    }
    if (BigInt(deps.settings().fullBlockPriceSatoshis) !== terms.fullBlockPriceSatoshis) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.PRICE_MISMATCH, "StreamSeed current block price changed");
    }
    const quoteNow = deps.nowMs();
    if (terms.expiresAtMs <= BigInt(quoteNow)) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "StreamSeed ProgramQuote expired before node sale");
    const settings = deps.settings();
    const kind1 = await createSellerQuote(bitfsWorkflowFacts(quoteNow), deps.signer, {
      seedHash: hexToBytes(nodeSeedHashHex),
      buyerPublicKey: hexToBytes(buyerPublicKeyHex),
      seedPriceSatoshis: BigInt(settings.seedPriceSatoshis),
      maxBlocksPerBatch: settings.streamSeedMaxBlocksPerBatch,
      fullBlockPriceSatoshis: terms.fullBlockPriceSatoshis,
      tailPriceSatoshis: sellerTailPriceSatoshis(terms.fullBlockPriceSatoshis, BigInt(fileMeta.fileSizeBytes)),
      fileSizeBytes: BigInt(fileMeta.fileSizeBytes),
      quoteExpiresAtUnixSeconds: BigInt(Math.floor((quoteNow + settings.quoteLifetimeSeconds * 1_000) / 1_000)),
      supportedArbiterPublicKeys: settings.supportedArbiterPublicKeys.map(hexToBytes),
      recommendedFilename: fileMeta.fileName,
      mediaType: fileMeta.mediaType,
    });
    // The ordinary BitFS outbox remains the send gate for Kind 1. StreamSeed
    // request replay protection is committed only after all verification and
    // quote persistence have succeeded.
    const quoteBytes = await deps.journal.prepareOutbound(requestIdHex, "seller", kind1.outbound, quoteNow);
    const sessionId = `streamseed-${requestIdHex}`;
    const requestDigestHex = await sha256Hex(input.frame);
    const claimed = await deps.store.claimControlRequest({
      requestIdHex,
      requestDigestHex,
      streamIdHex,
      buyerPublicKeyHex,
      sessionId,
      bytes: input.frame,
    }, quoteNow);
    const started = await deps.startNodeSession({
      sessionId,
      requestMessageId: requestIdHex,
      webrtcSessionId: input.webrtcSessionId,
      connectionId: input.connectionId,
      publicKeyHex: buyerPublicKeyHex,
      expectedPeerId: input.expectedPeerId,
      quoteBytes,
      seedHashHex: nodeSeedHashHex,
    });
    if (!started) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.RATE_LIMITED, "StreamSeed node sale session was not started");
    return { sessionId, requestIdHex, replayed: !claimed.created };
  }

  async function sendError(input: {
    buyerPublicKeyHex: string;
    requestIdHex: string;
    code: ControlErrorCode;
    send: StreamSeedControlSendPort["send"];
    signal?: AbortSignal;
  }): Promise<void> {
    const message = await buildControlError({
      buyerPublicKey: newChannelPublicKey(hexToBytes(input.buyerPublicKeyHex)),
      sellerPublicKey: newChannelPublicKey(hexToBytes(owner)),
      requestId: hexToBytes(input.requestIdHex),
      code: input.code,
    }, deps.controlSigner, input.signal);
    const prepared = await deps.store.prepareControlOutbound(message, {
      kind: message.kind,
      peerPublicKeyHex: input.buyerPublicKeyHex,
      requestIdHex: input.requestIdHex,
    }, deps.nowMs());
    await input.send(prepared.bytes);
    await deps.store.markControlOutbound(prepared.idHex, "sent", deps.nowMs());
  }

  async function publishNodeNotification(input: {
    streamIdHex: string;
    nodeId: string;
    expectedStateRevision: string;
    channel: StreamSeedChannelPort;
    signal?: AbortSignal;
  }): Promise<ChannelPublishResult> {
    if (!deps.canSell()) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed seller is not ready");
    const streamIdHex = assertHash(input.streamIdHex);
    const nodeId = assertNodeId(input.nodeId);
    if (input.channel.ownerPublicKeyHex.toLowerCase() !== owner) throw new Error("StreamSeed notification Channel owner changed");
    const program = await requireProgram(streamIdHex, input.signal);
    if (bytesToHex(program.verified.info.channelPublisherKey) !== owner) {
      deps.index.invalidate(streamIdHex);
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.PROGRAM_UNVERIFIED, "StreamSeed notification Channel key is not the seller key");
    }
    const state = await deps.store.getStreamState(streamIdHex);
    if (!state || state.revision !== input.expectedStateRevision) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed state changed before notification");
    const indexed = deps.index.sellableNode(streamIdHex, nodeId);
    if (!indexed || indexed.availability !== "available") throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed notification node is not sellable");
    const node = await requireNode(streamIdHex, nodeId, input.signal);
    const after = await deps.store.getStreamState(streamIdHex);
    const current = deps.index.sellableNode(streamIdHex, nodeId);
    if (!after || after.revision !== input.expectedStateRevision || !current || current.nodeSeedHashHex !== node.record.nodeSeedHashHex) {
      throw new StreamSeedSellerError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "StreamSeed node changed before notification");
    }
    const publish = input.channel.publishPublic ?? input.channel.publish;
    if (!publish) throw new StreamSeedSellerError(CONTROL_ERROR_CODES.CONTENT_UNAVAILABLE, "StreamSeed public notification Channel port is unavailable");
    return publish.call(input.channel, {
      channel: streamSeedNotificationChannel(streamIdHex),
      content: { nodeId, nodeSeedHash: node.record.nodeSeedHashHex },
    }, input.signal);
  }

  return { quoteProgram, handleNodeRequest, sendError, publishNodeNotification };
}

export type StreamSeedSeller = ReturnType<typeof createStreamSeedSeller>;

function decodeMessageID(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) throw new TypeError("StreamSeed Channel message ID must be 32-byte base64url");
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/") + "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function assertHash(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new TypeError("StreamSeed hash must be 64 lower-case hex characters");
  return value;
}

function assertNodeId(value: string): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value) || BigInt(value) > 0xffffffffffffffffn) throw new TypeError("StreamSeed node ID must be a canonical uint64 decimal string");
  return value;
}

function hexToBytes(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/iu.test(value)) throw new TypeError("StreamSeed hex field is invalid");
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))));
}

function mapControlError(error: unknown): StreamSeedSellerError {
  if (error instanceof StreamSeedSellerError) return error;
  if (error instanceof ControlProtocolError && (Object.values(CONTROL_ERROR_CODES) as string[]).includes(error.code)) {
    return new StreamSeedSellerError(error.code as ControlErrorCode, "StreamSeed control verification failed");
  }
  return new StreamSeedSellerError(CONTROL_ERROR_CODES.INTERNAL, "StreamSeed control verification failed");
}

function isAbort(error: unknown): boolean {
  return (error instanceof DOMException && error.name === "AbortError")
    || (!!error && typeof error === "object" && "code" in error && ["cancelled", "CANCELLED"].includes(String((error as { code?: unknown }).code)));
}
