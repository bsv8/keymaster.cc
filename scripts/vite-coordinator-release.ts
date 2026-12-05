import { randomBytes } from "node:crypto";
import type { ModuleNode, Plugin } from "vite";
import { COORDINATOR_SERVICE_PROTOCOL_VERSION } from "../packages/contracts/src/keymasterLifecycle";
import { RELEASE_PATH, type CoordinatorRelease } from "../src/coordinator/release";

function entryPoints(module: ModuleNode, seen = new Set<ModuleNode>()): { worker: boolean; window: boolean } {
  if (seen.has(module)) return { worker: false, window: false };
  seen.add(module);
  const [pathname, query] = module.url.split("?", 2);
  if (pathname === "/src/main.tsx") return { worker: false, window: true };
  if (pathname === "/src/keymasterSessionCoordinator.worker.ts" && query?.includes("worker_file")) {
    return { worker: true, window: false };
  }
  let worker = false;
  let window = false;
  for (const importer of module.importers) {
    const parent = entryPoints(importer, seen);
    worker ||= parent.worker;
    window ||= parent.window;
  }
  return { worker, window };
}

export function coordinatorReleasePlugin(): Plugin {
  const makeRelease = (): CoordinatorRelease => ({
    releaseId: randomBytes(16).toString("hex"),
    protocolVersion: COORDINATOR_SERVICE_PROTOCOL_VERSION,
    buildId: process.env.VITE_KEYMASTER_BUILD_ID,
  });
  let release: CoordinatorRelease;
  let revision = 0;
  const json = () => JSON.stringify(release);

  return {
    name: "keymaster-coordinator-release",
    config(_config, { command }) {
      release = makeRelease();
      if (command === "build") {
        return { define: { __KEYMASTER_RELEASE_ID__: JSON.stringify(release.releaseId) } };
      }
    },
    transformIndexHtml() {
      return [{ tag: "meta", attrs: { name: "keymaster:release", content: release.releaseId }, injectTo: "head" }];
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] !== RELEASE_PATH) return next();
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.setHeader("Cache-Control", "no-store");
        response.end(json());
      });
    },
    async handleHotUpdate({ modules, server }) {
      const affected = modules.map(module => ({ module, ...entryPoints(module) }));
      const changed = affected.filter(entry => entry.worker);
      if (changed.length === 0) return;
      const currentRevision = ++revision;
      // 先经 Vite 转换和 import 解析。旧页面继续使用驻留 Worker，直到主动刷新。
      await Promise.all(changed.map(entry => server.transformRequest(entry.module.url)));
      if (currentRevision === revision) {
        release = makeRelease();
        server.ws.send({ type: "custom", event: "keymaster:release", data: release.releaseId });
      }
      return affected.filter(entry => !entry.worker || entry.window).map(entry => entry.module);
    },
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] === RELEASE_PATH) response.setHeader("Cache-Control", "no-store");
        next();
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: RELEASE_PATH.slice(1), source: json() });
    },
  };
}
