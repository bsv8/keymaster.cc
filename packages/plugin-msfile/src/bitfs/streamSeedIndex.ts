// StreamSeed 卖方派生索引。
//
// Journal 记录只是定位线索；build/refresh 每次都通过 readMsFileSeed 完整读取
// Program/Node 的所有 Block，并调用 StreamSeed SDK 验证 exact 字节。索引损坏
// 或内容缺失只会撤销对应可售状态，不会沿用 meta 或上次验证结论。

import { bytesToHex } from "streamseed";
import { isMsFileSeedStoreError, listMsFileSeeds } from "../storage/msfileSeedStore.js";
import type {
  StreamSeedConflictRecord,
  StreamSeedFollowRecord,
  StreamSeedNodeRecord,
  StreamSeedProgramRecord,
  StreamSeedStateSnapshot,
  StreamSeedStore,
} from "./streamSeedStore.js";

export type StreamSeedAvailability = "available" | "invalid" | "missing";

export interface StreamSeedProgramEntry {
  streamIdHex: string;
  name: string;
  description: string;
  channelPublisherKeyHex: string;
  nodePublisherKeyHex: string;
  availability: StreamSeedAvailability;
}

export interface StreamSeedNodeEntry {
  streamIdHex: string;
  nodeId: string;
  nodeSeedHashHex: string;
  kind: 2 | 3;
  refs: Array<{ nodeId: string; nodeSeedHashHex: string }>;
  fileName: string;
  mediaType: string;
  fileSizeBytes: string;
  blockCount: number;
  availability: StreamSeedAvailability;
}

export interface StreamSeedContinuousResult {
  available: boolean;
  throughNodeId: string | null;
  end: StreamSeedNodeEntry | null;
}

export interface StreamSeedRefreshResult {
  programs: StreamSeedProgramEntry[];
  nodes: StreamSeedNodeEntry[];
}

export class StreamSeedIndex {
  private readonly programs = new Map<string, StreamSeedProgramEntry>();
  private readonly nodes = new Map<string, Map<string, StreamSeedNodeEntry>>();
  private readonly conflicts = new Map<string, StreamSeedConflictRecord[]>();
  private readonly follows = new Map<string, StreamSeedFollowRecord[]>();
  private readonly states = new Map<string, StreamSeedStateSnapshot>();
  private generation = 0;

  currentGeneration(): number { return this.generation; }

  getProgram(streamIdHex: string): StreamSeedProgramEntry | undefined {
    const value = this.programs.get(streamIdHex.toLowerCase());
    return value ? { ...value } : undefined;
  }

  getNode(streamIdHex: string, nodeId: string | bigint): StreamSeedNodeEntry | undefined {
    const value = this.nodes.get(streamIdHex.toLowerCase())?.get(nodeId.toString(10));
    return value ? { ...value, refs: value.refs.map(ref => ({ ...ref })) } : undefined;
  }

  nodesFor(streamIdHex: string): StreamSeedNodeEntry[] {
    return [...(this.nodes.get(streamIdHex.toLowerCase())?.values() ?? [])].map(row => ({ ...row, refs: row.refs.map(ref => ({ ...ref })) }));
  }

  latest(streamIdHex: string): StreamSeedNodeEntry | undefined {
    const rows = [...(this.nodes.get(streamIdHex.toLowerCase())?.values() ?? [])]
      .filter(row => row.availability === "available" && !this.hasConflict(row.streamIdHex, row.nodeId))
      .sort((left, right) => compareNodeId(left.nodeId, right.nodeId));
    return rows.at(-1);
  }

  /** 校验从 0 到指定节点的正式连续链；不要求该节点之后存在 END。 */
  continuousThrough(streamIdHex: string, nodeId: string | bigint): boolean {
    const id = streamIdHex.toLowerCase();
    if (this.programs.get(id)?.availability !== "available") return false;
    const target = BigInt(nodeId.toString(10));
    const rows = this.nodes.get(id);
    if (target < 0n || rows === undefined || target >= BigInt(rows.size)) return false;
    let previous: StreamSeedNodeEntry | undefined;
    for (let index = 0n; index <= target; index += 1n) {
      const key = index.toString(10);
      const node = this.nodes.get(id)?.get(key);
      if (!node || node.availability !== "available" || this.hasConflict(id, key) || this.hasReferenceConflict(id, node)) return false;
      const first = node.refs[0];
      if (previous && (!first || first.nodeId !== previous.nodeId || first.nodeSeedHashHex !== previous.nodeSeedHashHex)) return false;
      if (node.kind === 3 && index !== target) return false;
      previous = node;
    }
    return true;
  }

