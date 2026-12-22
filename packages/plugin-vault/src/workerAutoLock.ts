import { defineWorkerRequestRoute } from "@keymaster/contracts";
import type { BsvNetwork, CoordinatorResponse, CoordinatorVaultStatus, RunGeneration } from "@keymaster/contracts";
import { AUTO_LOCK_NEVER_TIMEOUT_MS, isValidAutoLockTimeoutMs, normalizeAutoLockTimeoutMs } from "@keymaster/contracts";

export interface WorkerAutoLockPorts {
  session(): { runGeneration: RunGeneration; vaultStatus: CoordinatorVaultStatus };
  /** 当前钱包网络；计时器重排与更新校验需要显式网络，禁止默认。 */
  network(): BsvNetwork;
  timeout(): number | undefined;
  commitTimeout(timeoutMs: number): void;
  deadline(): number | undefined;
  commitDeadline(deadline: number | undefined): void;
  keepUnlocked(): boolean;
  persistTimeout(timeoutMs: number): Promise<void>;
  clearTimeoutOverride(): Promise<void>;
  publishSettings(): void;
  lock(): Promise<unknown>;
}
/** The authoritative Vault session owns one timer, including seller keep-unlocked policy. */
export function createWorkerAutoLock(ports: WorkerAutoLockPorts) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  function pause(): void {
    generation += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    ports.commitDeadline(undefined);
  }
  function reset(): void {
    pause();
    if (ports.keepUnlocked()) return;
    const timeoutMs = normalizeAutoLockTimeoutMs(ports.network(), ports.timeout());
    ports.commitTimeout(timeoutMs);
    if (timeoutMs === AUTO_LOCK_NEVER_TIMEOUT_MS) return;
    const session = ports.session();
    const token = generation;
    ports.commitDeadline(Date.now() + timeoutMs);
    timer = setTimeout(() => {
      if (token !== generation) return;
      timer = undefined;
      const current = ports.session();
      const deadline = ports.deadline();
      if (current.runGeneration === session.runGeneration && current.runGeneration === session.runGeneration
        && current.vaultStatus === "unlocked" && deadline && Date.now() >= deadline) void ports.lock();
    }, timeoutMs);
  }
  async function update(requestId: string, request: { kind: "autolock.settings.update"; settings: { timeoutMs: number }; expectedRunGeneration: RunGeneration }): Promise<CoordinatorResponse> {
    const epoch = ports.session().runGeneration;
    if (request.expectedRunGeneration !== epoch && request.expectedRunGeneration !== "boot" && request.expectedRunGeneration !== "locked") {
      return { requestId, runGeneration: epoch, ack: { status: "stale-epoch" } };
    }
    const timeoutMs = request.settings?.timeoutMs;
    if (!isValidAutoLockTimeoutMs(timeoutMs)) return { requestId, runGeneration: epoch, ack: { status: "validation-error", message: "Invalid auto-lock timeout" } };
    // 只有明确的用户设置更新命令才能写入用户覆盖；计时器重排只走 commitTimeout（内存生效值）。
    // 有效值按当前钱包网络校验，网络由调用方显式提供。
    const network = ports.network();
    const normalized = normalizeAutoLockTimeoutMs(network, timeoutMs);
    await ports.persistTimeout(normalized);
    ports.commitTimeout(normalized);
    if (ports.session().vaultStatus === "unlocked") reset();
    else pause();
    ports.publishSettings();
    return { requestId, runGeneration: ports.session().runGeneration, ack: { status: "accepted" } };
  }
  const route = defineWorkerRequestRoute<Extract<import("@keymaster/contracts").CoordinatorClientRequest, { kind: "autolock.settings.update" | "autolock.settings.reset" }>>({
    kinds: ["autolock.settings.update", "autolock.settings.reset"],
    policy: () => ({ scheduling: "serial", validateEpoch: true }),
    async execute(request, { requestId }) {
      if (request.kind === "autolock.settings.update") return update(requestId, request);
      await ports.clearTimeoutOverride();
      reset();
      ports.publishSettings();
      return { requestId, runGeneration: ports.session().runGeneration, ack: { status: "accepted" } };
    },
  });
  return { route, reset, pause, update };
}
