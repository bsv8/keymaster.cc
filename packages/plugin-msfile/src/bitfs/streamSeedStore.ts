import type { MsFileContent } from "../msfileContent.js";
// StreamSeed 的 bitfs-journal 持久化层。
//
// Program/Node 的 exact 字节始终留在当前 Key 的 MSFile 内容根；本层只把
// 已验证的身份、链状态、冲突、follow 和控制出站证据写入独立 bitfs-journal。
// 所有状态替换使用 ModuleFileStore 的 ifRevision/ifNoneMatch CAS。

/** 存储行修订号（十进制字符串）；与旧文件句柄的 revision 形状兼容。 */
export type StorageObjectRevision = string;
import type { SqliteDomainClient, SqliteStep, SqliteValue } from "@keymaster/contracts";
const STREAM_PROGRAMS_STORE = "stream_programs";
const STREAM_NODES_STORE = "stream_nodes";
const STREAM_CONFLICTS_STORE = "stream_conflicts";
const STREAM_FOLLOWS_STORE = "stream_follows";
const STREAM_STREAMS_STORE = "stream_streams";
const STREAM_NOTIFICATIONS_STORE = "stream_notifications";
const STREAM_OUTBOX_STORE = "stream_outbox";
const STREAM_INBOX_STORE = "stream_inbox";
import { dbConflict, isDbConflict } from "../storage/rowStore.js";
import {
  bytesToHex,
  decodeControl,
  newChannelPublicKey,
  parseDigestHex,
  parseStreamIDHex,
  parseArtifact,
  readVersionKind,
  verifyNodeObjectWithSeedHash,
  verifyProgramObject,
  type ControlKind,
  type ControlMessage,
  type VerifiedNode,
  type VerifiedProgram,
} from "streamseed";
import type { MsFileSeedMeta } from "../msfile/public/types.js";

const FORMAT = "keymaster.streamseed-journal";
const VERSION = 1;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const PUBLIC_KEY_PATTERN = /^(02|03)[0-9a-f]{64}$/u;
const UINT64_MAX = 0xffffffffffffffffn;

export interface StreamSeedProgramRecord {
  streamIdHex: string;
  channelPublisherKeyHex: string;
  nodePublisherKeyHex: string;
  registeredAt: string;
}

export interface StreamSeedNodeRecord {
  streamIdHex: string;
  nodeId: string;
  nodeSeedHashHex: string;
  kind: 2 | 3;
  refs: Array<{ nodeId: string; nodeSeedHashHex: string }>;
  registeredAt: string;
}

export interface StreamSeedConflictRecord {
  streamIdHex: string;
  nodeId: string;
  canonicalNodeSeedHashHex: string | null;
  conflictingNodeSeedHashHex: string;
  reason: "node-conflict" | "sequence-conflict";
  detectedAt: string;
}

export interface StreamSeedFollowRecord {
  streamIdHex: string;
  followerPublicKeyHex: string;
  createdAt: string;
  updatedAt: string;
  /** 节目级公开 Hash 需求；节点购买只复用该请求，不再广播。 */
  requestMessageId?: string;
  demandDigestHex?: string;
  expiresAtMs?: number;
  windowLeaseId?: string;
}

export interface StreamSeedStreamState {
  streamIdHex: string;
  latestNodeId: string | null;
  latestNodeSeedHashHex: string | null;
  sealed: boolean;
  updatedAt: string;
}

export interface StreamSeedStateSnapshot {
  record: StreamSeedStreamState;
  revision: StorageObjectRevision;
}

export type StreamSeedControlOutboxState = "prepared" | "sent" | "result-unknown" | "confirmed";

export interface StreamSeedControlOutboxContext {
  kind: ControlKind;
  streamIdHex?: string;
  peerPublicKeyHex?: string;
  demandIdHex?: string;
  requestIdHex?: string;
  /** NodeRequest 的稳定采购绑定；重连和页面恢复必须复用 exact bytes。 */
  nodeId?: string;
  nodeSeedHashHex?: string;
  quoteDigestHex?: string;
}

