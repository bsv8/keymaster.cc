import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import type { Plugin, PreviewServer, ResolvedConfig, ViteDevServer } from "vite";
import {
  DEV_LOG_BRIDGE_PATH,
  DEV_LOG_PROTOCOL_VERSION,
  DEV_LOG_PROJECT,
  DEV_LOG_WS_PATH,
  MAX_INGEST_BYTES,
} from "./protocol.ts";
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

function wsServiceUrl(): string {
  const base = serviceUrl().replace(/^http:/u, "ws:").replace(/^https:/u, "wss:");
  return `${base}${DEV_LOG_WS_PATH}`;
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

interface ServiceResponse {
  readonly ok: boolean;
  readonly payload?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** Minimal one-purpose WebSocket client for cli/lifecycle service requests. */
class ServiceConnection {
  private readonly pending = new Map<string, (response: ServiceResponse) => void>();
  private sequence = 0;
  private readyPromise: Promise<void>;
  private resolveReady: ((value: void) => void) | undefined;
  private rejectReady: ((error: Error) => void) | undefined;
  private settled = false;

  private readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    ws.on("message", (data) => {
      let msg: {
        type?: string; requestId?: string; ok?: boolean; payload?: unknown;
        error?: { code?: string; message?: string }; code?: string; message?: string;
      };
      try {
        msg = JSON.parse(data.toString()) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === "hello.ack") {
        if (!this.settled) {
          this.settled = true;
          this.resolveReady?.();
        }
        return;
      }
      if (msg.type === "error" && !msg.requestId) {
        if (!this.settled) {
          this.settled = true;
          this.rejectReady?.(new Error(msg.message ?? msg.code ?? "service rejected the hello"));
        }
        return;
      }
      if ((msg.type === "response" || msg.type === "error") && typeof msg.requestId === "string") {
        const resolve = this.pending.get(msg.requestId);
        if (!resolve) return;
        this.pending.delete(msg.requestId);
        if (msg.type === "response") {
          resolve({
            ok: msg.ok === true,
            ...(msg.payload !== undefined ? { payload: msg.payload } : {}),
            ...(msg.error ? { error: { code: msg.error.code ?? "request_failed", message: msg.error.message ?? "" } } : {}),
          });
        } else {
          resolve({ ok: false, error: { code: msg.code ?? "request_failed", message: msg.message ?? "" } });
        }
      }
    });
    const fail = () => {
      if (!this.settled) {
        this.settled = true;
        this.rejectReady?.(new Error("service connection closed"));
      }
      for (const resolvePending of this.pending.values()) {
        resolvePending({ ok: false, error: { code: "collector_unavailable", message: "service connection closed" } });
      }
      this.pending.clear();
    };
    ws.on("close", fail);
    ws.on("error", fail);
  }

  static async connect(kind: "cli" | "lifecycle", owner?: string): Promise<ServiceConnection> {
    const token = serviceToken();
    if (!token) throw new Error("collector token is not available");
    const ws = new WebSocket(wsServiceUrl());
    const connection = new ServiceConnection(ws);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("collector connection timed out")), 5_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    ws.send(JSON.stringify({
      type: "hello",
      protocol: DEV_LOG_PROTOCOL_VERSION,
      token,
      kind,
      ...(owner ? { owner } : {}),
    }));
    await Promise.race([
      connection.readyPromise,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("collector hello timed out")), 5_000)),
    ]);
    return connection;
  }

  get open(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  request(op: string, fields: Record<string, unknown>): Promise<ServiceResponse> {
    if (!this.open) {
      return Promise.resolve({ ok: false, error: { code: "collector_unavailable", message: "service connection is closed" } });
    }
    const requestId = `vite-${++this.sequence}`;
    return new Promise<ServiceResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ ok: false, error: { code: "timeout", message: "service request timed out" } });
      }, 5_000);
      this.pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.ws.send(JSON.stringify({ type: "request", requestId, op, ...fields }));
    });
  }

  close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function finishRunSync(token: string, owner: string, runId: string, status: "stopped" | "aborted"): void {
  const script = [
    "const ws = new WebSocket(process.env.KM_LOG_WS);",
    "const timer = setTimeout(() => process.exit(1), 1800);",
    "ws.onopen = () => ws.send(JSON.stringify({type:'hello',protocol:2,token:process.env.KM_LOG_TOKEN,kind:'lifecycle',owner:process.env.KM_LOG_OWNER}));",
    "ws.onmessage = (event) => { try { const m = JSON.parse(event.data); if (m.type === 'hello.ack') { ws.send(JSON.stringify({type:'request',requestId:'finish',op:'run.finish',runId:process.env.KM_LOG_RUN,status:process.env.KM_LOG_STATUS,endedAt:new Date().toISOString()})); } else if (m.type === 'response') { clearTimeout(timer); process.exit(m.ok ? 0 : 1); } } catch { process.exit(1); } };",
    "ws.onerror = () => process.exit(1);",
  ].join("\n");
  try {
    execFileSync(process.execPath, ["-e", script], {
      stdio: "ignore",
      timeout: 2_000,
      env: {
        ...process.env,
        KM_LOG_WS: wsServiceUrl(),
        KM_LOG_TOKEN: token,
        KM_LOG_OWNER: owner,
        KM_LOG_RUN: runId,
        KM_LOG_STATUS: status,
      },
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

function messageText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  return String(data);
}

/**
 * Same-origin WebSocket bridge: the browser (window or worker) connects to
 * /__dev/logs here, Vite terminates it and dials the resident collector,
 * sending the service token and the trusted run id in the synthesized
 * hello. The token never enters browser code. Vite HMR upgrades on other
 * paths are left untouched.
 */
function installWsBridge(
  server: ViteDevServer | PreviewServer,
  getRunId: () => string | undefined,
): void {
  const bridge = new WebSocketServer({ noServer: true, maxPayload: MAX_INGEST_BYTES });
  server.httpServer?.once("close", () => {
    for (const client of bridge.clients) {
      try { client.close(); } catch { /* ignore */ }
    }
    bridge.close();
  });
  server.httpServer?.on("upgrade", (request, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      return;
    }
    if (pathname !== DEV_LOG_BRIDGE_PATH) return;
    const runId = getRunId();
    const token = serviceToken();
    if (!runId || !token) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    bridge.handleUpgrade(request, socket, head, (browserWs) => {
      const upstream = new WebSocket(wsServiceUrl());
      let upstreamOpen = false;
      let goHelloSent = false;
      let browserHello: Record<string, unknown> | undefined;
      const buffered: string[] = [];
      const sendGoHello = (): void => {
        if (!browserHello || !upstreamOpen || goHelloSent) return;
        goHelloSent = true;
        upstream.send(JSON.stringify({
          type: "hello",
          protocol: DEV_LOG_PROTOCOL_VERSION,
          token,
          kind: "browser",
          runId,
          runtimeId: typeof browserHello.runtimeId === "string" ? browserHello.runtimeId : "",
          runtimeType: typeof browserHello.runtimeType === "string" ? browserHello.runtimeType : "",
          sessionId: typeof browserHello.sessionId === "string" ? browserHello.sessionId : "",
          associatedSessionIds: Array.isArray(browserHello.associatedSessionIds) ? browserHello.associatedSessionIds : [],
        }));
        for (const queued of buffered.splice(0)) upstream.send(queued);
      };
      const closeBrowser = (): void => {
        try {
          if (browserWs.readyState === WebSocket.OPEN) browserWs.close(4503, "collector unavailable");
        } catch { /* ignore */ }
      };
      upstream.on("open", () => {
        upstreamOpen = true;
        sendGoHello();
      });
      upstream.on("message", (data) => {
        if (browserWs.readyState === WebSocket.OPEN) browserWs.send(messageText(data));
      });
      upstream.on("error", closeBrowser);
      upstream.on("close", closeBrowser);
      browserWs.on("message", (data) => {
        const text = messageText(data);
        if (!browserHello) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            try { browserWs.close(4400, "invalid hello"); } catch { /* ignore */ }
            return;
          }
          browserHello = parsed;
          if (!browserHello.runtimeId || !browserHello.sessionId || !browserHello.runtimeType) {
            try { browserWs.close(4400, "invalid hello"); } catch { /* ignore */ }
            return;
          }
          sendGoHello();
          return;
        }
        if (goHelloSent && upstreamOpen) upstream.send(text);
        else if (buffered.length < 200) buffered.push(text);
      });
      const closeUpstream = (): void => {
        try { upstream.close(); } catch { /* ignore */ }
      };
      browserWs.on("close", closeUpstream);
      browserWs.on("error", closeUpstream);
    });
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
  let lifecycleConn: ServiceConnection | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const isE2E = () => Boolean(process.env.KEYMASTER_E2E_RUN_ID);

  const scheduleRetry = (runId: string, resolved: ResolvedConfig, type: "dev" | "e2e"): void => {
    if (retryTimer !== undefined || stopped) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void startRun(runId, resolved, type).catch(() => undefined);
    }, 5_000);
    retryTimer.unref?.();
  };

  const startHeartbeat = (runId: string, type: "dev" | "e2e"): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = setInterval(() => {
      void (async () => {
        if (stopped) return;
        if (!lifecycleConn?.open) {
          try {
            const reconnected = await ServiceConnection.connect("lifecycle", owner);
            const registered = await reconnected.request("run.register", {
              runId, project, runType: type, startedAt: new Date().toISOString(),
            });
            if (registered.ok) lifecycleConn = reconnected;
            else reconnected.close();
          } catch {
            // Next tick retries; ingestion continues over per-runtime links.
          }
          return;
        }
        await lifecycleConn.request("run.heartbeat", { runId }).catch(() => undefined);
      })();
    }, 30_000);
    heartbeat.unref?.();
  };

  const startRun = async (runId: string, resolved: ResolvedConfig, type: "dev" | "e2e"): Promise<boolean> => {
    const url = serviceUrl();
    let conn: ServiceConnection | undefined;
    try {
      conn = await ServiceConnection.connect("lifecycle", owner);
    } catch {
      conn = undefined;
    }
    if (!conn) {
      resolved.logger.error(`[dev-logs] resident service unavailable at ${url}; wallet continues without dev logs`);
      if (required) throw new Error(`resident dev log service unavailable at ${url}`);
      scheduleRetry(runId, resolved, type);
      return false;
    }
    if (stopped) {
      conn.close();
      return false;
    }
    stopped = false;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
    // E2E owns registration, heartbeat and finish through its Playwright
    // lifecycle module. Vite only bridges and stamps the current run.
    if (!isE2E()) {
      const registered = await conn.request("run.register", {
        runId, project, runType: type, startedAt: new Date().toISOString(),
      });
      if (!registered.ok) {
        conn.close();
        resolved.logger.error(`[dev-logs] registration failed for ${runId}`);
        if (required) throw new Error("dev log registration failed");
        scheduleRetry(runId, resolved, type);
        return false;
      }
      if (stopped) {
        conn.close();
        finishRunSync(serviceToken(), owner, runId, "stopped");
        return false;
      }
      lifecycleConn = conn;
      startHeartbeat(runId, type);
    } else {
      conn.close();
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
    const conn = lifecycleConn;
    lifecycleConn = undefined;
    if (!activeRunId || isE2E()) {
      conn?.close();
      return;
    }
    finishRunSync(serviceToken(), owner, activeRunId, "stopped");
    conn?.close();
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
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify(DEV_LOG_BRIDGE_PATH),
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
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify(DEV_LOG_BRIDGE_PATH),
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
            __KEYMASTER_DEV_LOG_ENDPOINT__: JSON.stringify(DEV_LOG_BRIDGE_PATH),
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
      installWsBridge(server, () => activeRunId);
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
      installWsBridge(server, () => activeRunId);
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
