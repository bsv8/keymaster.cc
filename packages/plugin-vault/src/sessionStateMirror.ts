// packages/plugin-vault/src/sessionStateMirror.ts
import type {
  BsvNetwork,
  CoordinatorBootstrapSnapshot,
  SessionCoordinatorClient,
  SessionStateEvent,
} from "@keymaster/contracts";
import {
  autoLockDefaultTimeoutMs,
  isValidAutoLockTimeoutMs,
} from "@keymaster/contracts";

export interface SessionStateSnapshot {
  screenMasked?: boolean;
  /** Worker 权威：已完成遮罩的累计毫秒及当前遮罩起点（epoch ms）。 */
  screenMaskTotalMs?: number;
  screenMaskStartedAtMs?: number;
  activeKeyIdentity?: import("@keymaster/contracts").KeyIdentity;
  vaultStatus: CoordinatorBootstrapSnapshot["vaultStatus"];
  /** 唯一钱包 Key；未初始化或锁定时省略。 */
  activePublicKeyHex?: string;
  /**
   * 统一运行代次：建立/终止钱包运行、Worker 重启、退出、重置时变化，
   * 遮罩/改密/改名不变。旧运行的迟到快照按退役集合拒绝（见 commit）。
   */
  runGeneration: string;
  sessionRevision: number;
  /** 当前生效的自动锁超时；未知（无钱包身份）时省略，调用方保留上次已知值。 */
  autoLockTimeoutMs?: number;
}

/** 从事件/快照身份解析钱包网络；无身份返回 undefined，禁止默认 main。 */
function networkOf(identity: { bsvNetwork?: unknown } | undefined): BsvNetwork | undefined {
  const network = identity?.bsvNetwork;
  return network === "main" || network === "test" ? network : undefined;
}

/**
 * 归一化生效值：合法值直接采用；非法/缺失值按身份网络的缺省值回退；
 * 无身份时返回 undefined（保持上次已知值，绝不臆测网络）。
 */
function normalizeWithIdentity(
  identity: { bsvNetwork?: unknown } | undefined,
  value: unknown,
): number | undefined {
  if (isValidAutoLockTimeoutMs(value)) return value;
  const network = networkOf(identity);
  return network === undefined ? undefined : autoLockDefaultTimeoutMs(network);
}

/**
 * The tab-local, immutable projection of Coordinator session.state.
 *
 * This is deliberately the only plugin-vault subscriber to the transport topic:
 * facades derive their narrow APIs from this already-committed snapshot. The
 * single binding that matters in a purely local wallet is the unified
 * runGeneration: establishing/ending a wallet run, a Worker restart, exit and
 * reset all rotate it, so an async result from a previous run — even for the
 * same key — must not write into the new run. Persistent business ownership
 * is network + public key, never the run generation.
 */
export class SessionStateMirror {
  private snapshot: Readonly<SessionStateSnapshot>;
  private readonly listeners = new Set<(snapshot: Readonly<SessionStateSnapshot>) => void>();

  private transportOff: () => void = () => {};
  private readonly retiredRuns = new Set<string>();
  private readonly pending: SessionStateEvent[] = [];
  private delivering = false;

  constructor(client: Pick<SessionCoordinatorClient, "getBootstrapSnapshot" | "subscribeTopic">) {
    const initial = client.getBootstrapSnapshot();
    this.snapshot = this.toSnapshot(initial);
    this.transportOff = client.subscribeTopic("session.state", (event: SessionStateEvent) => {
      this.pending.push(event);
      if (this.delivering) return;
      this.delivering = true;
      try { while (this.pending.length) this.commit(this.pending.shift()!); } finally { this.delivering = false; }
    });
  }

  private commit(event: SessionStateEvent): void {
    if (event.type !== "session.state.changed") return;
    if (!event.runGeneration) return;
    // 同一运行内按修订号单调：较旧或重复快照丢弃。
    if (event.runGeneration === this.snapshot.runGeneration && event.sessionRevision <= this.snapshot.sessionRevision) return;
    // 已退役运行的迟到快照拒绝，不能覆盖新运行状态（即使修订号更大）。
    if (this.retiredRuns.has(event.runGeneration)) return;
    if (event.runGeneration !== this.snapshot.runGeneration) {
      this.retiredRuns.add(this.snapshot.runGeneration);
      // 新运行丢弃队列中尚未处理的旧运行事件（保留同属新运行的后续事件）。
      const kept = this.pending.filter((queued) => queued.runGeneration === event.runGeneration);
      this.pending.length = 0;
      this.pending.push(...kept);
    }
    const timeoutMs = event.autoLockTimeoutMs === undefined
      ? this.snapshot.autoLockTimeoutMs
      : normalizeWithIdentity(event.activeKeyIdentity, event.autoLockTimeoutMs) ?? this.snapshot.autoLockTimeoutMs;
    this.snapshot = Object.freeze({
      ...(event.vaultStatus === "unlocked" && event.activeKeyIdentity ? { activeKeyIdentity: Object.freeze({ ...event.activeKeyIdentity, capabilities: Object.freeze([...event.activeKeyIdentity.capabilities]) as unknown as string[] }) } : {}),
      runGeneration: event.runGeneration,
      vaultStatus: event.vaultStatus,
      screenMasked: event.screenMasked === true,
      screenMaskTotalMs: event.screenMaskTotalMs,
      screenMaskStartedAtMs: event.screenMaskStartedAtMs,
      activePublicKeyHex: event.vaultStatus === "unlocked" ? event.activePublicKeyHex ?? undefined : undefined,
      sessionRevision: event.sessionRevision,
      ...(timeoutMs === undefined ? {} : { autoLockTimeoutMs: timeoutMs }),
    });
    for (const listener of [...this.listeners]) { try { listener(this.snapshot); } catch { /* isolate observers */ } }
  }

  dispose(): void { this.transportOff(); this.transportOff = () => {}; this.listeners.clear(); this.pending.length = 0; }

  getSnapshot(): Readonly<SessionStateSnapshot> {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: Readonly<SessionStateSnapshot>) => void): () => void {
    this.listeners.add(listener);
    try { listener(this.snapshot); } catch { /* isolate observers */ }
    return () => { this.listeners.delete(listener); };
  }

  private toSnapshot(snapshot: CoordinatorBootstrapSnapshot): Readonly<SessionStateSnapshot> {
    const timeoutMs = snapshot.autoLockTimeoutMs === undefined
      ? undefined
      : normalizeWithIdentity(
        snapshot.vaultStatus === "unlocked" ? snapshot.activeKeyIdentity : undefined,
        snapshot.autoLockTimeoutMs,
      );
    return Object.freeze({
      runGeneration: snapshot.runGeneration,
      vaultStatus: snapshot.vaultStatus,
      screenMasked: snapshot.screenMasked === true,
      screenMaskTotalMs: snapshot.screenMaskTotalMs,
      screenMaskStartedAtMs: snapshot.screenMaskStartedAtMs,
      activePublicKeyHex: snapshot.vaultStatus === "unlocked" ? snapshot.activePublicKeyHex : undefined,
      ...(snapshot.vaultStatus === "unlocked" && snapshot.activeKeyIdentity ? { activeKeyIdentity: Object.freeze({ ...snapshot.activeKeyIdentity, capabilities: Object.freeze([...snapshot.activeKeyIdentity.capabilities]) as unknown as string[] }) } : {}),
      sessionRevision: 0,
      ...(timeoutMs === undefined ? {} : { autoLockTimeoutMs: timeoutMs }),
    });
  }
}
