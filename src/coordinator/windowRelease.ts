import { startupText } from "../i18n/startup.js";
import { COORDINATOR_AUTHORITY_LOCK_NAME } from "./coordinatorAuthorityLock.js";
import { isReleaseId, pageReleaseId, readCoordinatorRelease, RELEASE_CHANNEL } from "./release.js";

type Resident = { releaseId: string; draining: boolean };

function channelReply<T>(
  channel: BroadcastChannel,
  select: (data: Record<string, unknown>) => T | undefined,
  send: object,
  timeoutMs: number,
): Promise<T | undefined> {
  return new Promise(resolve => {
    const finish = (result?: T) => {
      clearTimeout(timer);
      channel.removeEventListener("message", receive);
      resolve(result);
    };
    const receive = ({ data }: MessageEvent) => {
      if (!data || typeof data !== "object") return;
      const result = select(data);
      if (result !== undefined) finish(result);
    };
    const timer = setTimeout(finish, timeoutMs);
    channel.addEventListener("message", receive);
    channel.postMessage(send);
  });
}

async function authorityHeld(): Promise<boolean> {
  const snapshot = await navigator.locks.query();
  return (snapshot.held ?? []).some(lock => lock.name === COORDINATOR_AUTHORITY_LOCK_NAME);
}

export async function prepareCoordinatorRelease(
  onWaiting: () => void,
): Promise<"ready" | "reload" | "waiting" | "legacy" | "stale-page"> {
  const releaseId = pageReleaseId();
  if (!releaseId) return "ready";
  const latest = await readCoordinatorRelease();
  if (latest && latest.releaseId !== releaseId) {
    if (history.state?.keymasterReleaseReload === latest.releaseId) return "stale-page";
    history.replaceState({ ...history.state, keymasterReleaseReload: latest.releaseId }, "");
    return "reload";
  }
  if (latest && history.state?.keymasterReleaseReload) {
    const { keymasterReleaseReload: _attempted, ...state } = history.state;
    history.replaceState(state, "");
  }
  if (!navigator.locks?.query || !await authorityHeld()) return "ready";
  if (typeof BroadcastChannel === "undefined") return "legacy";

  const channel = new BroadcastChannel(RELEASE_CHANNEL);
  try {
    const requestId = crypto.randomUUID();
    const resident = await channelReply<Resident>(channel, data => {
      if (data.kind === "resident" && data.requestId === requestId && isReleaseId(data.releaseId)) {
        return { releaseId: data.releaseId, draining: data.draining === true };
      }
    }, { kind: "discover", requestId }, 850);
    if (!resident) return await authorityHeld() ? "legacy" : "ready";
    if (resident.releaseId === releaseId) return resident.draining ? "waiting" : "ready";
    if (!latest) return "waiting";

    onWaiting();
    const retired = await channelReply(channel, data => {
      if (data.releaseId !== resident.releaseId) return undefined;
      if (data.kind === "retired") return true;
      if (data.kind === "blocked" && data.targetReleaseId === releaseId) return false;
    }, { kind: "upgrade", releaseId: resident.releaseId, targetReleaseId: releaseId }, 18000);
    return retired || !await authorityHeld() ? "ready" : "waiting";
  } finally {
    channel.close();
  }
}

export function observeCoordinatorRelease(): void {
  const releaseId = pageReleaseId();
  if (!releaseId || typeof BroadcastChannel === "undefined") return;

  const channel = new BroadcastChannel(RELEASE_CHANNEL);
  channel.onmessage = ({ data }) => {
    if (data?.kind === "retired" && data.releaseId === releaseId) window.location.reload();
  };

  import.meta.hot?.on("keymaster:release", async () => {
    const latest = await readCoordinatorRelease();
    if (!latest || latest.releaseId === releaseId || document.getElementById("keymaster-dev-release")) return;
    const button = document.createElement("button");
    button.id = "keymaster-dev-release";
    button.textContent = startupText("devUpdate");
    button.addEventListener("click", () => window.location.reload());
    document.body.prepend(button);
  });
}
