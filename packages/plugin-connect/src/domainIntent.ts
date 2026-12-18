import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
// 域名服务意图（intent.sign 已知类型）：严格解析原始 JSON 字节并生成钱包解释。
// 不执行的 App 数据、不信任调用者给出的用途说明；无法完整识别时返回 null。

export const DOMAIN_INTENT_CONTENT_TYPE = "application/vnd.keymaster.domain-intent+json";

export interface DomainIntent {
  requestId: string;
  service: string;
  method: string;
  path: string;
  input: Record<string, unknown>;
}

export interface DomainIntentExplanation {
  action: string;
  explanation: string;
}

function assertNoDuplicateKeys(text: string): void {
  let pos = 0;
  const fail = (): never => { throw new Error("Invalid JSON"); };
  const skipWs = () => { while (pos < text.length && " \t\n\r".includes(text[pos]!)) pos++; };
  const parseString = (): string => {
    if (text[pos++] !== '"') fail();
    let out = "";
    while (pos < text.length) {
      const ch = text[pos++]!;
      if (ch === '"') return out;
      if (ch === "\\") {
        const esc = text[pos++]!;
        if (esc === "u") {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else {
          const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
          const value = map[esc];
          if (value === undefined) fail();
          out += value;
        }
      } else {
        if (ch < " ") fail();
        out += ch;
      }
    }
    return fail();
  };
  const parseValue = (depth: number): void => {
    if (depth > 16) fail();
    skipWs();
    const ch = text[pos];
    if (ch === "{") {
      pos++;
      const keys = new Set<string>();
      skipWs();
      if (text[pos] === "}") { pos++; return; }
      for (;;) {
        skipWs();
        const key = parseString();
        if (keys.has(key)) fail();
        keys.add(key);
        skipWs();
        if (text[pos++] !== ":") fail();
        parseValue(depth + 1);
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos++] === "}") return;
        fail();
      }
    }
    if (ch === "[") {
      pos++;
      skipWs();
      if (text[pos] === "]") { pos++; return; }
      for (;;) {
        parseValue(depth + 1);
        skipWs();
        if (text[pos] === ",") { pos++; continue; }
        if (text[pos++] === "]") return;
        fail();
      }
    }
    if (ch === '"') { parseString(); return; }
    const match = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(pos));
    if (match) { pos += match[0].length; return; }
    if (text.startsWith("true", pos)) { pos += 4; return; }
    if (text.startsWith("false", pos)) { pos += 5; return; }
    if (text.startsWith("null", pos)) { pos += 4; return; }
    fail();
  };
  parseValue(0);
  skipWs();
  if (pos !== text.length) fail();
}

/** 解析原始字节；重复键、非法编码、多余字段或类型错误均返回 null（按未知意图处理）。 */
export function parseDomainIntent(content: Uint8Array): DomainIntent | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    assertNoDuplicateKeys(text);
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "input,method,path,requestId,service") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.requestId !== "string" || !record.requestId || record.requestId.length > 128) return null;
  if (typeof record.service !== "string" || !record.service) return null;
  if (typeof record.method !== "string" || !record.method) return null;
  if (typeof record.path !== "string" || !record.path) return null;
  if (!record.input || typeof record.input !== "object" || Array.isArray(record.input) || Object.keys(record.input).length === 0) return null;
  return {
    requestId: record.requestId,
    service: record.service,
    method: record.method,
    path: record.path,
    input: record.input as Record<string, unknown>,
  };
}

const NAME_PATH = /^\/v1\/names\/([^/]+)\/(records|listing|transfer)$/u;
const ORDER_PAYMENT_PATH = /^\/v1\/orders\/([^/]+)\/payment$/u;
const REQUEST_ID = /^[a-zA-Z0-9._:-]{1,128}$/u;
const PUBKEY = /^(02|03)[0-9a-f]{64}$/u;
const HEX32 = /^[0-9a-f]{32}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_SAFE = 9007199254740991;
const RECORD_KEY = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/u;
const TEXT_KEYS = new Set(["alias", "description", "url", "email", "location", "notice", "keywords"]);

export type DomainIntentClassification =
  | { kind: "known"; action: string; explanation: string }
  | { kind: "unknown"; business?: { action: string; explanation: string; service: string } }
  | { kind: "invalid"; reason: string };

function isValidServiceOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

function isValidPubkey(value: unknown): value is string {
  if (typeof value !== "string" || !PUBKEY.test(value)) return false;
  try {
    secp256k1.Point.fromHex(value);
    return true;
  } catch {
    return false;
  }
}

