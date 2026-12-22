import type { JSONValue, SatSubscriptionService } from "@keymaster/contracts";
import { inboxChannel, parsePublicKey, newMessageID, parseSHA256Hash } from "bsv8-channel-protocol";
import { sign as signPublic, marshal as marshalPublicMessage, PUBLIC_MESSAGE_MAX_LIFETIME_MS } from "bsv8-channel-protocol/public-message";
import { sign as signHash, marshal as marshalHashRequest, parseAndVerify as parseHashRequest, HASH_REQUEST_CHANNEL, newWebRTCSDPLocator } from "bsv8-channel-protocol/hash-request";
import { marshalEnvelope, marshalPrivateMessage, verifySignedPrivateMessage, reviewOfferForHashRequest, validateWebRTCRelation, type SignedPrivateMessage, type UnsignedPrivateMessage, sealSigned } from "bsv8-channel-protocol/inbox";
import { WEBRTC_SIGNAL_PROTOCOL } from "bsv8-channel-protocol/webrtc-signal";
import { validateExactChannel } from "./channelSubscriptionMux.js";
import { privateProtocol, type ChannelPrivateProtocol } from "./channelProtocolPolicy.js";
import type { createChannelProtocolRelations } from "./channelProtocolRelations.js";

export interface ChannelPublicationPort { ownerPublicKeyHex: string; service: Pick<SatSubscriptionService, "publish"> }
interface ChannelPublicationSigner {
  signHash(input: Omit<Parameters<typeof signHash>[0], "from_public_key">, signal?: AbortSignal): ReturnType<typeof signHash> | Promise<ReturnType<typeof signHash>>;
  signPublic(input: Omit<Parameters<typeof signPublic>[0], "from_public_key">, signal?: AbortSignal): ReturnType<typeof signPublic> | Promise<ReturnType<typeof signPublic>>;
  signPrivate(input: { recipientPublicKeyHex: string; protocol: UnsignedPrivateMessage["protocol"]; body: UnsignedPrivateMessage["body"]; messageId: string; nowMs: number }, signal?: AbortSignal): SignedPrivateMessage | Promise<SignedPrivateMessage>;
  seal(message: SignedPrivateMessage, signal?: AbortSignal): ReturnType<typeof sealSigned>;
}
export interface ChannelPublicationDependencies {
  session(): { runGeneration: string; activePublicKeyHex?: string; vaultStatus: string };
  signer: ChannelPublicationSigner;
  relations: ReturnType<typeof createChannelProtocolRelations>;
  unknownPublishFailure(error: unknown): boolean;
}
export function publicMessageTimes(now: () => number = Date.now) {
  const issuedAtMs = now();
  return { issuedAtMs, expiresAtMs: issuedAtMs + PUBLIC_MESSAGE_MAX_LIFETIME_MS };
}
/** Owns protocol serialization, outbound relation evidence and publication reconciliation. */
export function createChannelPublications(deps: ChannelPublicationDependencies) {
  const channelHashRequests = deps.relations.hashRequests;
  const channelWebrtcOffers = deps.relations.webrtcOffers;
  const pruneChannelProtocolRelations = deps.relations.prune;
  const channelHashRequestKey = deps.relations.hashRequestKey;
  const channelHashRequestByMessageId = deps.relations.hashRequestByMessageId;
  const channelWebrtcOfferKey = deps.relations.webrtcOfferKey;
  const findChannelWebrtcOffer = deps.relations.findWebrtcOffer;
  function assertOwner(runtime: ChannelPublicationPort, epoch: string = deps.session().runGeneration): void {
    const session = deps.session();
    if (session.vaultStatus !== "unlocked" || session.activePublicKeyHex !== runtime.ownerPublicKeyHex || session.runGeneration !== epoch) throw new Error("Channel owner changed before publish");
  }
async function publishChannelHashRequestUnsafe(
  runtime: ChannelPublicationPort,
  input: { hash: string; locator: "webrtc-sdp" },
  signal?: AbortSignal,
  onPrepared?: (messageId: string, digest: string) => void,
): Promise<{ messageId: string; digest: string }> {
  assertOwner(runtime);
  const hash = parseSHA256Hash(input.hash);
  const ownerRunGeneration = deps.session().runGeneration;
  const issuedAtMs = Date.now();
  const signed = await deps.signer.signHash({
    message_id: newMessageID(),
    issued_at_ms: issuedAtMs,
    expires_at_ms: issuedAtMs + 10 * 60 * 1000,
    body: { hash, locators: [newWebRTCSDPLocator()] }
  }, signal);
  const contentJson = marshalHashRequest(signed);
  // Supplier 通常不会把本 owner 的 Publish 回送给自己；本地仍必须保存
  // 这条 SDK 生成的 VerifiedHashRequest，才能审查远端随后发来的 offer。
  const verified = parseHashRequest(HASH_REQUEST_CHANNEL, contentJson);
  const relationKey = channelHashRequestKey(verified.message_id, verified.from_public_key);
  channelHashRequests.set(relationKey, verified);
  pruneChannelProtocolRelations();
  // BitFS 买方先在本地注册 request_id，再将 exact Hash request 发到网络；
  // 极快的卖方答复也不会落在注册空窗内。
  onPrepared?.(verified.message_id, verified.digest);
  try {
    assertOwner(runtime, ownerRunGeneration);
    await runtime.service.publish({ channel: HASH_REQUEST_CHANNEL, contentJson }, signal);
  } catch (error) {
    const stillFresh = deps.session().vaultStatus === "unlocked"
      && deps.session().runGeneration === ownerRunGeneration
      && deps.session().activePublicKeyHex === runtime.ownerPublicKeyHex;
    // unknown_result 表示消息可能已经到达远端，保留关系等待过期；明确
    // 失败或 owner 已切换时不能留下本地伪 Hash 请求证据。
    if (!stillFresh || !deps.unknownPublishFailure(error)) channelHashRequests.delete(relationKey);
    throw error;
  }
  if (deps.session().vaultStatus !== "unlocked"
    || deps.session().runGeneration !== ownerRunGeneration
    || deps.session().activePublicKeyHex !== runtime.ownerPublicKeyHex) {
    channelHashRequests.delete(relationKey);
    throw new Error("Channel owner changed while publishing Hash request");
  }
  return { messageId: signed.message_id, digest: verified.digest };
}

async function publishPublic(runtime: ChannelPublicationPort, channel: string, content: JSONValue, signal?: AbortSignal): Promise<{ messageId: string; signedMessage: Uint8Array }> {
  validateExactChannel(channel);
  if (channel.startsWith("bsv8.inbox.")) throw new Error("bsv8.inbox.* is a reserved private channel");
  if (channel === HASH_REQUEST_CHANNEL) throw new Error("bsv8.hash.request.v1 is reserved for the trusted WebRTC Hash request publisher");
    assertOwner(runtime);
    const ownerRunGeneration = deps.session().runGeneration;
      const { issuedAtMs, expiresAtMs } = publicMessageTimes();
    const signed = await deps.signer.signPublic({
      channel,
        message_id: newMessageID(),
      issued_at_ms: issuedAtMs,
      expires_at_ms: expiresAtMs,
      body: content,
    }, signal);
    const signedBytes = marshalPublicMessage(signed);
    assertOwner(runtime, ownerRunGeneration);
    await runtime.service.publish({ channel, contentJson: signedBytes }, signal);
    if (deps.session().vaultStatus !== "unlocked"
      || deps.session().runGeneration !== ownerRunGeneration
      || deps.session().activePublicKeyHex !== runtime.ownerPublicKeyHex) {
      throw new Error("Channel owner changed while publishing");
    }
    return { messageId: signed.message_id, signedMessage: signedBytes };
}
async function publishPrivateEnvelopeUnsafe(input: {
  runtime: ChannelPublicationPort;
  recipientPublicKeyHex: string;
  protocol: ChannelPrivateProtocol;
  body: import("bsv8-channel-protocol/inbox").UnsignedPrivateMessage["body"];
  signal?: AbortSignal;
}): Promise<{ messageId: string; signedMessage: Uint8Array }> {
  privateProtocol(input.protocol);
  const recipient = parsePublicKey(input.recipientPublicKeyHex);
  const channel = inboxChannel(recipient);
  const ownerRunGeneration = deps.session().runGeneration;
  if (input.runtime.ownerPublicKeyHex !== deps.session().activePublicKeyHex) {
    throw new Error("Channel owner changed before private publish");
  }
  const messageId = newMessageID();
  // 过期时间由 ChannelProtocol 子协议上限决定：WebRTC 120 秒，其它私密消息最多 24 小时。
  const signed = await deps.signer.signPrivate({
    recipientPublicKeyHex: recipient,
    protocol: input.protocol,
    body: input.body,
    messageId,
    nowMs: Date.now()
  }, input.signal);
  let verifiedWebrtc: import("bsv8-channel-protocol/inbox").VerifiedPrivateMessage | undefined;
  if (input.protocol === WEBRTC_SIGNAL_PROTOCOL) {
    verifiedWebrtc = verifySignedPrivateMessage(signed);
    const webrtcBody = verifiedWebrtc.body as import("bsv8-channel-protocol/webrtc-signal").WebRTCSignalV1Body;
    if (webrtcBody.signal.type === "offer") {
      const hashRequest = channelHashRequestByMessageId(webrtcBody.request_message_id, recipient);
      if (!hashRequest) throw new Error("WebRTC offer must reference a live public Hash request");
      reviewOfferForHashRequest(hashRequest, verifiedWebrtc);
    } else {
      const offer = findChannelWebrtcOffer(webrtcBody, verifiedWebrtc);
      if (!offer) throw new Error("WebRTC signal has no verified offer relation");
      validateWebRTCRelation(offer, verifiedWebrtc);
    }
  }
  const verifiedWebrtcBody = verifiedWebrtc?.body as import("bsv8-channel-protocol/webrtc-signal").WebRTCSignalV1Body | undefined;
  const webrtcOfferKey = verifiedWebrtc && verifiedWebrtcBody?.signal.type === "offer"
    ? channelWebrtcOfferKey(
      verifiedWebrtcBody.request_message_id,
      verifiedWebrtc.from_public_key,
      verifiedWebrtcBody.session_id
    )
    : undefined;
  if (verifiedWebrtc && webrtcOfferKey) {
    // Offer 关系必须在发送边界前登记。Publish 返回 unknown_result 时，
    // 远端可能已经收到 offer 并立即回 answer；提前登记才能通过后续关系
    // 审查。明确失败时下面会删除这条本地证据。
    channelWebrtcOffers.set(webrtcOfferKey, verifiedWebrtc);
    pruneChannelProtocolRelations();
  }
  let envelope: Awaited<ReturnType<typeof sealSigned>>;
  try {
    envelope = await deps.signer.seal(signed, input.signal);
    assertOwner(input.runtime, ownerRunGeneration);
  } catch (error) {
    if (webrtcOfferKey) channelWebrtcOffers.delete(webrtcOfferKey);
    throw error;
  }
  try {
    await input.runtime.service.publish({ channel, contentJson: marshalEnvelope(envelope) }, input.signal);
  } catch (error) {
    const stillFresh = deps.session().vaultStatus === "unlocked"
      && deps.session().runGeneration === ownerRunGeneration
      && deps.session().activePublicKeyHex === input.runtime.ownerPublicKeyHex;
    if (!deps.unknownPublishFailure(error) || !stillFresh) {
      if (webrtcOfferKey) channelWebrtcOffers.delete(webrtcOfferKey);
    }
    throw error;
  }
  if (deps.session().vaultStatus !== "unlocked"
    || deps.session().runGeneration !== ownerRunGeneration
    || deps.session().activePublicKeyHex !== input.runtime.ownerPublicKeyHex) {
    if (webrtcOfferKey) channelWebrtcOffers.delete(webrtcOfferKey);
    throw new Error("Channel owner changed while publishing");
  }
  // 出站签名明文由调用方作为本地证据原样保存；不重新序列化，不包含密文。
  return { messageId, signedMessage: marshalPrivateMessage(signed) };
}


  return { hash: publishChannelHashRequestUnsafe, public: publishPublic, private: publishPrivateEnvelopeUnsafe };
}
