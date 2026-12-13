// packages/plugin-vault/src/autoLockServiceCoordinator.ts
// AutoLockService Coordinator Facade
//
// 设计缘由：
//   - 页面只拥有读/写自动锁超时的 facade，真值在 Coordinator SharedWorker；
//   - 页面不持有 timer，不直接操作快照持久化，仅经 RPC 更新并经
//     session.state 广播收敛多 tab。
//   - 生效值归一化必须显式使用快照身份中的钱包网络；无身份时保持上次
//     已知值，绝不臆测某个网络的缺省值。

import type {
  AutoLockService,
  AutoLockSettings,
  BsvNetwork,
  SessionStateEvent,
} from "@keymaster/contracts";
import { autoLockDefaultTimeoutMs, isValidAutoLockTimeoutMs } from "@keymaster/contracts";

type CoordinatorResultLike = { status: string; message?: string };

/** AutoLock facade 所需的最小 Coordinator 面；不把完整 client 强制带入。 */
export interface AutoLockCoordinatorClientLike {
  getIsConnected(): boolean;
  getBootstrapSnapshot(): { autoLockTimeoutMs?: number; activeKeyIdentity?: { bsvNetwork?: unknown } };
  subscribeTopic(topic: string, listener: (event: SessionStateEvent) => void): () => void;
  autolockSettingsUpdate(settings: AutoLockSettings): Promise<CoordinatorResultLike>;
  autolockSettingsReset(): Promise<CoordinatorResultLike>;
}

export interface AutoLockServiceCoordinatorDeps {
  coordinatorClient: AutoLockCoordinatorClientLike;
}

/** 从快照身份解析钱包网络；无身份时返回 undefined，调用方不得默认 main。 */
function networkOf(snapshot: { activeKeyIdentity?: { bsvNetwork?: unknown } } | undefined): BsvNetwork | undefined {
  const network = snapshot?.activeKeyIdentity?.bsvNetwork;
  return network === "main" || network === "test" ? network : undefined;
}

/**
 * 归一化生效值：合法值直接采用；非法/缺失值按身份网络的缺省值回退；
 * 无身份时返回 undefined（保持上次已知值，绝不臆测网络）。
 */
function normalizeWithSnapshot(
  snapshot: { activeKeyIdentity?: { bsvNetwork?: unknown } } | undefined,
  value: unknown,
): number | undefined {
  if (isValidAutoLockTimeoutMs(value)) return value;
  const network = networkOf(snapshot);
  return network === undefined ? undefined : autoLockDefaultTimeoutMs(network);
}

export function createAutoLockServiceCoordinator(
  deps: AutoLockServiceCoordinatorDeps
): AutoLockService {
  const { coordinatorClient } = deps;

  let cachedTimeoutMs: number | undefined = normalizeWithSnapshot(
    coordinatorClient.getBootstrapSnapshot(),
    coordinatorClient.getBootstrapSnapshot()?.autoLockTimeoutMs
  );
  const handlers = new Set<(settings: AutoLockSettings) => void>();

  const unsubscribe = coordinatorClient.subscribeTopic("session.state", (event) => {
    if (!event || (event as { type?: string }).type !== "session.state.changed") return;
    const typed = event as SessionStateEvent;
    if (typed.autoLockTimeoutMs === undefined) return;
    const next = normalizeWithSnapshot(typed, typed.autoLockTimeoutMs);
    if (next === undefined || next === cachedTimeoutMs) return;
    cachedTimeoutMs = next;
    emit();
  });

  function emit() {
    if (cachedTimeoutMs === undefined) return;
    const snapshot = { timeoutMs: cachedTimeoutMs };
    for (const handler of handlers) {
      try { handler(snapshot); } catch { /* noop */ }
    }
  }

  return {
    getSettings(): AutoLockSettings {
      if (coordinatorClient.getIsConnected()) {
        const bootstrap = coordinatorClient.getBootstrapSnapshot();
        const fromBootstrap = normalizeWithSnapshot(bootstrap, bootstrap?.autoLockTimeoutMs ?? cachedTimeoutMs);
        if (fromBootstrap !== undefined && fromBootstrap !== cachedTimeoutMs) {
          cachedTimeoutMs = fromBootstrap;
          queueMicrotask(emit);
        }
      }
      if (cachedTimeoutMs === undefined) throw new Error("Auto-lock settings unavailable");
      return { timeoutMs: cachedTimeoutMs };
    },

    onSettingsChanged(handler: (settings: AutoLockSettings) => void): () => void {
      handlers.add(handler);
      if (cachedTimeoutMs !== undefined) handler({ timeoutMs: cachedTimeoutMs });
      return () => { handlers.delete(handler); };
    },

    async updateSettings(settings: AutoLockSettings) {
      if (typeof coordinatorClient.autolockSettingsUpdate !== "function") {
        throw new Error("Coordinator autolock RPC unavailable");
      }
      const result = await coordinatorClient.autolockSettingsUpdate(settings);
      if (result.status === "accepted" || result.status === "ok") {
        if (settings.timeoutMs !== cachedTimeoutMs) {
          cachedTimeoutMs = settings.timeoutMs;
          emit();
        }
        return { status: "accepted" as const };
      }
      if (result.status === "validation-error" || result.status === "error" || result.status === "transport-error") {
        return { status: result.status, message: result.message ?? "Request failed" };
      }
      return { status: result.status as "locked" | "not-ready" | "stale-epoch" };
    },

    async resetSettings() {
      if (typeof coordinatorClient.autolockSettingsReset !== "function") {
        throw new Error("Coordinator autolock reset RPC unavailable");
      }
      const result = await coordinatorClient.autolockSettingsReset();
      if (result.status === "accepted" || result.status === "ok") {
        const bootstrap = coordinatorClient.getBootstrapSnapshot();
        const next = normalizeWithSnapshot(bootstrap, bootstrap?.autoLockTimeoutMs);
        // 重置后以广播收敛为准，这里仅在已知网络时乐观更新为当前缺省，实际值由 session.state 纠正。
        if (next !== undefined && next !== cachedTimeoutMs) {
          cachedTimeoutMs = next;
          emit();
        }
        return { status: "accepted" as const };
      }
      if (result.status === "validation-error" || result.status === "error" || result.status === "transport-error") {
        return { status: result.status, message: result.message ?? "Request failed" };
      }
      return { status: result.status as "locked" | "not-ready" | "stale-epoch" };
    },

    dispose() {
      unsubscribe();
      handlers.clear();
    },
  };
}
