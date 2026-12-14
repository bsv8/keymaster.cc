export function safeRunId(runId: string): string {
  const value = runId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) throw new Error("run id is invalid");
  return value;
}

export function createDevRunId(prefix = "dev"): string {
  return `${safeRunId(prefix)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
