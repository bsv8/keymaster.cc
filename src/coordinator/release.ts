export const RELEASE_PATH = "/release.json";
export const RELEASE_CHANNEL = "keymaster.coordinator.release:v1";
export const RELEASE_ID_PATTERN = /^[a-f0-9]{32}$/;

export interface CoordinatorRelease {
  releaseId: string;
  protocolVersion: string;
  buildId?: string;
}

export function isReleaseId(value: unknown): value is string {
  return typeof value === "string" && RELEASE_ID_PATTERN.test(value);
}

export async function readCoordinatorRelease(): Promise<CoordinatorRelease | undefined> {
  try {
    const response = await fetch(RELEASE_PATH, { cache: "no-store", signal: AbortSignal.timeout(4000) });
    if (!response.ok) return undefined;
    const value = await response.json() as Partial<CoordinatorRelease> | null;
    if (!value || !isReleaseId(value.releaseId) || typeof value.protocolVersion !== "string") return undefined;
    return value as CoordinatorRelease;
  } catch {
    return undefined;
  }
}

export function pageReleaseId(): string | undefined {
  const id = globalThis.document?.querySelector<HTMLMetaElement>('meta[name="keymaster:release"]')?.content;
  return isReleaseId(id) ? id : undefined;
}
