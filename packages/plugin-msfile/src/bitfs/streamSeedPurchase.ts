// StreamSeed 购买控制面的最小可验证抽象。
//
// 这里不拥有 Ed25519 发布密钥，也不自动拨号或操纵 UI。它只验证卖方
// ProgramQuote、生成持久化优先的 NodeRequest，并验证安全 ControlError。
// 买方 WebRTC 多文件流接入由传输宿主负责；未接入时调用方必须明确阻断。

import {
  CONTROL_ERROR_CODES,
  buildNodeRequest,
  bytesToHex,
  newChannelPublicKey,
  parseDigestHex,
  verifyControl,
  type ControlErrorCode,
  type ControlSigner,
  type ProgramQuoteBody,
} from "streamseed";
import type { StreamSeedStore } from "./streamSeedStore.js";

export class StreamSeedPurchaseError extends Error {
  constructor(readonly code: ControlErrorCode, message: string) {
    super(message);
    this.name = "StreamSeedPurchaseError";
  }
}

export interface StreamSeedVerifiedQuote {
  bytes: Uint8Array;
  body: ProgramQuoteBody;
  quoteDigestHex: string;
}

export interface StreamSeedPurchaseDependencies {
  buyerPublicKeyHex: string;
  store: StreamSeedStore;
  controlSigner: ControlSigner;
  nowMs(): number;
}

export interface StreamSeedNodeRequest {
  idHex: string;
  requestIdHex: string;
  bytes: Uint8Array;
}