export interface StreamSeedControlOutboxRecord {
  idHex: string;
  kind: ControlKind;
  state: StreamSeedControlOutboxState;
  streamIdHex?: string;
  peerPublicKeyHex?: string;
  demandIdHex?: string;
  requestIdHex?: string;
  nodeId?: string;
  nodeSeedHashHex?: string;
  quoteDigestHex?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StreamSeedControlRequestRecord {
  requestIdHex: string;
  requestDigestHex: string;
  streamIdHex: string;
  buyerPublicKeyHex: string;
  sessionId: string;
  createdAt: string;
}

export interface StreamSeedNodeNotificationRecord {
  streamIdHex: string;
  nodeId: string;
  nodeSeedHashHex: string;
  publisherPublicKeyHex: string;
  messageId: string;
  expiresAtMs: number;
  receivedAt: string;
}

export type StreamSeedStoredObjectRegistration =
  | { kind: "ordinary" }
  | { kind: "invalid" }
  | { kind: "program"; streamIdHex: string; registered: boolean }
  | { kind: "node"; streamIdHex: string; nodeId: string; nodeSeedHashHex: string; registered: boolean };

export interface StreamSeedVerifiedProgram {
  record: StreamSeedProgramRecord;
  verified: VerifiedProgram;
  bytes: Uint8Array;
  meta: MsFileSeedMeta;
}

export interface StreamSeedVerifiedNode {
  record: StreamSeedNodeRecord;
  verified: VerifiedNode;
  bytes: Uint8Array;
  meta: MsFileSeedMeta;
}

export interface StreamSeedNodeRegistration {
  node: StreamSeedVerifiedNode;
  created: boolean;
  conflict?: StreamSeedConflictRecord;
}

export class StreamSeedRequestConflictError extends Error {
  readonly code = "REQUEST_BINDING_MISMATCH";
  constructor() {
    super("StreamSeed request ID is already bound to different exact bytes");
    this.name = "StreamSeedRequestConflictError";
  }
}

export interface StreamSeedStore {
  registerProgram(streamIdHex: string, signal?: AbortSignal): Promise<StreamSeedVerifiedProgram>;
  readProgram(streamIdHex: string, signal?: AbortSignal): Promise<StreamSeedVerifiedProgram | undefined>;
  registerNode(input: { streamIdHex: string; nodeId: string; nodeSeedHashHex: string }, signal?: AbortSignal): Promise<StreamSeedNodeRegistration>;
  readNode(streamIdHex: string, nodeId: string, signal?: AbortSignal): Promise<StreamSeedVerifiedNode | undefined>;
  listPrograms(signal?: AbortSignal): Promise<StreamSeedProgramRecord[]>;
  listNodes(streamIdHex?: string, signal?: AbortSignal): Promise<StreamSeedNodeRecord[]>;
  listConflicts(streamIdHex?: string, signal?: AbortSignal): Promise<StreamSeedConflictRecord[]>;
  listFollows(streamIdHex?: string, signal?: AbortSignal): Promise<StreamSeedFollowRecord[]>;
  setFollow(streamIdHex: string, followerPublicKeyHex: string, nowMs: number, demand?: { requestMessageId: string; demandDigestHex: string; expiresAtMs: number; windowLeaseId: string }): Promise<StreamSeedFollowRecord>;
  removeFollow(streamIdHex: string, followerPublicKeyHex: string): Promise<void>;
  /** 完整读取已存 Seed，并按 StreamSeed wire kind 补登记 Program 或 DATA/END。 */
  registerStoredObject(seedHashHex: string, signal?: AbortSignal): Promise<StreamSeedStoredObjectRegistration>;
  /** 列出内容根中的 MasterSeed；分类前不假设其属于 StreamSeed。 */
  listStoredSeeds(signal?: AbortSignal): Promise<string[]>;
  /** 按完整节点 Seed Hash 去重已校验通知；身份冲突时返回 conflict。 */
  claimNodeNotification(input: { streamIdHex: string; nodeId: string; nodeSeedHashHex: string; publisherPublicKeyHex: string; messageId: string; expiresAtMs: number }, nowMs: number): Promise<{ created: boolean; conflict: boolean }>;
  listNodeNotifications(streamIdHex?: string, signal?: AbortSignal): Promise<StreamSeedNodeNotificationRecord[]>;
  getStreamState(streamIdHex: string): Promise<StreamSeedStateSnapshot | undefined>;
  backfillStreamState(streamIdHex: string, nodes: readonly StreamSeedNodeRecord[], blockedNodeIds?: ReadonlySet<string>, nowMs?: number): Promise<StreamSeedStateSnapshot>;
  findSeedReferences(seedHashHex: string, signal?: AbortSignal): Promise<{ programs: string[]; nodes: Array<{ streamIdHex: string; nodeId: string }> }>;
  prepareControlOutbound(message: ControlMessage, context: StreamSeedControlOutboxContext, nowMs: number): Promise<{ idHex: string; bytes: Uint8Array; record: StreamSeedControlOutboxRecord }>;
  markControlOutbound(idHex: string, state: StreamSeedControlOutboxState, nowMs: number, expectedRevision?: StorageObjectRevision): Promise<StreamSeedControlOutboxRecord>;
  restoreControlOutbound(idHex: string): Promise<{ message: ControlMessage; record: StreamSeedControlOutboxRecord } | undefined>;
  listControlOutbox(signal?: AbortSignal): Promise<StreamSeedControlOutboxRecord[]>;
  claimControlRequest(input: { requestIdHex: string; requestDigestHex: string; streamIdHex: string; buyerPublicKeyHex: string; sessionId: string; bytes: Uint8Array }, nowMs: number): Promise<{ record: StreamSeedControlRequestRecord; created: boolean }>;
}

export function createStreamSeedStore(input: {
  content: Pick<MsFileContent, "listSeedHashes" | "read">;
  database: SqliteDomainClient;
}): StreamSeedStore {
  const { content } = input;
  const database = input.database;
  const DOMAIN = "bitfs";

  type KeyParts = readonly string[];
  type StreamRow = Record<string, unknown>;
  const optText = (row: StreamRow, key: string): string | undefined =>
    row[key] === null || row[key] === undefined ? undefined : String(row[key]);
  const cleanStreamRecord = (record: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) if (value !== undefined) out[key] = value;
    return out;
  };
  interface TableSpec {
    get: string;
    insert?: string;
    upsertCas?: string;
    remove?: string;
    listAll?: string;
    listByStream?: string;
    listBySeed?: string;
    /** 由行组装业务记录；纯字节行返回 null。key 用于补齐行内未回选的键列。 */
    fromRow: (row: StreamRow, key: KeyParts, refs?: readonly StreamRow[]) => Record<string, unknown> | null;
    insertParams: (key: KeyParts, fields: Record<string, unknown>, rev: number, record: Record<string, unknown> | null, bytes: Uint8Array | null) => SqliteValue[];
    /** 主行写入后同事务追加的子行步骤（节点 refs）。 */
    extraSteps?: (key: KeyParts, record: Record<string, unknown>) => SqliteStep[];
  }
  const nodeRefsOf = (refs: readonly StreamRow[] | undefined): Array<{ nodeId: string; nodeSeedHashHex: string }> =>
    (refs ?? []).map((row) => ({ nodeId: String(row.ref_node_id), nodeSeedHashHex: String(row.ref_seed_hash) }));
  const SPECS: Record<string, TableSpec> = {
    [STREAM_PROGRAMS_STORE]: {
      get: "bitfs.getStreamProgram", insert: "bitfs.insertStreamProgram", upsertCas: "bitfs.upsertStreamProgramCas",
      listAll: "bitfs.listStreamPrograms",
      fromRow: (row, key) => ({
        streamIdHex: String(row.stream_id ?? key[0]),
        channelPublisherKeyHex: String(row.channel_publisher_key_hex),
        nodePublisherKeyHex: String(row.node_publisher_key_hex),
        registeredAt: String(row.registered_at),
      }),
      insertParams: (key, _fields, rev, record) => [key[0]!, rev, String(record?.channelPublisherKeyHex ?? ""), String(record?.nodePublisherKeyHex ?? ""), String(record?.registeredAt ?? "")],
    },
    [STREAM_NODES_STORE]: {
      get: "bitfs.getStreamNode", insert: "bitfs.insertStreamNode", upsertCas: "bitfs.upsertStreamNodeCas",
      listAll: "bitfs.listStreamNodesAll", listByStream: "bitfs.listStreamNodesByStream", listBySeed: "bitfs.listStreamNodesBySeed",
      fromRow: (row, key, refs) => ({
        streamIdHex: String(row.stream_id ?? key[0]),
        nodeId: String(row.node_id ?? key[1]),
        nodeSeedHashHex: String(row.seed_hash),
        kind: Number(row.kind),
        refs: nodeRefsOf(refs),
        registeredAt: String(row.registered_at),
      }),
      insertParams: (key, _fields, rev, record) => [key[0]!, key[1]!, String(record?.nodeSeedHashHex ?? ""), rev, Number(record?.kind ?? 0), String(record?.registeredAt ?? "")],
      extraSteps: (key, record) => {
        const refs = (record.refs as Array<{ nodeId: string; nodeSeedHashHex: string }> | undefined) ?? [];
        return [
          { statementId: "bitfs.deleteStreamNodeRefs", params: [key[0]!, key[1]!] },
          ...refs.map((ref, ord) => ({
            statementId: "bitfs.insertStreamNodeRef",
            params: [key[0]!, key[1]!, ord, ref.nodeId, ref.nodeSeedHashHex] as SqliteValue[],
          })),
        ];
      },
    },
    [STREAM_CONFLICTS_STORE]: {
      get: "bitfs.getStreamConflict", upsertCas: "bitfs.upsertStreamConflictCas",
      listAll: "bitfs.listStreamConflictsAll", listByStream: "bitfs.listStreamConflictsByStream",
      fromRow: (row, key) => ({
        streamIdHex: String(row.stream_id ?? key[0]),
        nodeId: String(row.node_id ?? key[1]),
        canonicalNodeSeedHashHex: optText(row, "canonical_node_seed_hash_hex") ?? null,
        conflictingNodeSeedHashHex: String(row.seed_hash ?? key[2]),
        reason: String(row.reason),
        detectedAt: String(row.detected_at),
      }),
      insertParams: (key, _fields, rev, record) => [key[0]!, key[1]!, key[2]!, rev, (record?.canonicalNodeSeedHashHex as string | null | undefined) ?? null, String(record?.reason ?? ""), String(record?.detectedAt ?? "")],
    },
    [STREAM_FOLLOWS_STORE]: {
      get: "bitfs.getStreamFollow", upsertCas: "bitfs.upsertStreamFollowCas", remove: "bitfs.deleteStreamFollow",
      listAll: "bitfs.listStreamFollowsAll", listByStream: "bitfs.listStreamFollowsByStream",
      fromRow: (row, key) => cleanStreamRecord({
        streamIdHex: String(row.stream_id ?? key[0]),
        followerPublicKeyHex: String(row.follower ?? key[1]),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        requestMessageId: optText(row, "request_message_id"),
        demandDigestHex: optText(row, "demand_digest_hex"),
        expiresAtMs: row.expires_at_ms === null || row.expires_at_ms === undefined ? undefined : Number(row.expires_at_ms),
        windowLeaseId: optText(row, "window_lease_id"),
      }),
      insertParams: (key, _fields, rev, record) => [
        key[0]!, key[1]!, rev, String(record?.createdAt ?? ""), String(record?.updatedAt ?? ""),
        (record?.requestMessageId as string | undefined) ?? null, (record?.demandDigestHex as string | undefined) ?? null,
        (record?.expiresAtMs as number | undefined) ?? null, (record?.windowLeaseId as string | undefined) ?? null,
      ],
    },
    [STREAM_STREAMS_STORE]: {
      get: "bitfs.getStreamState", insert: "bitfs.insertStreamState", upsertCas: "bitfs.upsertStreamStateCas",
      fromRow: (row, key) => cleanStreamRecord({
        streamIdHex: String(row.stream_id ?? key[0]),
        latestNodeId: optText(row, "latest_node_id") ?? null,
        latestNodeSeedHashHex: optText(row, "latest_node_seed_hash") ?? null,
        sealed: Number(row.sealed) !== 0,
        updatedAt: String(row.updated_at),
      }),
      insertParams: (key, _fields, rev, record) => [
        key[0]!, rev, (record?.latestNodeId as string | null | undefined) ?? null,
        (record?.latestNodeSeedHashHex as string | null | undefined) ?? null,
        record?.sealed === true ? 1 : 0, String(record?.updatedAt ?? ""),
      ],
    },
    [STREAM_NOTIFICATIONS_STORE]: {
      get: "bitfs.getStreamNotification", insert: "bitfs.insertStreamNotification",
      listAll: "bitfs.listStreamNotificationsAll", listByStream: "bitfs.listStreamNotificationsByStream",
      fromRow: (row) => ({
        streamIdHex: String(row.stream_id),
        nodeId: String(row.node_id),
        nodeSeedHashHex: String(row.node_seed_hash),
        publisherPublicKeyHex: String(row.publisher_public_key_hex),
        messageId: String(row.message_id),
        expiresAtMs: Number(row.expires_at_ms),
        receivedAt: String(row.received_at),
      }),
      insertParams: (key, _fields, rev, record) => [
        key[0]!, String(record?.streamIdHex ?? ""), rev, String(record?.nodeId ?? ""),
        String(record?.nodeSeedHashHex ?? ""), String(record?.publisherPublicKeyHex ?? ""),
        String(record?.messageId ?? ""), Number(record?.expiresAtMs ?? 0), String(record?.receivedAt ?? ""),
      ],
    },
    [STREAM_OUTBOX_STORE]: {
      get: "bitfs.getStreamOutbox", insert: "bitfs.insertStreamOutbox", upsertCas: "bitfs.upsertStreamOutboxCas",
      listAll: "bitfs.listStreamOutboxAll",
      fromRow: (row, key) => row.kind === null || row.kind === undefined ? null : cleanStreamRecord({
        idHex: String(row.hash ?? key[0]),
        kind: Number(row.kind),
        state: String(row.state),
        streamIdHex: optText(row, "stream_id"),
        peerPublicKeyHex: optText(row, "peer_public_key_hex"),
        demandIdHex: optText(row, "demand_id_hex"),
        requestIdHex: optText(row, "request_id_hex"),
        nodeId: optText(row, "node_id"),
        nodeSeedHashHex: optText(row, "node_seed_hash_hex"),
        quoteDigestHex: optText(row, "quote_digest_hex"),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }),
      insertParams: (key, _fields, rev, record, bytes) => [
        key[0]!, rev,
        record === null ? null : Number(record.kind ?? 0),
        (record?.state as string | undefined) ?? null,
        (record?.streamIdHex as string | undefined) ?? null,
        (record?.peerPublicKeyHex as string | undefined) ?? null,
        (record?.demandIdHex as string | undefined) ?? null,
        (record?.requestIdHex as string | undefined) ?? null,
        (record?.nodeId as string | undefined) ?? null,
        (record?.nodeSeedHashHex as string | undefined) ?? null,
        (record?.quoteDigestHex as string | undefined) ?? null,
        (record?.createdAt as string | undefined) ?? null,
        (record?.updatedAt as string | undefined) ?? null,
        bytes,
      ],
    },
    [STREAM_INBOX_STORE]: {
      get: "bitfs.getStreamInbox", insert: "bitfs.insertStreamInbox",
      fromRow: (row, key) => row.request_digest_hex === null || row.request_digest_hex === undefined ? null : ({
        requestIdHex: String(row.request_id ?? key[0]),
        requestDigestHex: String(row.request_digest_hex),
        streamIdHex: String(row.stream_id),
        buyerPublicKeyHex: String(row.buyer_public_key_hex),
        sessionId: String(row.session_id),
        createdAt: String(row.created_at),
      }),
      insertParams: (key, _fields, rev, record, bytes) => [
        key[0]!, rev,
        (record?.requestDigestHex as string | undefined) ?? null,
        (record?.streamIdHex as string | undefined) ?? null,
        (record?.buyerPublicKeyHex as string | undefined) ?? null,
        (record?.sessionId as string | undefined) ?? null,
        (record?.createdAt as string | undefined) ?? null,
        bytes,
      ],
    },
  };
  const specOf = (store: string): TableSpec => {
    const spec = SPECS[store];
    if (!spec) throw new Error(`StreamSeed store ${store} is not registered`);
    return spec;
  };
  const keyParts = (key: string | KeyParts): KeyParts => typeof key === "string" ? [key] : key;

