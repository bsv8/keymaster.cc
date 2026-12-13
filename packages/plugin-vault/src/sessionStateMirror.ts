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
  sessionEpoch: string;
  vaultStatus: CoordinatorBootstrapSnapshot["vaultStatus"];
  /** 唯一钱包 Key；未初始化或锁定时省略。 */
  activePublicKeyHex?: string;
  /** Worker 运行世代；Worker 重启后所有旧句柄失效。 */
  runGeneration: string;
  /** 当前钱包身份世代；重置后变化，即使重新导入同一私钥也不同。 */
  walletGeneration?: string;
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
 * facades derive their narrow APIs from this already-committed snapshot. Two
 * generations ride along as the only handle bindings that matter in a purely
 * local wallet:
 *   - runGeneration: this Worker run. A restart invalidates every old grant.
 *   - walletGeneration: reset/re-initialize. An async result from before a
 *     reset must not write into the recreated wallet, even for the same key.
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
    if (event.runGeneration === this.snapshot.runGeneration && event.sessionRevision <= this.snapshot.sessionRevision) return;
    if (event.runGeneration !== this.snapshot.runGeneration) this.retiredRuns.add(this.snapshot.runGeneration);
    const timeoutMs = event.autoLockTimeoutMs === undefined
      ? this.snapshot.autoLockTimeoutMs
      : normalizeWithIdentity(event.activeKeyIdentity, event.autoLockTimeoutMs) ?? this.snapshot.autoLockTimeoutMs;
    this.snapshot = Object.freeze({
      ...(event.vaultStatus === "unlocked" && event.activeKeyIdentity ? { activeKeyIdentity: Object.freeze({ ...event.activeKeyIdentity, capabilities: Object.freeze([...event.activeKeyIdentity.capabilities]) as unknown as string[] }) } : {}),
      sessionEpoch: event.sessionEpoch,
      vaultStatus: event.vaultStatus,
      screenMasked: event.screenMasked === true,
      screenMaskTotalMs: event.screenMaskTotalMs,
      screenMaskStartedAtMs: event.screenMaskStartedAtMs,
      activePublicKeyHex: event.vaultStatus === "unlocked" ? event.activePublicKeyHex ?? undefined : undefined,
      runGeneration: event.runGeneration,
      ...(event.walletGeneration === undefined ? {} : { walletGeneration: event.walletGeneration }),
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
      sessionEpoch: snapshot.sessionEpoch,
      vaultStatus: snapshot.vaultStatus,
      screenMasked: snapshot.screenMasked === true,
      screenMaskTotalMs: snapshot.screenMaskTotalMs,
      screenMaskStartedAtMs: snapshot.screenMaskStartedAtMs,
      activePublicKeyHex: snapshot.vaultStatus === "unlocked" ? snapshot.activePublicKeyHex : undefined,
      ...(snapshot.vaultStatus === "unlocked" && snapshot.activeKeyIdentity ? { activeKeyIdentity: Object.freeze({ ...snapshot.activeKeyIdentity, capabilities: Object.freeze([...snapshot.activeKeyIdentity.capabilities]) as unknown as string[] }) } : {}),
      runGeneration: snapshot.runGeneration,
      ...(snapshot.walletGeneration === undefined ? {} : { walletGeneration: snapshot.walletGeneration }),
      sessionRevision: 0,
      ...(timeoutMs === undefined ? {} : { autoLockTimeoutMs: timeoutMs }),
    });
  }
}
