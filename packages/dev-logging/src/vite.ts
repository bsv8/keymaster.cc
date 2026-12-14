import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { request as httpRequest } from "node:http";
import type { Plugin, PreviewServer, ResolvedConfig, ViteDevServer } from "vite";
import { DEV_LOG_PROJECT, MAX_INGEST_BYTES } from "./protocol.ts";
import { createDevRunId, safeRunId } from "./paths.ts";

export interface DevLogsPluginOptions {
  readonly enabled?: boolean;
  readonly project?: string;
  /** Build id for a dev build; preview gets a fresh runtime id. */
  readonly runId?: string;
  /** Fail server startup when the resident log service is unavailable. */
  readonly required?: boolean;
  /** Print the service URL to the Vite logger. */
  readonly logStartup?: boolean;
}

const SIDECAR = ".keymaster-dev-log.json";
const DEFAULT_SERVICE_URL = "http://127.0.0.1:18082";

function isDevMode(mode: string): boolean {
  return mode === "dev" || mode === "development";
}

function serviceUrl(): string {
  return (process.env.KEYMASTER_DEV_LOG_URL?.trim() || DEFAULT_SERVICE_URL).replace(/\/$/u, "");
}

function tokenFile(): string {
  const base = process.env.DEV_BASE?.trim() || join(homedir(), "dev");
  return join(base, "config", "keymaster-dev-log", "token");
}

function serviceToken(): string {
  const configured = process.env.KEYMASTER_DEV_LOG_TOKEN?.trim();
  if (configured) return configured;
  try {
    return readFileSync(tokenFile(), "utf8").trim();
  } catch {
    return "";
  }
}

async function serviceHealthy(url: string, token: string): Promise<boolean> {
  if (!token) return false;
  try {
    const response = await fetch(`${url}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function serviceHeaders(token: string, owner: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", "x-keymaster-run-owner": owner };
}

async function registerRun(url: string, token: string, owner: string, runId: string, type: "dev" | "e2e", project: string): Promise<boolean> {
  const response = await fetch(`${url}/v1/runs`, {
    method: "POST",
    headers: serviceHeaders(token, owner),
    body: JSON.stringify({ runId, project, type, startedAt: new Date().toISOString() }),
    signal: AbortSignal.timeout(2_000),
  }).catch(() => undefined);
  return response?.ok === true;
}

function heartbeatRun(url: string, token: string, owner: string, runId: string): void {
  void fetch(`${url}/v1/runs/${encodeURIComponent(runId)}/heartbeat`, {
    method: "POST",
    headers: serviceHeaders(token, owner),
    signal: AbortSignal.timeout(2_000),
  }).catch(() => undefined);
}

function finishRunSync(url: string, token: string, owner: string, runId: string, status: "stopped" | "aborted"): void {
  const endpoint = `${url}/v1/runs/${encodeURIComponent(runId)}/finish`;
  const body = JSON.stringify({ status, endedAt: new Date().toISOString() });
  const script = `fetch(process.env.KM_LOG_URL, {method:"POST", headers:{"x-keymaster-run-owner":process.env.KM_LOG_OWNER,authorization:\`Bearer \${process.env.KM_LOG_TOKEN}\`, "content-type":"application/json"}, body:process.env.KM_LOG_BODY}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));`;
  try {
    execFileSync(process.execPath, ["-e", script], {
      stdio: "ignore",
      timeout: 2_000,
      env: { ...process.env, KM_LOG_URL: endpoint, KM_LOG_TOKEN: token, KM_LOG_OWNER: owner, KM_LOG_BODY: body },
    });
  } catch {
    // Shutdown diagnostics must not change wallet lifecycle.
  }
}

function sidecarPath(config: ResolvedConfig): string {
  return resolve(config.root, config.build.outDir, SIDECAR);
}

function readSidecar(path: string): { buildId?: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { buildId?: unknown; runId?: unknown };
    const buildId = typeof value.buildId === "string" ? value.buildId : typeof value.runId === "string" ? value.runId : undefined;
    return buildId ? { buildId } : undefined;
  } catch {
    return undefined;
  }
}

function unavailable(response: import("node:http").ServerResponse): void {
  response.statusCode = 503;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify({ error: { code: "collector_unavailable", message: "the resident dev log service is unavailable" } }));
}

function proxyToService(
  request: import("node:http").IncomingMessage,
  response: import("node:http").ServerResponse,
  base: string,
  token: string,
  runId: string,
): void {
  const body: Buffer[] = [];
  let size = 0;
  request.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_INGEST_BYTES) {
      response.statusCode = 413;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ error: { code: "body_too_large", message: "the event batch exceeds the ingest limit" } }));
      request.destroy();
      return;
    }
    body.push(chunk);
  });
  request.on("end", () => {
    const target = new URL(`${base}/v1/events`);
    const upstream = httpRequest({
      host: target.hostname,
      port: target.port || 80,
      method: "POST",
      path: target.pathname,
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.concat(body).length,
        authorization: `Bearer ${token}`,
        "x-keymaster-run-id": runId,
      },
    }, (result) => {
      response.statusCode = result.statusCode ?? 502;
      response.setHeader("content-type", result.headers["content-type"] ?? "application/json; charset=utf-8");
      response.setHeader("cache-control", "no-store");
      result.pipe(response);
    });
    upstream.on("error", () => unavailable(response));
    upstream.end(Buffer.concat(body));
  });
  request.on("error", () => {
    if (!response.headersSent) unavailable(response);
  });
}

