/**
 * Sanitization is a security boundary that runs before an event leaves the
 * wallet runtime. The collector is never allowed to be the first place that
 * sees a secret. These rules intentionally keep public business identifiers
 * (txids, outpoints, seed hashes, request ids) queryable while redacting
 * labelled credentials and sensitive fields.
 */

import { isRecord, normalizeRefs, type LogRefs } from "./protocol.ts";

const MAX_STRING = 16_000;
const MAX_DEPTH = 10;
const MAX_ENTRIES = 200;
const MAX_STACK = 8_000;

/**
 * Public identifiers whose 64-hex value must stay queryable. Keys are compared
 * case-insensitively after removing separators so `tx_id`, `txId` and `txid`
 * share one rule.
 */
const PUBLIC_IDENTIFIER_KEYS = new Set([
  "txid", "txids", "txhash", "txhashes", "transactionid", "transactionids",
  "canonicaltxid", "providertxid", "providertxidraw", "providertxidnormalized",
  "blockhash", "blockhashes", "blockhasheshex", "secrethash", "secrethashes",
  "seedhash", "seedhashhex", "streamid", "streamidhex", "filehash", "filehashes",
  "contenthash", "contenthashes", "hash", "hashes",
  "publickey", "publickeyhex", "ownerpublickeyhex", "ownerpublickey", "peerid", "peerids",
  "channelid", "channelids", "requestid", "requestidhex", "deliveryid", "transferid",
  "allocationid", "purchaseid", "taskid", "sessionid", "runid", "traceid", "spanid",
  "parentspanid", "submissionid", "connectionid", "applicationkey", "apppublickeyhex",
  "poolid", "accountid", "outpoint", "outpoints", "scripthash", "address", "addresses",
  "quoteid", "demandid", "eventid", "batchid", "runtimeid", "messageid", "channel",
  "supplierid", "providerid", "network", "canonicalhash", "merkleRoot", "merkleroot",
]);

/** Fields that must never leave the wallet runtime, even when their value looks harmless. */
const SENSITIVE_KEY = /(?:password|passwd|passphrase|private[_-]?key|secret(?:[_-]?key)?|mnemonic|seed[_-]?phrase|recovery[_-]?phrase|credential|(?:^|[_-])wif$|^wif$|token|api[_-]?key|api[_-]?secret|access[_-]?key|session[_-]?key|cookie|authorization|raw[_-]?tx|unsigned[_-]?tx|signed[_-]?tx|transaction[_-]?hex|tx[_-]?hex|raw[_-]?transaction|script[_-]?sig|signature|^sig$|^pin$|^otp$|key[_-]?material|file[_-]?content|file[_-]?data|request[_-]?body|response[_-]?body|raw[_-]?body|^body$|^content$|provider[_-]?message|provider[_-]?receipt)/iu;

