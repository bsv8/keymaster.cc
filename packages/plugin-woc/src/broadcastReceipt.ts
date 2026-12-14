import type { WocBroadcastResult, WocBroadcastEvidence } from "@keymaster/contracts";

/** Deliberately limited to the exact HTTP/body pairs captured by the WoC probe. */
export function normalizeWocBroadcastReceipt(
  canonicalTxid: string,
  evidence: WocBroadcastEvidence,
): WocBroadcastResult {
  let receipt: unknown;
  try { receipt = JSON.parse(evidence.body); } catch { /* unknown, retain original body */ }
  const providerTxid = typeof receipt === "string" ? receipt
    : receipt && typeof receipt === "object" && !Array.isArray(receipt)
      && typeof (receipt as { txid?: unknown }).txid === "string"
      ? (receipt as { txid: string }).txid : undefined;
  if (evidence.status >= 200 && evidence.status < 300
    && providerTxid?.toLowerCase() === canonicalTxid && /^[0-9a-f]{64}$/.test(canonicalTxid)) {
    return {
      accepted: true, canonicalTxid, providerReturnedTxidRaw: providerTxid,
      providerReturnedTxidNormalized: canonicalTxid, txidIntegrity: "exact",
      conclusion: "matching-txid", evidence,
    };
  }
  if (evidence.status === 400 && receipt === "unexpected response code 500: Transaction already in the mempool") {
    // This response belongs to the POST of these exact bytes, not a text search or a txid lookup.
    return { accepted: true, canonicalTxid, txidIntegrity: "missing", conclusion: "already-in-mempool", evidence };
  }
  const code = evidence.status === 400 && typeof receipt === "string" && /^unexpected response code 500: [0-9]+: .+/.test(receipt)
    ? "woc-tx-rejected" : "woc-broadcast-unknown";
  // An explicit node transaction rejection is distinct from HTTP/transport failure.
  // Keep the raw receipt on the error for the business decision, but never
  // copy an external response body into the logged error message. The body can
  // contain arbitrary user/provider data and must not cross the log boundary.
  const bodyBytes = new TextEncoder().encode(evidence.body).byteLength;
  throw Object.assign(new Error(`WOC ${evidence.status} ${evidence.statusText} /tx/raw rejected (${bodyBytes} response bytes)`), {
    code, canonicalTxid, evidence,
  });
}
