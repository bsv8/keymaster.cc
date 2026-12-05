import { isReleaseId, readCoordinatorRelease, RELEASE_CHANNEL } from "./release.js";

export function workerReleaseId(): string | undefined {
  if (typeof __KEYMASTER_RELEASE_ID__ === "string") return __KEYMASTER_RELEASE_ID__;
  const id = new URL(globalThis.location.href).searchParams.get("keymasterRelease");
  return isReleaseId(id) ? id : undefined;
}

export function installCoordinatorWorkerRelease(
  hasAuthority: () => Promise<boolean>,
  retire: () => Promise<boolean>,
  closeWorker: () => void,
): void {
  const releaseId = workerReleaseId();
  if (!releaseId || typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(RELEASE_CHANNEL);
  let attempt: Promise<void> | undefined;
  let draining = false;

  async function upgrade(targetReleaseId: string): Promise<void> {
    const latest = await readCoordinatorRelease();
    if (latest?.releaseId !== targetReleaseId) {
      channel.postMessage({ kind: "blocked", releaseId, targetReleaseId });
      return;
    }
    draining = true;
    try {
      if (await retire()) {
        channel.postMessage({ kind: "retired", releaseId, targetReleaseId });
        channel.close();
        closeWorker();
        return;
      }
    } catch (error) {
      console.error("[coordinator] release retirement failed", error);
    }
    channel.postMessage({ kind: "blocked", releaseId, targetReleaseId });
  }

  channel.onmessage = async ({ data }) => {
    if (!data || (data.kind !== "discover" && data.kind !== "upgrade") || !await hasAuthority()) return;
    if (data.kind === "discover" && typeof data.requestId === "string") {
      channel.postMessage({ kind: "resident", requestId: data.requestId, releaseId, draining });
    }
    if (data.kind === "upgrade" && data.releaseId === releaseId && isReleaseId(data.targetReleaseId)
      && data.targetReleaseId !== releaseId && !attempt) {
      attempt = upgrade(data.targetReleaseId).finally(() => { attempt = undefined; });
    }
  };
}