const URL_SCHEME = /\b[a-z][a-z0-9+.-]{0,31}:\/\//giu;
const BEARER = /(bearer\s+)[^\s"',;]+/giu;
// Sensitive values may contain spaces (mnemonic phrases, multi-word secrets).
// Redact to the end of the current line/field instead of only the first token.
const LABELLED_SECRET = /((?:password|passwd|passphrase|private[_-]?key|secret|mnemonic|seed[_-]?phrase|credential|wif|token|api[_-]?key|api[_-]?secret|access[_-]?key|session[_-]?key|cookie|authorization|raw[_-]?tx|unsigned[_-]?tx|signed[_-]?tx|transaction[_-]?hex|tx[_-]?hex|raw[_-]?transaction|script[_-]?sig|signature)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\n\r"',;&]+)/giu;
const QUERY_SECRET = /([?&](?:token|secret|password|passwd|api[_-]?key|access[_-]?key|session[_-]?key|signature|sig)=)[^&\s#]+/giu;
const HEX_256 = /\b[0-9a-f]{64}\b/giu;
const WIF = /\b(?:[KL][1-9A-HJ-NP-Za-km-z]{51}|5[1-9A-HJ-NP-Za-km-z]{50})\b/gu;

function keyToken(key: string): string {
  return key.replace(/[^A-Za-z0-9]/gu, "").toLowerCase();
}

export function isPublicIdentifierKey(key: string): boolean {
  return PUBLIC_IDENTIFIER_KEYS.has(keyToken(key));
}

export function isSensitiveKey(key: string): boolean {
  if (isPublicIdentifierKey(key)) return false;
  return SENSITIVE_KEY.test(key);
}

/**
 * Redact URL userinfo without a backtracking regex. A long unbroken ASCII
 * string must stay linear-time because diagnostics run synchronously.
 */
function redactUrlUserinfo(text: string): string {
  let last = 0;
  let output = "";
  URL_SCHEME.lastIndex = 0;
  for (let match = URL_SCHEME.exec(text); match; match = URL_SCHEME.exec(text)) {
    const authorityStart = URL_SCHEME.lastIndex;
    let end = authorityStart;
    while (end < text.length && !/[\s/?#]/u.test(text[end]!)) end += 1;
    const authority = text.slice(authorityStart, end);
    const at = authority.lastIndexOf("@");
    if (at > 0) {
      output += `${text.slice(last, authorityStart)}[redacted]@${authority.slice(at + 1)}`;
      last = end;
      URL_SCHEME.lastIndex = end;
    }
  }
  return last === 0 ? text : output + text.slice(last);
}

function truncate(text: string, max = MAX_STRING): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

/**
 * Sanitize free text. Without a semantic key we cannot distinguish a public
 * txid from a secret 256-bit value, so the conservative legacy rule (redact
 * 64-hex) stays in force. Callers that know a value is a public identifier use
 * `sanitizeValue` with the field key instead.
 */
export function sanitizeDiagnosticText(text: string): string {
  if (typeof text !== "string") return String(text);
  // Do not run multiple regexes over an unbounded string. Long free text is
  // not safe to retain verbatim anyway; keep a length-only summary.
  if (text.length > MAX_STRING) return `[omitted text: ${text.length} chars]`;
  return truncate(redactUrlUserinfo(text)
    .replace(BEARER, "$1[redacted]")
    .replace(LABELLED_SECRET, "$1[redacted]")
    .replace(QUERY_SECRET, "$1[redacted]")
    .replace(HEX_256, "[redacted-256bit]")
    .replace(WIF, "[redacted-wif]"));
}

function sanitizeTextForField(text: string, key: string | undefined): string {
  const publicIdentifier = key !== undefined && isPublicIdentifierKey(key);
  if (text.length > MAX_STRING) return `[omitted text: ${text.length} chars]`;
  let result = redactUrlUserinfo(text)
    .replace(BEARER, "$1[redacted]")
    .replace(LABELLED_SECRET, "$1[redacted]")
    .replace(QUERY_SECRET, "$1[redacted]")
    .replace(WIF, "[redacted-wif]");
  if (!publicIdentifier) result = result.replace(HEX_256, "[redacted-256bit]");
  return truncate(result);
}

/** Keep useful stack frames while avoiding unbounded single-line scanning. */
function sanitizeStack(text: string): string {
  const lines = text.split("\n").slice(0, 40);
  const result = lines.map(line => line.length > MAX_STRING
    ? `[omitted stack line: ${line.length} chars]`
    : sanitizeTextForField(line, undefined)).join("\n");
  return truncate(result, MAX_STACK);
}

export interface SanitizeOptions {
  readonly maxString?: number;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
}

interface SanitizeState {
  readonly seen: WeakSet<object>;
  readonly depth: number;
  readonly options: Required<SanitizeOptions>;
}

function serializeError(error: Error, state: SanitizeState): unknown {
  const value = error as Error & { code?: unknown; status?: unknown; cause?: unknown };
  const output: Record<string, unknown> = {
    name: error.name,
    message: sanitizeTextForField(error.message, undefined),
  };
  if (error.stack) output.stack = sanitizeStack(error.stack);
  if (value.code !== undefined) output.code = sanitizeValue(value.code, undefined, { ...state, depth: state.depth + 1 });
  if (value.status !== undefined) output.status = sanitizeValue(value.status, undefined, { ...state, depth: state.depth + 1 });
  if (value.cause !== undefined) output.cause = sanitizeValue(value.cause, "cause", { ...state, depth: state.depth + 1 });
  if (error instanceof AggregateError) {
    output.errors = sanitizeValue(error.errors, "errors", { ...state, depth: state.depth + 1 });
  }
  return output;
}

function sanitizeValue(value: unknown, key: string | undefined, state: SanitizeState): unknown {
  if (value === null || value === undefined) return value;
  if (key !== undefined && isSensitiveKey(key)) return "[redacted]";
  if (typeof value === "string") return sanitizeTextForField(value, key);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "function" || typeof value === "symbol") return `[${typeof value}]`;

  if (state.depth >= state.options.maxDepth) return "[max-depth]";
  if (typeof value !== "object") return String(value);

  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "[invalid-date]" : value.toISOString();
  if (value instanceof Error) return serializeError(value, state);
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { type: "binary", byteLength: value.byteLength };
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return { type: "blob", byteLength: value.size, mimeType: value.type };
  }
  if (typeof URL !== "undefined" && value instanceof URL) {
    return { url: sanitizeTextForField(value.href, "url") };
  }
  if (typeof Response !== "undefined" && value instanceof Response) {
    return {
      type: "response",
      ok: value.ok,
      status: value.status,
      statusText: value.statusText,
      url: value.url ? sanitizeTextForField(value.url, "url") : undefined,
    };
  }
  if (typeof Request !== "undefined" && value instanceof Request) {
    return {
      type: "request",
      method: value.method,
      url: sanitizeTextForField(value.url, "url"),
    };
  }

  if (state.seen.has(value)) return "[circular]";
  state.seen.add(value);

  if (Array.isArray(value)) {
    const items = value.slice(0, state.options.maxEntries);
    const output = items.map((item) => sanitizeValue(item, undefined, { ...state, depth: state.depth + 1 }));
    if (value.length > items.length) output.push(`[truncated ${value.length - items.length} items]`);
    return output;
  }

  if (value instanceof Map) {
    const output: unknown[] = [];
    let count = 0;
    for (const [entryKey, entryValue] of value) {
      if (count++ >= state.options.maxEntries) {
        output.push(`[truncated ${value.size - state.options.maxEntries} entries]`);
        break;
      }
      output.push([
        sanitizeValue(entryKey, undefined, { ...state, depth: state.depth + 1 }),
        sanitizeValue(entryValue, typeof entryKey === "string" ? entryKey : undefined, { ...state, depth: state.depth + 1 }),
      ]);
    }
    return output;
  }

  if (value instanceof Set) {
    const output: unknown[] = [];
    let count = 0;
    for (const item of value) {
      if (count++ >= state.options.maxEntries) {
        output.push(`[truncated ${value.size - state.options.maxEntries} items]`);
        break;
      }
      output.push(sanitizeValue(item, undefined, { ...state, depth: state.depth + 1 }));
    }
    return output;
  }

  const output: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [entryKey, entryValue] of entries.slice(0, state.options.maxEntries)) {
    output[entryKey] = isSensitiveKey(entryKey)
      ? "[redacted]"
      : sanitizeValue(entryValue, entryKey, { ...state, depth: state.depth + 1 });
  }
  if (entries.length > state.options.maxEntries) {
    output["[truncated]"] = `${entries.length - state.options.maxEntries} fields`;
  }
  return output;
}

/**
 * Legacy signature kept for existing imports. The default limits match the old
 * behavior closely enough that existing diagnostics keep their shape.
 */
export function sanitizeDiagnosticValue(value: unknown, seen = new WeakSet<object>()): unknown {
  try {
    return sanitizeValue(value, undefined, {
      seen,
      depth: 0,
      options: { maxString: MAX_STRING, maxDepth: MAX_DEPTH, maxEntries: MAX_ENTRIES },
    });
  } catch (error) {
    return { sanitizationError: error instanceof Error ? sanitizeTextForField(error.message, undefined) : "unknown" };
  }
}

/** Sanitize the optional details payload of one event. Never throws. */
export function sanitizeLogDetails(value: unknown, options: SanitizeOptions = {}): unknown {
  try {
    return sanitizeValue(value, undefined, {
      seen: new WeakSet<object>(),
      depth: 0,
      options: {
        maxString: options.maxString ?? MAX_STRING,
        maxDepth: options.maxDepth ?? MAX_DEPTH,
        maxEntries: options.maxEntries ?? MAX_ENTRIES,
      },
    });
  } catch (error) {
    return { sanitizationError: error instanceof Error ? sanitizeTextForField(error.message, undefined) : "unknown" };
  }
}

/** Explicit refs are public by contract, but their keys still have to be safe. */
export function sanitizeLogRefs(value: unknown): LogRefs | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) continue;
    if (typeof item === "string") {
      const sanitized = sanitizeTextForField(item, key);
      if (sanitized.length > 0 && sanitized.length <= 512) output[key] = sanitized;
    } else if (typeof item === "number" && Number.isFinite(item)) {
      output[key] = String(item);
    } else if (typeof item === "boolean") {
      output[key] = String(item);
    }
  }
  return normalizeRefs(output);
}