  interface RawRow { rev: number; record: Record<string, unknown> | null; bytes?: Uint8Array }
  async function loadNodeRefs(store: string, key: KeyParts): Promise<StreamRow[]> {
    if (store !== STREAM_NODES_STORE) return [];
    const rows = await database.query(DOMAIN, "bitfs.listStreamNodeRefs", [key[0]!]);
    return rows.filter((row) => String(row.node_id) === String(key[1]));
  }
  async function readRaw(store: string, key: KeyParts): Promise<RawRow | undefined> {
    const spec = specOf(store);
    const rows = await database.query(DOMAIN, spec.get, [...key]);
    const row = rows[0];
    if (!row) return undefined;
    const refs = store === STREAM_NODES_STORE ? await loadNodeRefs(store, key) : undefined;
    return {
      rev: Number(row.rev),
      record: spec.fromRow(row, key, refs),
      ...(row.bytes instanceof Uint8Array ? { bytes: row.bytes as Uint8Array } : {}),
    };
  }

  async function readRow<T>(store: string, key: string | KeyParts, parse: (value: unknown) => T): Promise<{ record: T; revision: StorageObjectRevision } | undefined> {
    const raw = await readRaw(store, keyParts(key));
    if (!raw || raw.record === null) return undefined;
    return { record: parse({ format: FORMAT, version: VERSION, ...raw.record }), revision: String(raw.rev) as StorageObjectRevision };
  }

  async function putRow<T>(
    store: string,
    key: string | KeyParts,
    fields: Record<string, unknown>,
    record: T,
    condition: { ifRevision?: StorageObjectRevision; ifNoneMatch?: true },
  ): Promise<StorageObjectRevision> {
    const spec = specOf(store);
    const parts = keyParts(key);
    const existing = await readRaw(store, parts);
    // ifNoneMatch 只认已带业务记录的行：纯字节行（putRowBytesIfAbsent 先行）不算冲突，
    // 否则 claimControlRequest/prepareControlOutbound 的“先字节后记录”两段式必然失败。
    if (condition.ifNoneMatch === true && existing !== undefined && existing.record !== null) throw dbConflict("StreamSeed journal row already exists");
    if (condition.ifRevision !== undefined && String(existing?.rev) !== condition.ifRevision) throw dbConflict("StreamSeed journal revision changed");
    const rev = (existing?.rev ?? 0) + 1;
    const recordObject = record as unknown as Record<string, unknown>;
    const bytes = existing?.bytes ?? null;
    const extra = spec.extraSteps?.(parts, recordObject) ?? [];
    try {
      if (existing === undefined && spec.insert) {
        await database.transact(DOMAIN, [{ statementId: spec.insert, params: spec.insertParams(parts, fields, rev, recordObject, bytes), expectChanges: 1 }, ...extra]);
      } else if (existing === undefined && spec.upsertCas) {
        await database.transact(DOMAIN, [{ statementId: spec.upsertCas, params: [...spec.insertParams(parts, fields, rev, recordObject, bytes), 0], expectChanges: 1 }, ...extra]);
      } else if (existing === undefined) {
        throw new Error(`StreamSeed store ${store} has no insert statement`);
      } else {
        if (!spec.upsertCas) throw new Error(`StreamSeed store ${store} has no cas statement`);
        await database.transact(DOMAIN, [{ statementId: spec.upsertCas, params: [...spec.insertParams(parts, fields, rev, recordObject, bytes), existing.rev], expectChanges: 1 }, ...extra]);
      }
    } catch (error) {
      if (isDbConflict(error)) {
        throw dbConflict(condition.ifNoneMatch === true ? "StreamSeed journal row already exists" : "StreamSeed journal revision changed");
      }
      const raced = await readRaw(store, parts).catch(() => undefined);
      if (raced && condition.ifNoneMatch === true && raced.record !== null) throw dbConflict("StreamSeed journal row already exists");
      if (raced && condition.ifRevision !== undefined) throw dbConflict("StreamSeed journal revision changed");
      throw error;
    }
    return String(rev) as StorageObjectRevision;
  }