  /** 只有从 0 开始、每条紧邻引用都命中正式节点，且以 END 收尾才算归档完整。 */
  continuous(streamIdHex: string): StreamSeedContinuousResult {
    const id = streamIdHex.toLowerCase();
    if (this.programs.get(id)?.availability !== "available") return { available: false, throughNodeId: null, end: null };
    let previous: StreamSeedNodeEntry | undefined;
    const rows = this.nodes.get(id);
    for (let index = 0; rows !== undefined && index < rows.size; index += 1) {
      const nodeId = index.toString(10);
      const node = this.nodes.get(id)?.get(nodeId);
      if (!node || node.availability !== "available" || this.hasConflict(id, nodeId) || this.hasReferenceConflict(id, node)) return { available: false, throughNodeId: previous?.nodeId ?? null, end: null };
      const first = node.refs[0];
      if (previous && (!first || first.nodeId !== previous.nodeId || first.nodeSeedHashHex !== previous.nodeSeedHashHex)) {
        return { available: false, throughNodeId: previous.nodeId, end: null };
      }
      if (node.kind === 3) return { available: true, throughNodeId: node.nodeId, end: node };
      previous = node;
    }
    return { available: false, throughNodeId: previous?.nodeId ?? null, end: null };
  }

  archive(streamIdHex: string): StreamSeedNodeEntry | null { return this.continuous(streamIdHex).end; }

  hasConflict(streamIdHex: string, nodeId: string | bigint): boolean {
    return (this.conflicts.get(streamIdHex.toLowerCase()) ?? []).some(row => row.nodeId === nodeId.toString(10));
  }

  conflictsFor(streamIdHex: string): StreamSeedConflictRecord[] {
    return (this.conflicts.get(streamIdHex.toLowerCase()) ?? []).map(row => ({ ...row }));
  }

  followsFor(streamIdHex: string): StreamSeedFollowRecord[] {
    return (this.follows.get(streamIdHex.toLowerCase()) ?? []).map(row => ({ ...row }));
  }

  state(streamIdHex: string): StreamSeedStateSnapshot | undefined {
    const value = this.states.get(streamIdHex.toLowerCase());
    return value ? { record: { ...value.record }, revision: value.revision } : undefined;
  }

  /** 可售节点必须属于当前已验证 Program 且无冲突；DATA 可来自部分链，END 必须完整归档。 */
  sellableNode(streamIdHex: string, nodeId: string | bigint): StreamSeedNodeEntry | undefined {
    const id = streamIdHex.toLowerCase();
    const program = this.programs.get(id);
    const node = this.getNode(id, nodeId);
    if (!program || program.availability !== "available" || !node || node.availability !== "available" || this.hasConflict(id, node.nodeId) || this.hasReferenceConflict(id, node)) return undefined;
    if (node.kind === 3 && !this.continuousThrough(id, node.nodeId)) return undefined;
    const end = this.archive(id);
    if (end && BigInt(node.nodeId) > BigInt(end.nodeId)) return undefined;
    return node;
  }

  /** 已接受的同序号节点与额外引用哈希矛盾时，停止连续完成判定。 */
  hasReferenceConflict(streamIdHex: string, node: StreamSeedNodeEntry): boolean {
    const rows = this.nodes.get(streamIdHex.toLowerCase());
    if (!rows) return false;
    return node.refs.some(ref => {
      const accepted = rows.get(ref.nodeId);
      return accepted !== undefined && accepted.availability === "available" && accepted.nodeSeedHashHex !== ref.nodeSeedHashHex;
    });
  }

  clear(): void {
    this.generation += 1;
    this.programs.clear();
    this.nodes.clear();
    this.conflicts.clear();
    this.follows.clear();
    this.states.clear();
  }

  invalidate(streamIdHex: string, nodeId?: string | bigint): void {
    const id = streamIdHex.toLowerCase();
    if (nodeId === undefined) {
      this.programs.delete(id);
      this.nodes.delete(id);
      this.states.delete(id);
      return;
    }
    const row = this.nodes.get(id)?.get(nodeId.toString(10));
    if (row) row.availability = "invalid";
  }

  invalidateSeed(seedHashHex: string): void {
    const seed = seedHashHex.toLowerCase();
    if (this.programs.get(seed)) this.invalidate(seed);
    for (const [streamId, rows] of this.nodes) {
      for (const node of rows.values()) if (node.nodeSeedHashHex === seed) this.invalidate(streamId, node.nodeId);
    }
  }