function installMiddleware(
  server: ViteDevServer | PreviewServer,
  getRunId: () => string | undefined,
): void {
  server.middlewares.use((request, response, next) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      return next();
    }
    if (pathname !== "/__dev/logs") return next();
    if (request.method !== "POST") {
      response.statusCode = 405;
      response.setHeader("allow", "POST");
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ error: { code: "method_not_allowed", message: "POST is required" } }));
      return;
    }
    const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      response.statusCode = 415;
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ error: { code: "unsupported_media_type", message: "application/json is required" } }));
      return;
    }
    const url = serviceUrl();
    const token = serviceToken();
    const runId = getRunId();
    if (!token || !runId) {
      unavailable(response);
      return;
    }
    proxyToService(request, response, url, token, runId);
  });
}

export function devLogsPlugin(options: DevLogsPluginOptions = {}): Plugin {
  const owner = randomUUID();
  const project = options.project ?? DEV_LOG_PROJECT;
  const enabledByOption = options.enabled !== false;
  const required = options.required ?? (
    process.env.KEYMASTER_DEV_LOG_REQUIRED === "1" || Boolean(process.env.KEYMASTER_E2E_RUN_ID)
  );
  let config: ResolvedConfig | undefined;
  let buildId: string | undefined;
  let devRunId: string | undefined;
  let activeRunId: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const isE2E = () => Boolean(process.env.KEYMASTER_E2E_RUN_ID);

  const scheduleRetry = (runId: string, resolved: ResolvedConfig, type: "dev" | "e2e"): void => {
    if (retryTimer !== undefined || closed()) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void startRun(runId, resolved, type).catch(() => undefined);
    }, 5_000);
    retryTimer.unref?.();
  };

  const closed = (): boolean => stopped;

  const startRun = async (runId: string, resolved: ResolvedConfig, type: "dev" | "e2e"): Promise<boolean> => {
    const url = serviceUrl();
    const token = serviceToken();
    const healthy = await serviceHealthy(url, token);
    if (!healthy) {
      resolved.logger.error(`[dev-logs] resident service unavailable at ${url}; wallet continues without dev logs`);
      if (required) throw new Error(`resident dev log service unavailable at ${url}`);
      scheduleRetry(runId, resolved, type);
      return false;
    }
    if (stopped) return false;
    stopped = false;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
    // E2E owns registration, heartbeat and finish through its Playwright
    // lifecycle module. Vite only forwards and stamps the current run.
    if (!isE2E()) {
      if (!await registerRun(url, token, owner, runId, type, project)) {
        resolved.logger.error(`[dev-logs] registration failed for ${runId}`);
        if (required) throw new Error("dev log registration failed");
        scheduleRetry(runId, resolved, type);
        return false;
      }
      if (stopped) {
        finishRunSync(url, token, owner, runId, "stopped");
        return false;
      }
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = setInterval(() => heartbeatRun(url, token, owner, runId), 30_000);
      heartbeat.unref?.();
    }
    activeRunId = runId;
    if (options.logStartup !== false) resolved.logger.info(`[dev-logs] service ${url} run=${runId}`);
    return true;
  };

  const stopRun = (): void => {
    if (stopped) return;
    stopped = true;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = undefined;
    if (!activeRunId || isE2E()) return;
    finishRunSync(serviceUrl(), serviceToken(), owner, activeRunId, "stopped");
    activeRunId = undefined;
  };

  return {
    name: "keymaster-dev-logs",
    config(userConfig, env) {
      if (!enabledByOption || !isDevMode(env.mode)) {
        return {
          define: {
            __KEYMASTER_DEV_LOG_ENABLED__: "false",
            __KEYMASTER_DEV_LOG_RUN_ID__: JSON.stringify(""),
            __KEYMASTER_DEV_LOG_PROJECT__: JSON.stringify(project),
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify("/__dev/logs"),
          },
        };
      }
      if (env.command === "build") {
        const override = process.env.KEYMASTER_E2E_RUN_ID ?? process.env.KEYMASTER_DEV_LOG_RUN_ID;
        buildId = options.runId ?? (override ? safeRunId(override) : undefined) ?? createDevRunId("build");
        return {
          define: {
            __KEYMASTER_DEV_LOG_ENABLED__: "true",
            __KEYMASTER_DEV_LOG_RUN_ID__: JSON.stringify(buildId),
            __KEYMASTER_DEV_LOG_PROJECT__: JSON.stringify(project),
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify("/__dev/logs"),
          },
        };
      }
      if (!env.isPreview) {
        const override = process.env.KEYMASTER_E2E_RUN_ID ?? process.env.KEYMASTER_DEV_LOG_RUN_ID;
        devRunId = override ? safeRunId(override) : options.runId ? safeRunId(options.runId) : createDevRunId("dev");
        buildId = devRunId;
        return {
          define: {
            __KEYMASTER_DEV_LOG_ENABLED__: "true",
            __KEYMASTER_DEV_LOG_RUN_ID__: JSON.stringify(buildId),
            __KEYMASTER_DEV_LOG_PROJECT__: JSON.stringify(project),
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify("/__dev/logs"),
          },
        };
      }
      return {};
    },
    configResolved(resolved) {
      config = resolved;
    },
    async configureServer(server) {
      if (!enabledByOption || !isDevMode(server.config.mode)) return;
      const configured = process.env.KEYMASTER_E2E_RUN_ID ?? process.env.KEYMASTER_DEV_LOG_RUN_ID;
      const runId = devRunId ?? (configured ? safeRunId(configured) : createDevRunId("dev"));
      await startRun(runId, server.config, isE2E() ? "e2e" : "dev");
      installMiddleware(server, () => activeRunId);
      server.httpServer?.once("close", stopRun);
      process.once("exit", stopRun);
      process.once("SIGTERM", stopRun);
      process.once("SIGINT", stopRun);
    },
    async configurePreviewServer(server) {
      if (!enabledByOption || !isDevMode(server.config.mode)) return;
      const resolved = config ?? server.config;
      const override = process.env.KEYMASTER_E2E_RUN_ID ?? process.env.KEYMASTER_DEV_LOG_RUN_ID;
      const runId = override ? safeRunId(override) : createDevRunId("preview");
      await startRun(runId, resolved, isE2E() ? "e2e" : "dev");
      if (options.logStartup !== false) {
        const sidecar = readSidecar(sidecarPath(resolved));
        if (sidecar?.buildId) resolved.logger.info(`[dev-logs] build=${sidecar.buildId}`);
      }
      installMiddleware(server, () => activeRunId);
      server.httpServer?.once("close", stopRun);
      process.once("exit", stopRun);
      process.once("SIGTERM", stopRun);
      process.once("SIGINT", stopRun);
    },
    writeBundle() {
      if (!enabledByOption || !config || !isDevMode(config.mode) || config.build.ssr) return;
      if (!buildId) return;
      const path = sidecarPath(config);
      writeFileSync(path, `${JSON.stringify({ version: 1, project, buildId })}\n`, { mode: 0o600 });
    },
  };
}

export { SIDECAR as DEV_LOG_SIDECAR };