  async function listRows<T>(
    store: string,
    parse: (value: unknown) => T,
    options: { streamId?: string; seedHash?: string; signal?: AbortSignal } = {},
  ): Promise<Array<{ record: T; revision: StorageObjectRevision }>> {
    options.signal?.throwIfAborted();
    const spec = specOf(store);
    const chosen = options.seedHash !== undefined && spec.listBySeed
      ? [spec.listBySeed, [options.seedHash]] as const
      : options.streamId !== undefined && spec.listByStream
        ? [spec.listByStream, [options.streamId]] as const
        : spec.listAll !== undefined ? [spec.listAll, undefined] as const : undefined;
    if (!chosen) throw new Error(`StreamSeed store ${store} has no list statement`);
    const [statementId, params] = chosen;
    const rows = await database.query(DOMAIN, statementId, params);
    let refsByNode: Map<string, StreamRow[]> | undefined;
    if (store === STREAM_NODES_STORE) {
      const refRows = await database.query(DOMAIN, options.streamId !== undefined ? "bitfs.listStreamNodeRefs" : "bitfs.listAllStreamNodeRefs", options.streamId !== undefined ? [options.streamId] : undefined);
      refsByNode = new Map();
      for (const row of refRows) {
        const nodeKey = `${String(row.stream_id)}\u0000${String(row.node_id)}`;
        (refsByNode.get(nodeKey) ?? refsByNode.set(nodeKey, []).get(nodeKey)!).push(row);
      }
    }
    const results: Array<{ record: T; revision: StorageObjectRevision }> = [];
    for (const row of rows) {
      const key: KeyParts = [String(row.stream_id ?? ""), String(row.node_id ?? ""), String(row.seed_hash ?? "")];
      const refs = refsByNode?.get(`${String(row.stream_id ?? "")}\u0000${String(row.node_id ?? "")}`);
      const record = spec.fromRow(row, key, refs);
      if (record === null) continue;
      results.push({ record: parse({ format: FORMAT, version: VERSION, ...record }), revision: String(row.rev) as StorageObjectRevision });
    }
    return results;
  }

  async function getRowBytes(store: string, key: string | KeyParts): Promise<Uint8Array | undefined> {
    const raw = await readRaw(store, keyParts(key));
    return raw?.bytes?.slice();
  }

  async function putRowBytesIfAbsent(store: string, key: string | KeyParts, fields: Record<string, unknown>, bytes: Uint8Array): Promise<void> {
    const spec = specOf(store);
    const parts = keyParts(key);
    if (!spec.insert) throw new Error(`StreamSeed store ${store} has no insert statement`);
    if (await readRaw(store, parts) !== undefined) throw dbConflict("StreamSeed journal row already exists");
    try {
      await database.transact(DOMAIN, [{ statementId: spec.insert, params: spec.insertParams(parts, fields, 1, null, bytes.slice()), expectChanges: 1 }]);
    } catch (error) {
      if (isDbConflict(error) || await readRaw(store, parts).catch(() => undefined) !== undefined) {
        throw dbConflict("StreamSeed journal row already exists");
      }
      throw error;
    }
  }

  async function deleteRow(store: string, key: string | KeyParts): Promise<void> {
    const spec = specOf(store);
    if (!spec.remove) throw new Error(`StreamSeed store ${store} has no delete statement`);
    await database.execute(DOMAIN, spec.remove, [...keyParts(key)]);
  }

  const programKey = (streamId: string) => assertHash(streamId);
  const nodeKey = (streamId: string, nodeId: string): [string, string] => [assertHash(streamId), assertNodeId(nodeId)];
  const conflictKey = (streamId: string, nodeId: string, seedHash: string): [string, string, string] => [assertHash(streamId), assertNodeId(nodeId), assertHash(seedHash)];
  const followKey = (streamId: string, follower: string): [string, string] => [assertHash(streamId), assertPublicKey(follower)];

  async function readProgramRecord(streamIdHex: string): Promise<StreamSeedProgramRecord | undefined> {
    const saved = await readRow(STREAM_PROGRAMS_STORE, programKey(streamIdHex), parseProgramRecord);
    return saved?.record;
  }

  async function readNodeRecord(streamIdHex: string, nodeId: string): Promise<StreamSeedNodeRecord | undefined> {
    const saved = await readRow(STREAM_NODES_STORE, nodeKey(streamIdHex, nodeId), parseNodeRecord);
    return saved?.record;
  }

  async function loadProgram(streamIdHex: string, signal?: AbortSignal): Promise<StreamSeedVerifiedProgram | undefined> {
    const id = assertHash(streamIdHex);
    const record = await readProgramRecord(id);
    if (!record) return undefined;
    const verified = await verifyProgramFromContent(content, id, signal);
    if (record.channelPublisherKeyHex !== bytesToHex(verified.verified.info.channelPublisherKey)
      || record.nodePublisherKeyHex !== bytesToHex(verified.verified.info.nodePublisherKey)) {
      throw new Error("StreamSeed Program journal identity does not match verified bytes");
    }
    return { record, verified: verified.verified, bytes: verified.bytes, meta: verified.meta };
  }

  async function loadNode(streamIdHex: string, nodeId: string, signal?: AbortSignal): Promise<StreamSeedVerifiedNode | undefined> {
    const streamId = assertHash(streamIdHex);
    const id = assertNodeId(nodeId);
    const record = await readNodeRecord(streamId, id);
    if (!record) return undefined;
    const program = await loadProgram(streamId, signal);
    if (!program) throw new Error("StreamSeed Node has no verified Program");
    const verified = await verifyNodeFromContent(content, program.verified, record, signal);
    return { record, verified: verified.verified, bytes: verified.bytes, meta: verified.meta };
  }

