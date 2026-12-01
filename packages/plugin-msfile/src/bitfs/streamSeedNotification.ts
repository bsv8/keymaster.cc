const CHANNEL_PREFIX = "bsv8.streamseed.v1.";
const HASH = /^[0-9a-f]{64}$/u;
const NODE_ID = /^(0|[1-9][0-9]*)$/u;
const UINT64_MAX = 0xffffffffffffffffn;

export interface StreamSeedNodeNotification {
  streamIdHex: string;
  nodeId: string;
  nodeSeedHashHex: string;
  expiresAtMs: number;
}

/** Parse the exact public notification body before any follow or publisher trust check. */
export function parseStreamSeedNodeNotification(input: {
  channel: string;
  content: unknown;
  expiresAtMs: number | undefined;
}, nowMs: number): StreamSeedNodeNotification | undefined {
  if (!input.channel.startsWith(CHANNEL_PREFIX) || input.expiresAtMs === undefined
    || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= nowMs) return undefined;
  const streamIdHex = input.channel.slice(CHANNEL_PREFIX.length);
  if (!HASH.test(streamIdHex) || !input.content || typeof input.content !== "object" || Array.isArray(input.content)) return undefined;
  const body = input.content as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "nodeId" && key !== "nodeSeedHash") || typeof body.nodeId !== "string"
    || !NODE_ID.test(body.nodeId) || BigInt(body.nodeId) > UINT64_MAX
    || typeof body.nodeSeedHash !== "string" || !HASH.test(body.nodeSeedHash)) return undefined;
  return { streamIdHex, nodeId: body.nodeId, nodeSeedHashHex: body.nodeSeedHash, expiresAtMs: input.expiresAtMs };
}
