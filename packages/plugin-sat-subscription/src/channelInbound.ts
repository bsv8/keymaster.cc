import type { ChannelPrivateMessageEvent, JSONValue, SatIncomingPublish } from "@keymaster/contracts";
import { inboxChannel, parsePublicKey, parseInboxChannel } from "bsv8-channel-protocol";
import { dedupKey as privateDedupKey, reviewOfferForHashRequest, validateWebRTCRelation, type VerifiedPrivateMessage } from "bsv8-channel-protocol/inbox";
import { APP_MESSAGE_PROTOCOL } from "bsv8-channel-protocol/app-message";
import { WEBRTC_SIGNAL_PROTOCOL, parseBodyValue as parseWebrtcBodyValue, type WebRTCSignalV1Body } from "bsv8-channel-protocol/webrtc-signal";
import { HASH_REQUEST_CHANNEL, parseAndVerify as parseHashRequest, type VerifiedHashRequest } from "bsv8-channel-protocol/hash-request";
import { parseAndVerify as parsePublicMessage, dedupKey as publicDedupKey } from "bsv8-channel-protocol/public-message";
import { type ChannelPublicationPort } from "./channelPublications.js";
import type { ChannelOperationDependencies } from "./channelOperationExecutor.js";
import type { createChannelProtocolRelations } from "./channelProtocolRelations.js";

export interface ChannelInboundDependencies<R extends ChannelPublicationPort> {
  session(): { runGeneration: string; activePublicKeyHex?: string; vaultStatus: string };
  runtime(): R | undefined;
  relations: ReturnType<typeof createChannelProtocolRelations>;
  openPrivate(event: SatIncomingPublish, owner: string, epoch: string): Promise<VerifiedPrivateMessage>;
  publishPrivate: ChannelOperationDependencies<R>["publishPrivate"];
  emitPrivate(event: Omit<ChannelPrivateMessageEvent, "type" | "runGeneration">): void;
  emitPublic(event: { channel: string; publisherPublicKeyHex: string; messageId: string; content: JSONValue; issuedAtMs?: number; expiresAtMs?: number; digestHex?: string; rawMessage?: Uint8Array }): void;
  routeSignal(body: WebRTCSignalV1Body, opened: VerifiedPrivateMessage, seedHashHex?: string): Promise<void>;
  hashRequestSeen(request: VerifiedHashRequest): Promise<void>;
}
export function seenMessageKey(kind: "private" | "public" | "hash-request", ...parts: readonly string[]): string { return `${kind}\u0000${parts.join("\u0000")}`; }

export function channelErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return error instanceof Error && error.message === "UNSUPPORTED_PROTOCOL" ? error.message : undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") return code;
  return error instanceof Error && error.message === "UNSUPPORTED_PROTOCOL" ? error.message : undefined;
}
export function isUnknownChannelPublishFailure(error: unknown): boolean { return channelErrorCode(error) === "unknown_result" || (error instanceof Error && /unknown[_ ]result/i.test(error.message)); }