  async function advanceStreamState(streamIdHex: string, node: StreamSeedNodeRecord, nowMs: number): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const saved = await readRow(STREAM_STREAMS_STORE, programKey(streamIdHex), parseStreamState);
      const current = saved?.record;
      if (current?.sealed && current.latestNodeId !== null && BigInt(node.nodeId) > BigInt(current.latestNodeId)) {
        await recordConflict(streamIdHex, node, current.latestNodeSeedHashHex, "sequence-conflict", nowMs);
        return;
      }
      if (current?.latestNodeId !== null && current?.latestNodeId !== undefined) {
        const latest = BigInt(current.latestNodeId);
        const incoming = BigInt(node.nodeId);
        if (incoming <= latest) return;
        if (incoming !== latest + 1n) return;
        const first = node.refs[0];
        if (!first || first.nodeId !== current.latestNodeId || first.nodeSeedHashHex !== current.latestNodeSeedHashHex) {
          await recordConflict(streamIdHex, node, current.latestNodeSeedHashHex, "sequence-conflict", nowMs);
          return;
        }
      } else if (BigInt(node.nodeId) !== 0n) {
        return;
      }
      const next: StreamSeedStreamState = {
        streamIdHex,
        latestNodeId: node.nodeId,
        latestNodeSeedHashHex: node.nodeSeedHashHex,
        sealed: node.kind === 3,
        updatedAt: iso(nowMs),
      };
      try {
        await putRow(STREAM_STREAMS_STORE, programKey(streamIdHex), { streamId: programKey(streamIdHex) }, next, saved === undefined ? { ifNoneMatch: true } : { ifRevision: saved.revision });
        return;
      } catch (error) {
        if (!isCasConflict(error)) throw error;
      }
    }
    throw new Error("StreamSeed stream state CAS did not converge");
  }

  async function recordConflict(streamIdHex: string, node: StreamSeedNodeRecord, canonical: string | null, reason: StreamSeedConflictRecord["reason"], nowMs: number): Promise<StreamSeedConflictRecord> {
    const record: StreamSeedConflictRecord = {
      streamIdHex,
      nodeId: node.nodeId,
      canonicalNodeSeedHashHex: canonical,
      conflictingNodeSeedHashHex: node.nodeSeedHashHex,
      reason,
      detectedAt: iso(nowMs),
    };
    const key = conflictKey(streamIdHex, node.nodeId, node.nodeSeedHashHex);
    const existing = await readRow(STREAM_CONFLICTS_STORE, key, parseConflictRecord);
    if (existing) {
      if (existing.record.canonicalNodeSeedHashHex !== canonical || existing.record.reason !== reason) {
        throw new Error("StreamSeed conflict journal identity changed");
      }
      return existing.record;
    }
    try {
      await putRow(STREAM_CONFLICTS_STORE, key, { streamId: key[0], nodeId: key[1], seedHashHex: key[2] }, record, { ifNoneMatch: true });
    } catch (error) {
      if (!isCasConflict(error)) throw error;
      const raced = await readRow(STREAM_CONFLICTS_STORE, key, parseConflictRecord);
      if (!raced || raced.record.canonicalNodeSeedHashHex !== canonical || raced.record.reason !== reason) throw error;
      return raced.record;
    }
    return record;
  }

  const api: StreamSeedStore = {
    async registerProgram(streamIdHex, signal) {
      const id = assertHash(streamIdHex);
      const verified = await verifyProgramFromContent(content, id, signal);
      const record: StreamSeedProgramRecord = {
        streamIdHex: id,
        channelPublisherKeyHex: bytesToHex(verified.verified.info.channelPublisherKey),
        nodePublisherKeyHex: bytesToHex(verified.verified.info.nodePublisherKey),
        registeredAt: iso(Date.now()),
      };
      const existing = await readProgramRecord(id);
      if (existing) {
        if (existing.channelPublisherKeyHex !== record.channelPublisherKeyHex || existing.nodePublisherKeyHex !== record.nodePublisherKeyHex) {
          throw new Error("StreamSeed Program journal identity changed");
        }
        return { record: existing, verified: verified.verified, bytes: verified.bytes, meta: verified.meta };
      }
      try {
        await putRow(STREAM_PROGRAMS_STORE, programKey(id), { streamId: id }, record, { ifNoneMatch: true });
      } catch (error) {
        if (!isCasConflict(error)) throw error;
        const raced = await readProgramRecord(id);
        if (!raced || raced.channelPublisherKeyHex !== record.channelPublisherKeyHex || raced.nodePublisherKeyHex !== record.nodePublisherKeyHex) throw error;
        return { record: raced, verified: verified.verified, bytes: verified.bytes, meta: verified.meta };
      }
      return { record, verified: verified.verified, bytes: verified.bytes, meta: verified.meta };
    },

    readProgram: loadProgram,

    async registerNode({ streamIdHex, nodeId, nodeSeedHashHex }, signal) {
      const streamId = assertHash(streamIdHex);
      const id = assertNodeId(nodeId);
      const seedHash = assertHash(nodeSeedHashHex);
      const program = await loadProgram(streamId, signal);
      if (!program) throw new Error("StreamSeed Program is not registered");
      const candidateRecord: StreamSeedNodeRecord = {
        streamIdHex: streamId,
        nodeId: id,
        nodeSeedHashHex: seedHash,
        kind: 2,
        refs: [],
        registeredAt: iso(Date.now()),
      };
      const checked = await verifyNodeFromContent(content, program.verified, candidateRecord, signal);
      const verified = checked.verified;
      const record: StreamSeedNodeRecord = {
        ...candidateRecord,
        kind: verified.kind,
        refs: verified.document.refs.map(ref => ({ nodeId: ref.nodeId.toString(10), nodeSeedHashHex: bytesToHex(ref.seedHash) })),
      };
      const candidate = { record, verified, bytes: checked.bytes, meta: checked.meta };
      const existing = await readNodeRecord(streamId, id);
      if (existing) {
        if (existing.nodeSeedHashHex !== seedHash) {
          const conflict = await recordConflict(streamId, record, existing.nodeSeedHashHex, "node-conflict", Date.now());
          return { node: candidate, created: false, conflict };
        }
        assertNodeRecordMatches(existing, record);
        await advanceStreamState(streamId, existing, Date.now());
        return { node: { ...candidate, record: existing }, created: false };
      }
      try {
        await putRow(STREAM_NODES_STORE, nodeKey(streamId, id), { streamId, nodeId: id, seedHashHex: record.nodeSeedHashHex }, record, { ifNoneMatch: true });
      } catch (error) {
        if (!isCasConflict(error)) throw error;
        const raced = await readNodeRecord(streamId, id);
        if (!raced) throw error;
        if (raced.nodeSeedHashHex !== seedHash) {
          const conflict = await recordConflict(streamId, record, raced.nodeSeedHashHex, "node-conflict", Date.now());
          return { node: candidate, created: false, conflict };
        }
        assertNodeRecordMatches(raced, record);
        await advanceStreamState(streamId, raced, Date.now());
        return { node: { ...candidate, record: raced }, created: false };
      }
      await advanceStreamState(streamId, record, Date.now());
      return { node: candidate, created: true };
    },

    readNode: loadNode,

    async listPrograms(signal) {
      return (await listRows(STREAM_PROGRAMS_STORE, parseProgramRecord, { signal })).map(row => row.record);
    },

    async listNodes(streamIdHex, signal) {
      return (await listRows(STREAM_NODES_STORE, parseNodeRecord, { streamId: streamIdHex === undefined ? undefined : assertHash(streamIdHex), signal })).map(row => row.record);
    },

    async listConflicts(streamIdHex, signal) {
      return (await listRows(STREAM_CONFLICTS_STORE, parseConflictRecord, { streamId: streamIdHex === undefined ? undefined : assertHash(streamIdHex), signal })).map(row => row.record);
    },

    async listFollows(streamIdHex, signal) {
      return (await listRows(STREAM_FOLLOWS_STORE, parseFollowRecord, { streamId: streamIdHex === undefined ? undefined : assertHash(streamIdHex), signal })).map(row => row.record);
    },

    async setFollow(streamIdHex, followerPublicKeyHex, nowMs, demand) {
      const streamId = assertHash(streamIdHex);
      const follower = assertPublicKey(followerPublicKeyHex);
      const key = followKey(streamId, follower);
      const existing = await readRow(STREAM_FOLLOWS_STORE, key, parseFollowRecord);
      const record: StreamSeedFollowRecord = {
        streamIdHex: streamId,
        followerPublicKeyHex: follower,
        createdAt: existing?.record.createdAt ?? iso(nowMs),
        updatedAt: iso(nowMs),
        ...(demand === undefined ? {} : {
          requestMessageId: assertMessageId(demand.requestMessageId),
          demandDigestHex: assertHash(demand.demandDigestHex),
          expiresAtMs: assertTimestamp(demand.expiresAtMs),
          windowLeaseId: assertLeaseId(demand.windowLeaseId),
        }),
      };
      if (existing) await putRow(STREAM_FOLLOWS_STORE, key, { streamId, follower }, record, { ifRevision: existing.revision });
      else {
        try { await putRow(STREAM_FOLLOWS_STORE, key, { streamId, follower }, record, { ifNoneMatch: true }); }
        catch (error) {
          if (!isCasConflict(error)) throw error;
          const raced = await readRow(STREAM_FOLLOWS_STORE, key, parseFollowRecord);
          if (!raced) throw error;
          await putRow(STREAM_FOLLOWS_STORE, key, { streamId, follower }, { ...record, createdAt: raced.record.createdAt }, { ifRevision: raced.revision });
          return { ...record, createdAt: raced.record.createdAt };
        }
      }
      return record;
    },

    async removeFollow(streamIdHex, followerPublicKeyHex) {
      await deleteRow(STREAM_FOLLOWS_STORE, followKey(streamIdHex, followerPublicKeyHex));
    },

    async getStreamState(streamIdHex) {
      return readRow(STREAM_STREAMS_STORE, programKey(streamIdHex), parseStreamState);
    },

    async backfillStreamState(streamIdHex, nodes, blockedNodeIds = new Set(), nowMs = Date.now()) {
      const streamId = assertHash(streamIdHex);
      const ordered = [...nodes].sort((left, right) => compareNodeId(left.nodeId, right.nodeId));
      let latest: StreamSeedNodeRecord | undefined;
      for (const node of ordered) {
        const expected = latest === undefined ? 0n : BigInt(latest.nodeId) + 1n;
        if (blockedNodeIds.has(node.nodeId) || BigInt(node.nodeId) !== expected) break;
        const first = node.refs[0];
        if (latest && (!first || first.nodeId !== latest.nodeId || first.nodeSeedHashHex !== latest.nodeSeedHashHex)) break;
        latest = node;
      }
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const saved = await readRow(STREAM_STREAMS_STORE, programKey(streamId), parseStreamState);
        const current = saved?.record;
        if (current?.latestNodeId !== null && current?.latestNodeId !== undefined) {
          const currentId = BigInt(current.latestNodeId);
          if (latest === undefined || currentId > BigInt(latest.nodeId)) return saved!;
          if (currentId === BigInt(latest.nodeId) && current.latestNodeSeedHashHex === latest.nodeSeedHashHex && current.sealed === (latest.kind === 3)) return saved!;
        } else if (latest === undefined) {
          const empty: StreamSeedStreamState = { streamIdHex: streamId, latestNodeId: null, latestNodeSeedHashHex: null, sealed: false, updatedAt: iso(nowMs) };
          try {
            const revision = await putRow(STREAM_STREAMS_STORE, programKey(streamId), { streamId }, empty, { ifNoneMatch: true });
            return { record: empty, revision };
          } catch (error) {
            if (!isCasConflict(error)) throw error;
            continue;
          }
        }
        const next: StreamSeedStreamState = {
          streamIdHex: streamId,
          latestNodeId: latest!.nodeId,
          latestNodeSeedHashHex: latest!.nodeSeedHashHex,
          sealed: latest!.kind === 3,
          updatedAt: iso(nowMs),
        };
        try {
          const revision = await putRow(STREAM_STREAMS_STORE, programKey(streamId), { streamId }, next, saved === undefined ? { ifNoneMatch: true } : { ifRevision: saved.revision });
          return { record: next, revision };
        } catch (error) {
          if (!isCasConflict(error)) throw error;
        }
      }
      throw new Error("StreamSeed stream state backfill CAS did not converge");
    },

    async findSeedReferences(seedHashHex, signal) {
      const seed = assertHash(seedHashHex);
      signal?.throwIfAborted();
      const program = await readRow(STREAM_PROGRAMS_STORE, programKey(seed), parseProgramRecord);
      const nodeRows = await listRows(STREAM_NODES_STORE, parseNodeRecord, { seedHash: seed, signal });
      const nodeRefs = nodeRows.map(row => row.record)
        .filter(record => record.nodeSeedHashHex === seed)
        .map(record => ({ streamIdHex: record.streamIdHex, nodeId: record.nodeId }));
      // 冲突行以 [streamId, nodeId, seed] 为主键，第三分量无法做前缀范围，按记录全扫（仅元数据行）。
      const conflicts = await listRows(STREAM_CONFLICTS_STORE, parseConflictRecord, { signal });
      for (const conflict of conflicts.map(row => row.record)) {
        if (conflict.conflictingNodeSeedHashHex === seed && !nodeRefs.some(ref => ref.streamIdHex === conflict.streamIdHex && ref.nodeId === conflict.nodeId)) {
          nodeRefs.push({ streamIdHex: conflict.streamIdHex, nodeId: conflict.nodeId });
        }
      }
      return {
        programs: program ? [program.record.streamIdHex] : [],
        nodes: nodeRefs,
      };
    },

    async prepareControlOutbound(message, context, nowMs) {
      if (!message.isVerified || message.kind !== context.kind) throw new TypeError("StreamSeed outbox requires a verified ControlMessage of the declared kind");
      const hasNodeBinding = context.nodeId !== undefined || context.nodeSeedHashHex !== undefined || context.quoteDigestHex !== undefined;
      if (context.kind === 2 && (context.nodeId === undefined || context.nodeSeedHashHex === undefined || context.quoteDigestHex === undefined)) {
        throw new TypeError("StreamSeed NodeRequest outbox requires its stable node binding");
      }
      if (context.kind !== 2 && hasNodeBinding) throw new TypeError("StreamSeed non-NodeRequest outbox cannot carry a node binding");
      const exact = message.bytes;
      const decoded = decodeControl(exact);
      if (!bytesEqual(decoded.bytes, exact)) throw new Error("StreamSeed control bytes are not canonical");
      const idHex = await sha256Hex(exact);
      const prior = await getRowBytes(STREAM_OUTBOX_STORE, idHex);
      if (prior && !bytesEqual(prior, exact)) throw new Error("StreamSeed control outbox ID collision");
      if (!prior) {
        try { await putRowBytesIfAbsent(STREAM_OUTBOX_STORE, idHex, { hash: idHex }, exact); }
        catch (error) { if (!isCasConflict(error)) throw error; }
      }
      const committed = await getRowBytes(STREAM_OUTBOX_STORE, idHex);
      if (!committed || !bytesEqual(committed, exact)) throw new Error("StreamSeed control outbox persistence verification failed");
      const existing = await readRow(STREAM_OUTBOX_STORE, idHex, parseOutboxRecord);
      const base: StreamSeedControlOutboxRecord = {
        idHex,
        kind: context.kind,
        state: existing?.record.state ?? "prepared",
        ...(context.streamIdHex === undefined ? {} : { streamIdHex: assertHash(context.streamIdHex) }),
        ...(context.peerPublicKeyHex === undefined ? {} : { peerPublicKeyHex: assertPublicKey(context.peerPublicKeyHex) }),
        ...(context.demandIdHex === undefined ? {} : { demandIdHex: assertHash(context.demandIdHex) }),
        ...(context.requestIdHex === undefined ? {} : { requestIdHex: assertHash(context.requestIdHex) }),
        ...(context.nodeId === undefined ? {} : { nodeId: assertNodeId(context.nodeId) }),
        ...(context.nodeSeedHashHex === undefined ? {} : { nodeSeedHashHex: assertHash(context.nodeSeedHashHex) }),
        ...(context.quoteDigestHex === undefined ? {} : { quoteDigestHex: assertHash(context.quoteDigestHex) }),
        createdAt: existing?.record.createdAt ?? iso(nowMs),
        updatedAt: iso(nowMs),
      };
      if (existing) {
        if (!sameOutboxContext(existing.record, base)) throw new Error("StreamSeed control outbox context changed");
      } else {
        try { await putRow(STREAM_OUTBOX_STORE, idHex, { hash: idHex }, base, { ifNoneMatch: true }); }
        catch (error) {
          if (!isCasConflict(error)) throw error;
          const raced = await readRow(STREAM_OUTBOX_STORE, idHex, parseOutboxRecord);
          if (!raced || !sameOutboxContext(raced.record, base)) throw error;
        }
      }
      return { idHex, bytes: committed.slice(), record: existing?.record ?? base };
    },

    async markControlOutbound(idHex, state, nowMs, expectedRevision) {
      const id = assertHash(idHex);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const saved = await readRow(STREAM_OUTBOX_STORE, id, parseOutboxRecord);
        if (!saved) throw new Error("StreamSeed control outbox is not prepared");
        if (expectedRevision !== undefined && expectedRevision !== saved.revision) throw new Error("StreamSeed control outbox revision changed");
        const record: StreamSeedControlOutboxRecord = { ...saved.record, state, updatedAt: iso(nowMs) };
        try {
          await putRow(STREAM_OUTBOX_STORE, id, { hash: id }, record, { ifRevision: saved.revision });
          return record;
        } catch (error) {
          if (!isCasConflict(error)) throw error;
        }
      }
      throw new Error("StreamSeed control outbox CAS did not converge");
    },

    async restoreControlOutbound(idHex) {
      const id = assertHash(idHex);
      const saved = await readRow(STREAM_OUTBOX_STORE, id, parseOutboxRecord);
      const bytes = await getRowBytes(STREAM_OUTBOX_STORE, id);
      if (!saved || !bytes) return undefined;
      const message = decodeControl(bytes);
      return { message, record: saved.record };
    },

    async listControlOutbox(signal) {
      return (await listRows(STREAM_OUTBOX_STORE, parseOutboxRecord, { signal })).map(row => row.record);
    },

    async registerStoredObject(seedHashHex, signal) {
      const seedHash = assertHash(seedHashHex);
      const read = await content.read(seedHash, signal);
      const bytes = concatParts(read.parts);
      let versionKind: ReturnType<typeof readVersionKind>;
      try { versionKind = readVersionKind(bytes); }
      catch { return { kind: "ordinary" }; }
      if (versionKind.version !== 1 || (versionKind.kind !== 1 && versionKind.kind !== 2 && versionKind.kind !== 3)) return { kind: "ordinary" };
      let artifact: Awaited<ReturnType<typeof parseArtifact>>;
      try { artifact = await parseArtifact(bytes); }
      catch { return { kind: "invalid" }; }
      if (artifact.kind === 1) {
        const registered = await api.registerProgram(seedHash, signal);
        return { kind: "program", streamIdHex: registered.record.streamIdHex, registered: true };
      }
      const value = artifact.value;
      if (!("document" in value)) return { kind: "invalid" };
      const streamIdHex = bytesToHex(value.document.streamId);
      const nodeId = value.document.nodeId.toString(10);
      if (!await api.readProgram(streamIdHex, signal)) {
        return { kind: "node", streamIdHex, nodeId, nodeSeedHashHex: seedHash, registered: false };
      }
      await api.registerNode({ streamIdHex, nodeId, nodeSeedHashHex: seedHash }, signal);
      return { kind: "node", streamIdHex, nodeId, nodeSeedHashHex: seedHash, registered: true };
    },

    async listStoredSeeds(signal) {
      const hashes: string[] = [];
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const page = await content.listSeedHashes({ limit: 200, ...(cursor === undefined ? {} : { cursor }), ...(signal === undefined ? {} : { signal }) });
        hashes.push(...page.hashes);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return hashes;
    },

    async claimNodeNotification(input, nowMs) {
      const seedHash = assertHash(input.nodeSeedHashHex);
      const record: StreamSeedNodeNotificationRecord = {
        streamIdHex: assertHash(input.streamIdHex),
        nodeId: assertNodeId(input.nodeId),
        nodeSeedHashHex: seedHash,
        publisherPublicKeyHex: assertPublicKey(input.publisherPublicKeyHex),
        messageId: assertMessageId(input.messageId),
        expiresAtMs: assertTimestamp(input.expiresAtMs),
        receivedAt: iso(nowMs),
      };
      const existing = await readRow(STREAM_NOTIFICATIONS_STORE, seedHash, parseNotificationRecord);
      if (existing) {
        const same = existing.record.streamIdHex === record.streamIdHex && existing.record.nodeId === record.nodeId
          && existing.record.publisherPublicKeyHex === record.publisherPublicKeyHex;
        return { created: false, conflict: !same };
      }
      try { await putRow(STREAM_NOTIFICATIONS_STORE, seedHash, { seedHashHex: seedHash }, record, { ifNoneMatch: true }); }
      catch (error) {
        if (!isCasConflict(error)) throw error;
        const raced = await readRow(STREAM_NOTIFICATIONS_STORE, seedHash, parseNotificationRecord);
        if (!raced) throw error;
        const same = raced.record.streamIdHex === record.streamIdHex && raced.record.nodeId === record.nodeId
          && raced.record.publisherPublicKeyHex === record.publisherPublicKeyHex;
        return { created: false, conflict: !same };
      }
      return { created: true, conflict: false };
    },

    async listNodeNotifications(streamIdHex, signal) {
      const rows = await listRows(STREAM_NOTIFICATIONS_STORE, parseNotificationRecord, { signal });
      return rows.map(row => row.record).filter(record => streamIdHex === undefined || record.streamIdHex === assertHash(streamIdHex));
    },

    async claimControlRequest(input, nowMs) {
      const requestId = assertHash(input.requestIdHex);
      const digest = assertHash(input.requestDigestHex);
      const record: StreamSeedControlRequestRecord = {
        requestIdHex: requestId,
        requestDigestHex: digest,
        streamIdHex: assertHash(input.streamIdHex),
        buyerPublicKeyHex: assertPublicKey(input.buyerPublicKeyHex),
        sessionId: input.sessionId,
        createdAt: iso(nowMs),
      };
      const existing = await readRow(STREAM_INBOX_STORE, requestId, parseRequestRecord);
      if (existing) {
        if (existing.record.requestDigestHex !== digest) throw new StreamSeedRequestConflictError();
        return { record: existing.record, created: false };
      }
      try { await putRowBytesIfAbsent(STREAM_INBOX_STORE, requestId, { requestId }, input.bytes); }
      catch (error) { if (!isCasConflict(error)) throw error; }
      const committed = await getRowBytes(STREAM_INBOX_STORE, requestId);
      if (!committed || !bytesEqual(committed, input.bytes)) throw new Error("StreamSeed control request persistence verification failed");
      try { await putRow(STREAM_INBOX_STORE, requestId, { requestId }, record, { ifNoneMatch: true }); }
      catch (error) {
        if (!isCasConflict(error)) throw error;
        const raced = await readRow(STREAM_INBOX_STORE, requestId, parseRequestRecord);
        if (!raced) throw error;
        if (raced.record.requestDigestHex !== digest) throw new StreamSeedRequestConflictError();
        return { record: raced.record, created: false };
      }
      return { record, created: true };
    },
  };
  return api;
}

