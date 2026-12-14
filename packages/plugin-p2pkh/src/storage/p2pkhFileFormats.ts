/** 历史文件格式与路径。 */
export const P2PKH_HISTORY_FORMAT = "keymaster.p2pkh-history";
export const P2PKH_HISTORY_VERSION = 1;
/** 单个网络的历史文件字节上限：32 MiB。 */
export const P2PKH_HISTORY_MAX_BYTES = 32 * 1024 * 1024;

const TXID_PATTERN = /^[0-9a-f]{64}$/u;
const NETWORKS = ["main", "test"] as const;
export type P2pkhFileNetwork = (typeof NETWORKS)[number];

/** 历史记录条目（与 P2pkhHistoryRecord 的持久化字段一致）。 */
export interface P2pkhHistoryEntryV1 {
  txid: string;
  /** 确认高度；未确认为 0。 */
  height: number;
  /** WoC history 返回的手续费（聪）；缺失时省略。 */
  fee?: number;
}

/** 历史文件。 */
export interface P2pkhHistoryFileV1 {
  format: typeof P2PKH_HISTORY_FORMAT;
  version: typeof P2PKH_HISTORY_VERSION;
  records: P2pkhHistoryEntryV1[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** 历史文件路径（模块根下相对路径）。 */
export function p2pkhHistoryPath(network: P2pkhFileNetwork): string {
  if (!NETWORKS.includes(network)) throw new Error("P2PKH network is invalid");
  return "history.json";
}

/**
 * 严格解析历史文件；任何非法记录导致整个文件视为损坏（返回 undefined），
 * 上层按“历史不可用”处理，不猜测缺失数据。
 */
export function parseP2pkhHistoryFile(bytes: Uint8Array): P2pkhHistoryEntryV1[] | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > P2PKH_HISTORY_MAX_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed.format !== P2PKH_HISTORY_FORMAT || parsed.version !== P2PKH_HISTORY_VERSION) return undefined;
  if (!Array.isArray(parsed.records) || parsed.records.length > 1_000_000) return undefined;
  const records: P2pkhHistoryEntryV1[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.records) {
    if (!isRecord(entry)) return undefined;
    const txid = typeof entry.txid === "string" ? entry.txid.toLowerCase() : "";
    if (!TXID_PATTERN.test(txid) || seen.has(txid)) return undefined;
    if (!Number.isSafeInteger(entry.height) || (entry.height as number) < 0) return undefined;
    if (entry.fee !== undefined && (!Number.isSafeInteger(entry.fee) || (entry.fee as number) < 0)) return undefined;
    seen.add(txid);
    records.push({
      txid,
      height: entry.height as number,
      ...(entry.fee === undefined ? {} : { fee: entry.fee as number }),
    });
  }
  return records;
}

export function serializeP2pkhHistoryFile(records: readonly P2pkhHistoryEntryV1[]): Uint8Array {
  const normalized = records.map((entry) => ({
    txid: entry.txid.toLowerCase(),
    height: entry.height,
    ...(entry.fee === undefined ? {} : { fee: entry.fee }),
  }));
  return new TextEncoder().encode(`${JSON.stringify({ format: P2PKH_HISTORY_FORMAT, version: P2PKH_HISTORY_VERSION, records: normalized })}\n`);
}