/** Owns inbound protocol validation, replay filtering and verified event routing. */
export function createChannelInbound<R extends ChannelPublicationPort>(deps: ChannelInboundDependencies<R>) {
  const channelHashRequests = deps.relations.hashRequests;
  const channelWebrtcOffers = deps.relations.webrtcOffers;
  const pruneChannelProtocolRelations = deps.relations.prune;
  const rememberChannelMessage = deps.relations.rememberMessage;
  const channelHashRequestKey = deps.relations.hashRequestKey;
  const channelHashRequestByMessageId = deps.relations.hashRequestByMessageId;
  const findChannelWebrtcOffer = deps.relations.findWebrtcOffer;
async function handleIncomingChannelPublish(event: SatIncomingPublish): Promise<void> {
  const initialSession = deps.session();
  if (initialSession.vaultStatus !== "unlocked" || !initialSession.activePublicKeyHex) return;
  pruneChannelProtocolRelations();
  try {
    const owner = initialSession.activePublicKeyHex;
    const ownerRunGeneration = initialSession.runGeneration;
    const ownerInbox = inboxChannel(parsePublicKey(owner));
    if (event.channel === ownerInbox) {
      const opened = await deps.openPrivate(event, owner, ownerRunGeneration);
      if (deps.session().vaultStatus !== "unlocked"
        || deps.session().runGeneration !== ownerRunGeneration
        || deps.session().activePublicKeyHex !== owner) {
        return;
      }
      const dedup = privateDedupKey(opened);
      const key = seenMessageKey("private", dedup.protocol, dedup.from_public_key, dedup.message_id);
      if (!rememberChannelMessage(key)) return;
      switch (opened.protocol) {
        case APP_MESSAGE_PROTOCOL: {
          const appBody = opened.body as import("bsv8-channel-protocol/app-message").MessageV1Body;
          const content: import("@keymaster/contracts").JSONValue = appBody.type === "deliver"
            ? appBody.content as import("@keymaster/contracts").JSONValue
            : { type: "ack", acknowledged_message_id: appBody.acknowledged_message_id };
          deps.emitPrivate({ channel: opened.channel, publisherPublicKeyHex: opened.from_public_key, messageId: opened.message_id, protocol: opened.protocol, content, rawEnvelope: event.contentJson.slice(), issuedAtMs: opened.issued_at_ms, expiresAtMs: opened.expires_at_ms, digestHex: opened.digest });
          return;
        }
        case WEBRTC_SIGNAL_PROTOCOL: {
          const webrtcBody = parseWebrtcBodyValue(opened.body as unknown as import("bsv8-channel-protocol").JSONValue);
          if (webrtcBody.signal.type === "offer") {
            const hashRequest = channelHashRequestByMessageId(webrtcBody.request_message_id, owner);
            if (!hashRequest) throw new Error("WebRTC offer references an unknown or expired Hash request");
            const relation = reviewOfferForHashRequest(hashRequest, opened);
            channelWebrtcOffers.set(relation.key, opened);
            pruneChannelProtocolRelations();
            await deps.routeSignal(webrtcBody, opened, hashRequest.body.hash);
          } else {
            const offer = findChannelWebrtcOffer(webrtcBody, opened);
            if (!offer) throw new Error("WebRTC signal has no verified offer relation");
            validateWebRTCRelation(offer, opened);
            await deps.routeSignal(webrtcBody, opened);
          }
          const current = deps.session();
          if (current.vaultStatus !== "unlocked" || current.runGeneration !== ownerRunGeneration || current.activePublicKeyHex !== owner) return;
          deps.emitPrivate({ channel: opened.channel, publisherPublicKeyHex: opened.from_public_key, messageId: opened.message_id, protocol: opened.protocol, content: webrtcBody as unknown as import("@keymaster/contracts").JSONValue, rawEnvelope: event.contentJson.slice(), issuedAtMs: opened.issued_at_ms, expiresAtMs: opened.expires_at_ms, digestHex: opened.digest });
          return;
        }
        default:
          throw new Error("UNSUPPORTED_PROTOCOL");
      }
    }
    if (event.channel.startsWith("bsv8.inbox.")) {
      try { parseInboxChannel(event.channel); } catch { /* malformed private namespace is rejected below */ }
      return;
    }
    if (event.channel === HASH_REQUEST_CHANNEL) {
      const hashRequest = parseHashRequest(event.channel, event.contentJson);
      const relationKey = channelHashRequestKey(hashRequest.message_id, hashRequest.from_public_key);
      const seenKey = seenMessageKey("hash-request", relationKey);
      if (!rememberChannelMessage(seenKey)) return;
      channelHashRequests.set(relationKey, hashRequest);
      pruneChannelProtocolRelations();
      deps.emitPublic({
        channel: event.channel,
        publisherPublicKeyHex: hashRequest.from_public_key,
        messageId: hashRequest.message_id,
        content: {
          hash: hashRequest.body.hash,
          locators: hashRequest.body.locators.map((locator) => locator.kind === "multiaddr"
            ? { kind: locator.kind, address: locator.address }
            : { kind: locator.kind })
        } as unknown as import("@keymaster/contracts").JSONValue,
        issuedAtMs: hashRequest.issued_at_ms,
        expiresAtMs: hashRequest.expires_at_ms,
        digestHex: hashRequest.digest,
        rawMessage: event.contentJson.slice(),
      });
      void deps.hashRequestSeen(hashRequest);
      return;
    }
    const publicMessage = parsePublicMessage(event.channel, event.contentJson);
    const publicDedup = publicDedupKey(publicMessage);
    const key = seenMessageKey("public", publicDedup.channel, publicDedup.from_public_key, publicDedup.message_id);
    if (!rememberChannelMessage(key)) return;
    deps.emitPublic({ channel: publicMessage.channel, publisherPublicKeyHex: publicMessage.from_public_key, messageId: publicMessage.message_id, content: publicMessage.body,
      issuedAtMs: publicMessage.issued_at_ms, expiresAtMs: publicMessage.expires_at_ms, digestHex: publicMessage.digest, rawMessage: event.contentJson.slice() });
  } catch (error) {
    console.warn("[channel] inbound message rejected", error instanceof Error ? error.message : String(error));
    if (channelErrorCode(error) === "UNSUPPORTED_PROTOCOL") {
      const rejection = new Error("UNSUPPORTED_PROTOCOL") as Error & { domain?: string; code?: string };
      rejection.domain = "channel-inbound";
      rejection.code = "UNSUPPORTED_PROTOCOL";
      throw rejection;
    }
  }
}

  return handleIncomingChannelPublish;
}