async function verifyProgramFromContent(store: Pick<MsFileContent, "read">, streamIdHex: string, signal?: AbortSignal): Promise<{ verified: VerifiedProgram; bytes: Uint8Array; meta: MsFileSeedMeta }> {
  const read = await store.read(streamIdHex, signal);
  const bytes = concatParts(read.parts);
  const verified = await verifyProgramObject(parseStreamIDHex(streamIdHex), bytes, signal);
  return { verified, bytes, meta: read.meta };
}

async function verifyNodeFromContent(store: Pick<MsFileContent, "read">, program: VerifiedProgram, record: StreamSeedNodeRecord, signal?: AbortSignal): Promise<{ verified: VerifiedNode; bytes: Uint8Array; meta: MsFileSeedMeta }> {
  const read = await store.read(record.nodeSeedHashHex, signal);
  const bytes = concatParts(read.parts);
  // 内容完整读取已核对 MasterSeed Seed Hash 与全部 Block。复用
  // that accepted identity instead of hashing the same complete file twice.
  const verified = verifyNodeObjectWithSeedHash(bytes, parseDigestHex(record.nodeSeedHashHex), BigInt(record.nodeId), program);
  return { verified, bytes, meta: read.meta };
}

function concatParts(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
    if (!Number.isSafeInteger(total)) throw new Error("StreamSeed object length overflow");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function parseProgramRecord(value: unknown): StreamSeedProgramRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "channelPublisherKeyHex", "nodePublisherKeyHex", "registeredAt"]);
  if (row.format !== FORMAT || row.version !== VERSION) throw new Error("StreamSeed Program journal format error");
  return {
    streamIdHex: assertHash(row.streamIdHex),
    channelPublisherKeyHex: assertPublicKey(row.channelPublisherKeyHex),
    nodePublisherKeyHex: assertHash(row.nodePublisherKeyHex),
    registeredAt: isoString(row.registeredAt),
  };
}