  async build(store: StreamSeedStore, signal?: AbortSignal): Promise<number> {
    const generation = ++this.generation;
    this.programs.clear(); this.nodes.clear(); this.conflicts.clear(); this.follows.clear(); this.states.clear();
    await discoverStoredStreamSeedObjects(store, signal);
    if (generation !== this.generation) return generation;
    const [programRecords, nodeRecords, conflictRecords, followRecords] = await Promise.all([
      store.listPrograms(signal), store.listNodes(undefined, signal), store.listConflicts(undefined, signal), store.listFollows(undefined, signal),
    ]);
    if (generation !== this.generation) return generation;
    for (const record of conflictRecords) this.addConflict(record);
    for (const record of followRecords) this.addFollow(record);
    const validPrograms = new Set<string>();
    for (const record of programRecords) {
      signal?.throwIfAborted();
      try {
        const loaded = await store.readProgram(record.streamIdHex, signal);
        if (!loaded) throw new Error("StreamSeed Program record disappeared");
        this.assertProgramRecord(record, loaded.record);
        this.programs.set(record.streamIdHex, {
          streamIdHex: record.streamIdHex,
          name: loaded.verified.info.name,
          description: loaded.verified.info.description,
          channelPublisherKeyHex: bytesToHex(loaded.verified.info.channelPublisherKey),
          nodePublisherKeyHex: bytesToHex(loaded.verified.info.nodePublisherKey),
          availability: "available",
        });
        validPrograms.add(record.streamIdHex);
      } catch (error) {
        if (isCancellation(error)) throw error;
        this.programs.set(record.streamIdHex, {
          streamIdHex: record.streamIdHex,
          name: "",
          description: "",
          channelPublisherKeyHex: record.channelPublisherKeyHex,
          nodePublisherKeyHex: record.nodePublisherKeyHex,
          availability: availabilityOf(error),
        });
      }
    }
    const validNodes = new Map<string, StreamSeedNodeRecord[]>();
    const blocked = new Map<string, Set<string>>();
    for (const conflict of conflictRecords) {
      const ids = blocked.get(conflict.streamIdHex) ?? new Set<string>();
      ids.add(conflict.nodeId);
      blocked.set(conflict.streamIdHex, ids);
    }
    for (const record of nodeRecords) {
      signal?.throwIfAborted();
      const rows = this.nodes.get(record.streamIdHex) ?? new Map<string, StreamSeedNodeEntry>();
      this.nodes.set(record.streamIdHex, rows);
      try {
        if (!validPrograms.has(record.streamIdHex)) throw new Error("StreamSeed Program is unavailable");
        const loaded = await store.readNode(record.streamIdHex, record.nodeId, signal);
        if (!loaded) throw new Error("StreamSeed Node record disappeared");
        this.assertNodeRecord(record, loaded.record);
        rows.set(record.nodeId, {
          ...cloneNodeRecord(loaded.record),
          fileName: loaded.meta.fileName,
          mediaType: loaded.meta.mediaType,
          fileSizeBytes: loaded.meta.fileSizeBytes,
          blockCount: loaded.meta.blockCount,
          availability: "available",
        });
        const valid = validNodes.get(record.streamIdHex) ?? [];
        valid.push(loaded.record);
        validNodes.set(record.streamIdHex, valid);
      } catch (error) {
        if (isCancellation(error)) throw error;
        rows.set(record.nodeId, {
          ...cloneNodeRecord(record),
          fileName: record.nodeSeedHashHex,
          mediaType: "application/octet-stream",
          fileSizeBytes: "0",
          blockCount: 0,
          availability: availabilityOf(error),
        });
        const ids = blocked.get(record.streamIdHex) ?? new Set<string>();
        ids.add(record.nodeId);
        blocked.set(record.streamIdHex, ids);
      }
    }
    const streamIds = new Set([...this.programs.keys(), ...this.nodes.keys()]);
    for (const streamId of streamIds) {
      signal?.throwIfAborted();
      try {
        const state = await store.backfillStreamState(streamId, validNodes.get(streamId) ?? [], blocked.get(streamId), Date.now());
        if (generation === this.generation) this.states.set(streamId, state);
      } catch (error) {
        if (isCancellation(error)) throw error;
        // A corrupt/missing state file must not make otherwise verified objects
        // sellable. The in-memory chain checks remain fail-closed without it.
      }
    }
    return generation;
  }