function isRecordName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 255 &&
    !value.includes(".") && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function intInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function exactKeys(input: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every(key => key in input) && Object.keys(input).every(key => allowed.has(key));
}

function isP2pkhAddress(value: unknown, network: "main" | "test"): boolean {
  if (typeof value !== "string") return false;
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let decoded: number[] = []; // little-endian
  for (const ch of value) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) return false;
    let carry = digit;
    for (let i = 0; i < decoded.length; i++) {
      const total = decoded[i]! * 58 + carry;
      decoded[i] = total & 0xff;
      carry = total >> 8;
    }
    while (carry > 0) { decoded.push(carry & 0xff); carry >>= 8; }
  }
  let leading = 0;
  while (leading < value.length && value[leading] === "1") leading++;
  const bytes = new Uint8Array(leading + decoded.length);
  bytes.set(decoded.reverse(), leading);
  if (bytes.length !== 25) return false;
  const version = network === "test" ? 0x6f : 0x00;
  if (bytes[0] !== version) return false;
  const hash1 = sha256(bytes.subarray(0, 21));
  const hash2 = sha256(hash1);
  return bytes.subarray(21).every((byte, index) => byte === hash2[index]);
}

const invalid = (reason: string): DomainIntentClassification => ({ kind: "invalid", reason });

function validateRecordsInput(input: Record<string, unknown>): DomainIntentClassification | null {
  if (!exactKeys(input, ["expectedRevision"], ["text", "avatar", "header"])) return invalid("公开资料字段不完整或含未知字段");
  if (!intInRange(input.expectedRevision, 1, MAX_SAFE)) return invalid("expectedRevision 必须是正整数");
  const hasChange = "text" in input || "avatar" in input || "header" in input;
  if (!hasChange) return invalid("未提供任何资料变更");
  if ("text" in input && input.text !== null) {
    const text = input.text;
    if (!text || typeof text !== "object" || Array.isArray(text)) return invalid("text 必须是对象");
    const entries = Object.entries(text as Record<string, unknown>);
    if (entries.length > 64) return invalid("text 记录过多");
    for (const [key, value] of entries) {
      if (!TEXT_KEYS.has(key) && (key.length > 100 || !RECORD_KEY.test(key))) return invalid("text 记录键非法");
      if (value !== null && (typeof value !== "string" || new TextEncoder().encode(value).length > 2048)) return invalid("text 记录值非法");
    }
  }
  for (const key of ["avatar", "header"] as const) {
    if (!(key in input) || input[key] === null) continue;
    const media = input[key];
    if (!media || typeof media !== "object" || Array.isArray(media)) return invalid("媒体引用非法");
    const mediaKeys = Object.keys(media as Record<string, unknown>);
    if (mediaKeys.length !== 1 || mediaKeys[0] !== "seedHashHex" || !HEX64.test((media as Record<string, unknown>).seedHashHex as string)) return invalid("媒体引用非法");
  }
  return null;
}

/**
 * 三分类：known = 已知且参数严格合法；unknown = 非域名业务；
 * invalid = 已知协议操作但参数非法（调用方必须直接报错，不得进入审批）。
 */