function parseNodeRecord(value: unknown): StreamSeedNodeRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "nodeId", "nodeSeedHashHex", "kind", "refs", "registeredAt"]);
  if (row.format !== FORMAT || row.version !== VERSION || (row.kind !== 2 && row.kind !== 3) || !Array.isArray(row.refs) || row.refs.length > 64) {
    throw new Error("StreamSeed Node journal format error");
  }
  const refs = row.refs.map(value => {
    const ref = objectRow(value);
    exactKeys(ref, ["nodeId", "nodeSeedHashHex"]);
    return { nodeId: assertNodeId(ref.nodeId), nodeSeedHashHex: assertHash(ref.nodeSeedHashHex) };
  });
  for (let index = 0; index < refs.length; index += 1) {
    const expected = BigInt(assertNodeId(row.nodeId)) - BigInt(index + 1);
    if (expected < 0n || refs[index]!.nodeId !== expected.toString(10)) throw new Error("StreamSeed Node journal reference order error");
  }
  return {
    streamIdHex: assertHash(row.streamIdHex),
    nodeId: assertNodeId(row.nodeId),
    nodeSeedHashHex: assertHash(row.nodeSeedHashHex),
    kind: row.kind,
    refs,
    registeredAt: isoString(row.registeredAt),
  };
}

function parseConflictRecord(value: unknown): StreamSeedConflictRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "nodeId", "canonicalNodeSeedHashHex", "conflictingNodeSeedHashHex", "reason", "detectedAt"]);
  if (row.format !== FORMAT || row.version !== VERSION || (row.reason !== "node-conflict" && row.reason !== "sequence-conflict")) throw new Error("StreamSeed conflict journal format error");
  return {
    streamIdHex: assertHash(row.streamIdHex),
    nodeId: assertNodeId(row.nodeId),
    canonicalNodeSeedHashHex: row.canonicalNodeSeedHashHex === null ? null : assertHash(row.canonicalNodeSeedHashHex),
    conflictingNodeSeedHashHex: assertHash(row.conflictingNodeSeedHashHex),
    reason: row.reason,
    detectedAt: isoString(row.detectedAt),
  };
}

function parseFollowRecord(value: unknown): StreamSeedFollowRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "followerPublicKeyHex", "createdAt", "updatedAt", "requestMessageId", "demandDigestHex", "expiresAtMs", "windowLeaseId"]);
  if (row.format !== FORMAT || row.version !== VERSION) throw new Error("StreamSeed follow journal format error");
  const hasDemand = row.requestMessageId !== undefined || row.demandDigestHex !== undefined || row.expiresAtMs !== undefined || row.windowLeaseId !== undefined;
  if (hasDemand && (row.requestMessageId === undefined || row.demandDigestHex === undefined || row.expiresAtMs === undefined || row.windowLeaseId === undefined)) {
    throw new Error("StreamSeed follow demand record is incomplete");
  }
  return {
    streamIdHex: assertHash(row.streamIdHex),
    followerPublicKeyHex: assertPublicKey(row.followerPublicKeyHex),
    createdAt: isoString(row.createdAt),
    updatedAt: isoString(row.updatedAt),
    ...(hasDemand ? {
      requestMessageId: assertMessageId(row.requestMessageId),
      demandDigestHex: assertHash(row.demandDigestHex),
      expiresAtMs: assertTimestamp(row.expiresAtMs),
      windowLeaseId: assertLeaseId(row.windowLeaseId),
    } : {}),
  };
}