  async refresh(store: StreamSeedStore, seedHashHex: string, expectedGeneration = this.generation, signal?: AbortSignal): Promise<StreamSeedRefreshResult> {
    if (expectedGeneration !== this.generation) return { programs: [], nodes: [] };
    let refs = await store.findSeedReferences(seedHashHex, signal);
    const result: StreamSeedRefreshResult = { programs: [], nodes: [] };
    if (refs.programs.length === 0 && refs.nodes.length === 0) {
      // A newly stored object has no journal locator yet. Read and classify its
      // exact bytes instead of assuming every unreferenced Seed is a Program.
      const discovered = await store.registerStoredObject(seedHashHex, signal).catch(error => {
        if (isCancellation(error)) throw error;
        return { kind: "invalid" as const };
      });
      if (discovered.kind === "program") {
        // Nodes may have arrived before their ProgramInfo. A newly registered
        // Program is the point at which those deferred nodes can be attributed.
        await discoverStoredStreamSeedObjects(store, signal);
      }
      refs = await store.findSeedReferences(seedHashHex, signal);
    }
    const affected = new Set<string>(refs.programs);
    for (const ref of refs.nodes) affected.add(ref.streamIdHex);
    for (const streamId of refs.programs) {
      signal?.throwIfAborted();
      try {
        const loaded = await store.readProgram(streamId, signal);
        if (!loaded) throw new Error("StreamSeed Program record disappeared");
        const entry: StreamSeedProgramEntry = {
          streamIdHex: streamId,
          name: loaded.verified.info.name,
          description: loaded.verified.info.description,
          channelPublisherKeyHex: bytesToHex(loaded.verified.info.channelPublisherKey),
          nodePublisherKeyHex: bytesToHex(loaded.verified.info.nodePublisherKey),
          availability: "available",
        };
        this.programs.set(streamId, entry);
        result.programs.push({ ...entry });
      } catch (error) {
        if (isCancellation(error)) throw error;
        const prior = this.programs.get(streamId);
        this.programs.set(streamId, {
          streamIdHex: streamId,
          name: prior?.name ?? "",
          description: prior?.description ?? "",
          channelPublisherKeyHex: prior?.channelPublisherKeyHex ?? "",
          nodePublisherKeyHex: prior?.nodePublisherKeyHex ?? "",
          availability: availabilityOf(error),
        });
        result.programs.push({ ...this.programs.get(streamId)! });
      }
    }
    for (const ref of refs.nodes) {
      signal?.throwIfAborted();
      try {
        const loaded = await store.readNode(ref.streamIdHex, ref.nodeId, signal);
        if (!loaded) throw new Error("StreamSeed Node record disappeared");
        const entry: StreamSeedNodeEntry = {
          ...cloneNodeRecord(loaded.record),
          fileName: loaded.meta.fileName,
          mediaType: loaded.meta.mediaType,
          fileSizeBytes: loaded.meta.fileSizeBytes,
          blockCount: loaded.meta.blockCount,
          availability: "available",
        };
        const rows = this.nodes.get(ref.streamIdHex) ?? new Map<string, StreamSeedNodeEntry>();
        rows.set(ref.nodeId, entry);
        this.nodes.set(ref.streamIdHex, rows);
        result.nodes.push({ ...entry, refs: entry.refs.map(row => ({ ...row })) });
      } catch (error) {
        if (isCancellation(error)) throw error;
        const prior = this.getNode(ref.streamIdHex, ref.nodeId);
        const entry: StreamSeedNodeEntry = {
          ...(prior ?? {
            streamIdHex: ref.streamIdHex, nodeId: ref.nodeId, nodeSeedHashHex: seedHashHex.toLowerCase(), kind: 2 as const,
            refs: [], fileName: seedHashHex, mediaType: "application/octet-stream", fileSizeBytes: "0", blockCount: 0,
          }),
          availability: availabilityOf(error),
        };
        const rows = this.nodes.get(ref.streamIdHex) ?? new Map<string, StreamSeedNodeEntry>();
        rows.set(ref.nodeId, entry);
        this.nodes.set(ref.streamIdHex, rows);
        result.nodes.push({ ...entry, refs: entry.refs.map(row => ({ ...row })) });
      }
    }
    for (const streamId of affected) {
      if (expectedGeneration !== this.generation) break;
      const conflicts = await store.listConflicts(streamId, signal);
      this.conflicts.set(streamId, conflicts);
      const records = [...(this.nodes.get(streamId)?.values() ?? [])]
        .filter(row => row.availability === "available")
        .map(row => ({ streamIdHex: row.streamIdHex, nodeId: row.nodeId, nodeSeedHashHex: row.nodeSeedHashHex, kind: row.kind, refs: row.refs.map(ref => ({ ...ref })), registeredAt: "" }));
      const blocked = new Set([... (this.nodes.get(streamId)?.values() ?? [])]
        .filter(row => row.availability !== "available" || this.hasConflict(streamId, row.nodeId)).map(row => row.nodeId));
      try {
        const state = await store.backfillStreamState(streamId, records, blocked, Date.now());
        if (expectedGeneration === this.generation) this.states.set(streamId, state);
      } catch (error) {
        if (isCancellation(error)) throw error;
        this.states.delete(streamId);
      }
    }
    if (expectedGeneration !== this.generation) return { programs: [], nodes: [] };
    return result;
  }