export function createStreamSeedPurchase(deps: StreamSeedPurchaseDependencies) {
  const buyer = deps.buyerPublicKeyHex.toLowerCase();

  async function acceptProgramQuote(input: {
    frame: Uint8Array;
    remotePublicKeyHex: string;
    programSeedHashHex: string;
    demandIdHex: string;
    demandDigestHex: string;
    maxFullBlockPriceSatoshis: bigint;
    signal?: AbortSignal;
  }): Promise<StreamSeedVerifiedQuote> {
    const message = verifyControl(input.frame, 1, hexToBytes(input.remotePublicKeyHex));
    const body = message.quote;
    if (!body) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.INVALID_BODY, "ProgramQuote body is missing");
    const streamIdHex = assertHash(input.programSeedHashHex);
    if (bytesToHex(body.buyerPublicKey) !== buyer || bytesToHex(body.sellerPublicKey) !== input.remotePublicKeyHex.toLowerCase()
      || bytesToHex(body.programSeedHash) !== streamIdHex || bytesToHex(body.demandId) !== assertHash(input.demandIdHex)
      || bytesToHex(body.demandDigest) !== assertHash(input.demandDigestHex)) {
      throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "ProgramQuote does not match the authenticated demand");
    }
    if (body.expiresAtMs <= BigInt(deps.nowMs())) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "ProgramQuote expired");
    if (body.fullBlockPriceSatoshis > input.maxFullBlockPriceSatoshis) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.PRICE_MISMATCH, "ProgramQuote block price exceeds the purchase limit");
    // ProgramQuote 只证明卖家对节目条款的承诺；本地缺少 ProgramInfo 时仍可
    // 先请求节目单本身，下载后再 registerProgram 并验证节点。
    input.signal?.throwIfAborted();
    return { bytes: message.bytes, body, quoteDigestHex: await sha256Hex(message.bytes) };
  }

  async function buildAndPersistNodeRequest(input: {
    quote: StreamSeedVerifiedQuote;
    nodeId: bigint;
    nodeSeedHashHex: string;
    signal?: AbortSignal;
  }): Promise<StreamSeedNodeRequest> {
    if (input.quote.body.expiresAtMs <= BigInt(deps.nowMs())) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "ProgramQuote expired");
    if (input.nodeId < 0n || input.nodeId > 0xffffffffffffffffn) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.INVALID_BODY, "Node ID is outside uint64");
    const nodeSeedHashHex = assertHash(input.nodeSeedHashHex);
    const nodeId = input.nodeId.toString(10);
    const quoteDigestHex = input.quote.quoteDigestHex.toLowerCase();
    const streamIdHex = bytesToHex(input.quote.body.programSeedHash);
    const sellerPublicKeyHex = bytesToHex(input.quote.body.sellerPublicKey);
    const prior = (await deps.store.listControlOutbox(input.signal)).find(record => record.kind === 2
      && record.streamIdHex === streamIdHex && record.peerPublicKeyHex === sellerPublicKeyHex
      && record.nodeId === nodeId && record.nodeSeedHashHex === nodeSeedHashHex && record.quoteDigestHex === quoteDigestHex);
    if (prior) {
      const restored = await deps.store.restoreControlOutbound(prior.idHex);
      if (!restored) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "Persisted StreamSeed NodeRequest bytes are missing");
      const message = verifyControl(restored.message.bytes, 2, hexToBytes(buyer));
      const body = message.request;
      if (!body || bytesToHex(body.requestId) !== prior.requestIdHex
        || bytesToHex(body.programSeedHash) !== streamIdHex || bytesToHex(body.buyerPublicKey) !== buyer
        || bytesToHex(body.sellerPublicKey) !== sellerPublicKeyHex || bytesToHex(body.demandId) !== bytesToHex(input.quote.body.demandId)
        || bytesToHex(body.quoteDigest) !== quoteDigestHex || body.nodeId.toString(10) !== nodeId
        || bytesToHex(body.nodeSeedHash) !== nodeSeedHashHex) {
        throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "Persisted StreamSeed NodeRequest binding changed");
      }
      if (body.expiresAtMs <= BigInt(deps.nowMs())) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.QUOTE_EXPIRED, "Persisted StreamSeed NodeRequest expired");
      return { idHex: prior.idHex, requestIdHex: bytesToHex(body.requestId), bytes: restored.message.bytes };
    }
    if (input.quote.body.hasEnd) {
      if (input.nodeId > input.quote.body.endNodeId) throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.SEQUENCE_CONFLICT, "Node request crosses the quoted END");
      if (input.nodeId === input.quote.body.endNodeId && nodeSeedHashHex !== bytesToHex(input.quote.body.endNodeSeedHash)) {
        throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "END request does not match the quoted archive tail");
      }
    }
    const requestId = crypto.getRandomValues(new Uint8Array(32));
    const message = await buildNodeRequest({
      programSeedHash: parseDigestHex(bytesToHex(input.quote.body.programSeedHash)),
      buyerPublicKey: newChannelPublicKey(hexToBytes(buyer)),
      sellerPublicKey: input.quote.body.sellerPublicKey,
      demandId: input.quote.body.demandId,
      requestId,
      expiresAtMs: input.quote.body.expiresAtMs,
      quoteDigest: parseDigestHex(input.quote.quoteDigestHex),
      nodeId: input.nodeId,
      nodeSeedHash: parseDigestHex(nodeSeedHashHex),
    }, deps.controlSigner, input.signal);
    // Exact signed NodeRequest bytes are committed and read back before the
    // caller is allowed to put them on the control stream.
    const prepared = await deps.store.prepareControlOutbound(message, {
      kind: message.kind,
      streamIdHex: bytesToHex(input.quote.body.programSeedHash),
      peerPublicKeyHex: bytesToHex(input.quote.body.sellerPublicKey),
      demandIdHex: bytesToHex(input.quote.body.demandId),
      requestIdHex: bytesToHex(requestId),
      nodeId,
      nodeSeedHashHex,
      quoteDigestHex,
    }, deps.nowMs());
    return { idHex: prepared.idHex, requestIdHex: bytesToHex(requestId), bytes: prepared.bytes };
  }

  function acceptControlError(input: {
    frame: Uint8Array;
    remotePublicKeyHex: string;
    requestIdHex: string;
  }): ControlErrorCode {
    const message = verifyControl(input.frame, 3, hexToBytes(input.remotePublicKeyHex));
    const body = message.errorBody;
    if (!body || bytesToHex(body.buyerPublicKey) !== buyer || bytesToHex(body.sellerPublicKey) !== input.remotePublicKeyHex.toLowerCase()
      || bytesToHex(body.requestId) !== assertHash(input.requestIdHex)) {
      throw new StreamSeedPurchaseError(CONTROL_ERROR_CODES.REQUEST_BINDING_MISMATCH, "ControlError does not match the purchase request");
    }
    return body.code;
  }

  return { acceptProgramQuote, buildAndPersistNodeRequest, acceptControlError };
}

export type StreamSeedPurchase = ReturnType<typeof createStreamSeedPurchase>;

function assertHash(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) throw new TypeError("StreamSeed hash must be 64 lower-case hex characters");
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