function parseStreamState(value: unknown): StreamSeedStreamState {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "latestNodeId", "latestNodeSeedHashHex", "sealed", "updatedAt"]);
  if (row.format !== FORMAT || row.version !== VERSION || typeof row.sealed !== "boolean") throw new Error("StreamSeed stream state format error");
  if ((row.latestNodeId === null) !== (row.latestNodeSeedHashHex === null)) throw new Error("StreamSeed stream state tail is incomplete");
  return {
    streamIdHex: assertHash(row.streamIdHex),
    latestNodeId: row.latestNodeId === null ? null : assertNodeId(row.latestNodeId),
    latestNodeSeedHashHex: row.latestNodeSeedHashHex === null ? null : assertHash(row.latestNodeSeedHashHex),
    sealed: row.sealed,
    updatedAt: isoString(row.updatedAt),
  };
}

function parseOutboxRecord(value: unknown): StreamSeedControlOutboxRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "idHex", "kind", "state", "streamIdHex", "peerPublicKeyHex", "demandIdHex", "requestIdHex", "nodeId", "nodeSeedHashHex", "quoteDigestHex", "createdAt", "updatedAt"]);
  if (row.format !== FORMAT || row.version !== VERSION || (row.kind !== 1 && row.kind !== 2 && row.kind !== 3)
    || !["prepared", "sent", "result-unknown", "confirmed"].includes(String(row.state))) throw new Error("StreamSeed control outbox format error");
  const hasNodeBinding = row.nodeId !== undefined || row.nodeSeedHashHex !== undefined || row.quoteDigestHex !== undefined;
  if ((row.kind === 2 && (row.nodeId === undefined || row.nodeSeedHashHex === undefined || row.quoteDigestHex === undefined))
    || (row.kind !== 2 && hasNodeBinding)) throw new Error("StreamSeed control outbox node binding is invalid");
  return {
    idHex: assertHash(row.idHex),
    kind: row.kind,
    state: row.state as StreamSeedControlOutboxState,
    ...(row.streamIdHex === undefined ? {} : { streamIdHex: assertHash(row.streamIdHex) }),
    ...(row.peerPublicKeyHex === undefined ? {} : { peerPublicKeyHex: assertPublicKey(row.peerPublicKeyHex) }),
    ...(row.demandIdHex === undefined ? {} : { demandIdHex: assertHash(row.demandIdHex) }),
    ...(row.requestIdHex === undefined ? {} : { requestIdHex: assertHash(row.requestIdHex) }),
    ...(row.nodeId === undefined ? {} : { nodeId: assertNodeId(row.nodeId) }),
    ...(row.nodeSeedHashHex === undefined ? {} : { nodeSeedHashHex: assertHash(row.nodeSeedHashHex) }),
    ...(row.quoteDigestHex === undefined ? {} : { quoteDigestHex: assertHash(row.quoteDigestHex) }),
    createdAt: isoString(row.createdAt),
    updatedAt: isoString(row.updatedAt),
  };
}

function parseNotificationRecord(value: unknown): StreamSeedNodeNotificationRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "streamIdHex", "nodeId", "nodeSeedHashHex", "publisherPublicKeyHex", "messageId", "expiresAtMs", "receivedAt"]);
  if (row.format !== FORMAT || row.version !== VERSION) throw new Error("StreamSeed notification journal format error");
  return {
    streamIdHex: assertHash(row.streamIdHex),
    nodeId: assertNodeId(row.nodeId),
    nodeSeedHashHex: assertHash(row.nodeSeedHashHex),
    publisherPublicKeyHex: assertPublicKey(row.publisherPublicKeyHex),
    messageId: assertMessageId(row.messageId),
    expiresAtMs: assertTimestamp(row.expiresAtMs),
    receivedAt: isoString(row.receivedAt),
  };
}

function parseRequestRecord(value: unknown): StreamSeedControlRequestRecord {
  const row = objectRow(value);
  exactKeys(row, ["format", "version", "requestIdHex", "requestDigestHex", "streamIdHex", "buyerPublicKeyHex", "sessionId", "createdAt"]);
  if (row.format !== FORMAT || row.version !== VERSION || typeof row.sessionId !== "string" || row.sessionId.length === 0 || row.sessionId.length > 160) throw new Error("StreamSeed control request format error");
  return {
    requestIdHex: assertHash(row.requestIdHex),
    requestDigestHex: assertHash(row.requestDigestHex),
    streamIdHex: assertHash(row.streamIdHex),
    buyerPublicKeyHex: assertPublicKey(row.buyerPublicKeyHex),
    sessionId: row.sessionId,
    createdAt: isoString(row.createdAt),
  };
}

function assertNodeRecordMatches(existing: StreamSeedNodeRecord, verified: StreamSeedNodeRecord): void {
  if (existing.streamIdHex !== verified.streamIdHex || existing.nodeId !== verified.nodeId
    || existing.nodeSeedHashHex !== verified.nodeSeedHashHex || existing.kind !== verified.kind
    || existing.refs.length !== verified.refs.length
    || existing.refs.some((ref, index) => ref.nodeId !== verified.refs[index]!.nodeId || ref.nodeSeedHashHex !== verified.refs[index]!.nodeSeedHashHex)) {
    throw new Error("StreamSeed Node journal identity does not match verified bytes");
  }
}

function sameOutboxContext(left: StreamSeedControlOutboxRecord, right: StreamSeedControlOutboxRecord): boolean {
  return left.idHex === right.idHex && left.kind === right.kind
    && left.streamIdHex === right.streamIdHex && left.peerPublicKeyHex === right.peerPublicKeyHex
    && left.demandIdHex === right.demandIdHex && left.requestIdHex === right.requestIdHex
    && left.nodeId === right.nodeId && left.nodeSeedHashHex === right.nodeSeedHashHex && left.quoteDigestHex === right.quoteDigestHex;
}

function objectRow(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("StreamSeed journal record must be an object");
  return value as Record<string, unknown>;
}

function exactKeys(row: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error("StreamSeed journal record has unknown fields");
}

function assertHash(value: unknown): string {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) throw new TypeError("StreamSeed hash must be 64 lower-case hex characters");
  return value;
}

function assertMessageId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value)) throw new TypeError("StreamSeed message ID must be 32-byte base64url");
  return value;
}

function assertTimestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new TypeError("StreamSeed timestamp is invalid");
  return value;
}

function assertLeaseId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) throw new TypeError("StreamSeed Window lease ID is invalid");
  return value;
}

function assertPublicKey(value: unknown): string {
  if (typeof value !== "string" || !PUBLIC_KEY_PATTERN.test(value)) throw new TypeError("StreamSeed Channel key must be a compressed secp256k1 public key");
  newChannelPublicKey(hexToBytes(value));
  return value;
}

function assertNodeId(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value) || value.length > 20) throw new TypeError("StreamSeed node ID must be a canonical uint64 decimal string");
  const id = BigInt(value);
  if (id > UINT64_MAX) throw new TypeError("StreamSeed node ID exceeds uint64");
  return value;
}

function isoString(value: unknown): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value)) || new Date(Date.parse(value)).toISOString() !== value) throw new TypeError("StreamSeed journal timestamp is invalid");
  return value;
}

function iso(nowMs: number): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("StreamSeed journal time is invalid");
  return new Date(nowMs).toISOString();
}

function compareNodeId(left: string, right: string): number {
  const a = BigInt(left), b = BigInt(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

function hexToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)));
  return bytesToHex(digest);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

function isCasConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  const name = (error as { name?: unknown }).name;
  return code === "storage_conflict" || code === "precondition_failed" || code === "if_revision_mismatch" || code === "if_none_match_failed"
    || name === "ConstraintError" || name === "PreconditionFailedError"
    || (error instanceof Error && /condition failed|precondition|if-revision|if-none-match|revision changed|revision mismatch|already exists/iu.test(error.message));
}