  private addConflict(record: StreamSeedConflictRecord): void {
    const rows = this.conflicts.get(record.streamIdHex) ?? [];
    if (!rows.some(row => row.nodeId === record.nodeId && row.conflictingNodeSeedHashHex === record.conflictingNodeSeedHashHex && row.reason === record.reason)) rows.push({ ...record });
    this.conflicts.set(record.streamIdHex, rows);
  }

  private addFollow(record: StreamSeedFollowRecord): void {
    const rows = this.follows.get(record.streamIdHex) ?? [];
    if (!rows.some(row => row.followerPublicKeyHex === record.followerPublicKeyHex)) rows.push({ ...record });
    this.follows.set(record.streamIdHex, rows);
  }

  private assertProgramRecord(expected: StreamSeedProgramRecord, actual: StreamSeedProgramRecord): void {
    if (expected.streamIdHex !== actual.streamIdHex || expected.channelPublisherKeyHex !== actual.channelPublisherKeyHex || expected.nodePublisherKeyHex !== actual.nodePublisherKeyHex) {
      throw new Error("StreamSeed Program journal identity changed");
    }
  }

  private assertNodeRecord(expected: StreamSeedNodeRecord, actual: StreamSeedNodeRecord): void {
    if (expected.streamIdHex !== actual.streamIdHex || expected.nodeId !== actual.nodeId || expected.nodeSeedHashHex !== actual.nodeSeedHashHex || expected.kind !== actual.kind
      || expected.refs.length !== actual.refs.length || expected.refs.some((ref, index) => ref.nodeId !== actual.refs[index]!.nodeId || ref.nodeSeedHashHex !== actual.refs[index]!.nodeSeedHashHex)) {
      throw new Error("StreamSeed Node journal identity changed");
    }
  }
}

async function discoverStoredStreamSeedObjects(store: StreamSeedStore, signal?: AbortSignal): Promise<void> {
  const seeds = await store.listStoredSeeds(signal);
  const deferredNodes: string[] = [];
  for (const seedHashHex of seeds) {
    signal?.throwIfAborted();
    try {
      const discovered = await store.registerStoredObject(seedHashHex, signal);
      if (discovered.kind === "node" && !discovered.registered) deferredNodes.push(seedHashHex);
    } catch (error) {
      if (isCancellation(error)) throw error;
      // A missing/corrupt object is unavailable, not a reason to make other
      // verified Programs or Nodes unsellable. Ordinary files return silently.
    }
  }
  // ProgramInfo and Nodes are content-addressed but list order is not a
  // topological order. Retry deferred nodes after every Program was scanned.
  for (const seedHashHex of deferredNodes) {
    signal?.throwIfAborted();
    try { await store.registerStoredObject(seedHashHex, signal); }
    catch (error) { if (isCancellation(error)) throw error; }
  }
}

function cloneNodeRecord(record: StreamSeedNodeRecord): Pick<StreamSeedNodeEntry, "streamIdHex" | "nodeId" | "nodeSeedHashHex" | "kind" | "refs"> {
  return {
    streamIdHex: record.streamIdHex,
    nodeId: record.nodeId,
    nodeSeedHashHex: record.nodeSeedHashHex,
    kind: record.kind,
    refs: record.refs.map(ref => ({ ...ref })),
  };
}

function isCancellation(error: unknown): boolean {
  return (error instanceof DOMException && error.name === "AbortError")
    || (isMsFileSeedStoreError(error) && error.code === "cancelled")
    || (!!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "CANCELLED");
}

function availabilityOf(error: unknown): StreamSeedAvailability {
  if (isMsFileSeedStoreError(error) && ["missing-seed", "missing-meta", "missing-block"].includes(error.code)) return "missing";
  if (error instanceof Error && /missing|not found|does not exist|unavailable/iu.test(error.message)) return "missing";
  return "invalid";
}

function compareNodeId(left: string, right: string): number {
  const a = BigInt(left), b = BigInt(right);
  return a === b ? 0 : a < b ? -1 : 1;
}