function classifyDomainBusiness(intent: DomainIntent, network: "main" | "test"): DomainIntentClassification {
  if (!REQUEST_ID.test(intent.requestId)) return invalid("requestId 非法");
  if (!isValidServiceOrigin(intent.service)) return invalid("目标服务地址非法");
  const { method, path, input } = intent;
  const nameMatch = NAME_PATH.exec(path);
  const orderPayment = ORDER_PAYMENT_PATH.exec(path);

  if (nameMatch && method === "PATCH" && nameMatch[2] === "records") {
    if (!isRecordName(nameMatch[1])) return invalid("域名标签非法");
    const problem = validateRecordsInput(input);
    if (problem) return problem;
    return { kind: "known", action: "修改公开资料", explanation: `更新域名 ${nameMatch[1]} 的公开资料（expectedRevision=${String(input.expectedRevision)}）。` };
  }
  if (nameMatch && method === "PUT" && nameMatch[2] === "listing") {
    if (!isRecordName(nameMatch[1])) return invalid("域名标签非法");
    if (!exactKeys(input, ["expectedRevision", "priceSats", "payoutAddress"])) return invalid("挂牌字段不完整或含未知字段");
    if (!intInRange(input.expectedRevision, 1, MAX_SAFE)) return invalid("expectedRevision 必须是正整数");
    if (!intInRange(input.priceSats, 1, MAX_SAFE)) return invalid("挂牌价格必须是正整数聪");
    if (!isP2pkhAddress(input.payoutAddress, network)) return invalid("收款地址不是当前网络的有效 P2PKH 地址");
    return { kind: "known", action: "挂牌出售", explanation: `挂牌出售域名 ${nameMatch[1]}，价格 ${String(input.priceSats)} 聪，收款地址 ${input.payoutAddress as string}。付款核验后才会转让。` };
  }
  if (nameMatch && method === "DELETE" && nameMatch[2] === "listing") {
    if (!isRecordName(nameMatch[1])) return invalid("域名标签非法");
    if (!exactKeys(input, ["listingId"]) || typeof input.listingId !== "string" || !HEX32.test(input.listingId)) return invalid("listingId 非法");
    return { kind: "known", action: "撤下挂牌", explanation: `撤下域名 ${nameMatch[1]} 的挂牌（listingId=${input.listingId}）。` };
  }
  if (nameMatch && method === "POST" && nameMatch[2] === "transfer") {
    if (!isRecordName(nameMatch[1])) return invalid("域名标签非法");
    if (!exactKeys(input, ["expectedRevision", "newOwnerPublicKeyHex"])) return invalid("转让字段不完整或含未知字段");
    if (!intInRange(input.expectedRevision, 1, MAX_SAFE)) return invalid("expectedRevision 必须是正整数");
    if (!isValidPubkey(input.newOwnerPublicKeyHex)) return invalid("新所有者公钥非法");
    return { kind: "known", action: "转让域名", explanation: `将域名 ${nameMatch[1]} 转让给 ${input.newOwnerPublicKeyHex}，转让后你将失去该域名的所有权。` };
  }
  if (method === "POST" && path === "/v1/renewal-orders") {
    if (!exactKeys(input, ["name", "years", "expectedRevision"])) return invalid("续费订单字段不完整或含未知字段");
    if (!isRecordName(input.name)) return invalid("域名标签非法");
    if (!intInRange(input.years, 1, 100)) return invalid("续费年数必须在 1 到 100 之间");
    if (!intInRange(input.expectedRevision, 1, MAX_SAFE)) return invalid("expectedRevision 必须是正整数");
    return { kind: "known", action: "创建续费订单", explanation: `为域名 ${input.name} 创建 ${String(input.years)} 年续费订单。此指令本身不付款。` };
  }
  if (method === "POST" && path === "/v1/sale-orders") {
    if (!exactKeys(input, ["name", "listingId"])) return invalid("购买订单字段不完整或含未知字段");
    if (!isRecordName(input.name)) return invalid("域名标签非法");
    if (typeof input.listingId !== "string" || !HEX32.test(input.listingId)) return invalid("listingId 非法");
    return { kind: "known", action: "创建二手购买订单", explanation: `为挂牌域名 ${input.name}（listingId=${input.listingId}）创建购买订单。此指令本身不付款。` };
  }
  if (method === "POST" && orderPayment) {
    if (!HEX32.test(orderPayment[1]!)) return invalid("订单 ID 非法");
    if (!exactKeys(input, ["txid"]) || typeof input.txid !== "string" || !HEX64.test(input.txid)) return invalid("txid 非法");
    return { kind: "known", action: "提交订单付款核验", explanation: `向订单 ${orderPayment[1]} 提交付款交易 ${input.txid} 以核验交割。此指令本身不发起付款。` };
  }
  // method/path 形状命中已知命名空间但操作未登记时仍属未知业务；参数问题不升级为已知。
  return { kind: "unknown" };
}

/**
 * 完整分类：业务合法且目标服务归属可信时才为 known。
 * trustedServiceOrigins 来自已验证发布（或宿主目录）的服务 origin 列表；
 * 无法确认归属（未提供列表或服务不在列表内）时降为 unknown，只转人工。
 */
export function classifyDomainIntent(intent: DomainIntent, network: "main" | "test", trustedServiceOrigins?: readonly string[]): DomainIntentClassification {
  const business = classifyDomainBusiness(intent, network);
  if (business.kind !== "known") return business;
  if (!trustedServiceOrigins?.includes(intent.service)) {
    return { kind: "unknown", business: { action: business.action, explanation: business.explanation, service: intent.service } };
  }
  return business;
}
