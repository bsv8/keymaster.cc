import react from "@vitejs/plugin-react";
import appPackage from "./package.json";
import { defineConfig, searchForWorkspaceRoot, type Plugin } from "vite";
import { devLogsPlugin } from "@keymaster/dev-logging/vite";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { coordinatorReleasePlugin } from "./scripts/vite-coordinator-release";
import { sandboxCarrierDocument } from "keymaster-sandbox";

const bitfsSource = realpathSync(new URL("./packages/plugin-msfile/node_modules/keymaster-bitfs", import.meta.url));
const appVersion = appPackage.version;
/**
 * Worker graphs do not inherit the main graph's plugin `define` values. Vite's
 * `import.meta.env` is injected into workers, so expose the same run id there.
 * The collector still owns the authoritative registry; this only labels events.
 */
const configuredDevLogRunId = process.env.KEYMASTER_E2E_RUN_ID ?? process.env.KEYMASTER_DEV_LOG_RUN_ID;
const devLogRunId = configuredDevLogRunId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(configuredDevLogRunId)
  ? configuredDevLogRunId
  : `dev-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
process.env.VITE_KEYMASTER_DEV_LOG_RUN_ID = devLogRunId;
/**
 * 运行网络开关：部署以 `KEYMASTER_TESTNET` 注入，Vite 只把 `VITE_*` 暴露到
 * `import.meta.env`（页面与 Worker 共用），故在此复制。未设置不合成缺省值，
 * 由运行时按「非 dev 缺省主网」解析；dev 固定测试网优先于此值。
 */
if (process.env.KEYMASTER_TESTNET !== undefined) {
  process.env.VITE_KEYMASTER_TESTNET = process.env.KEYMASTER_TESTNET;
}
const connectPrivateGrant = randomBytes(32).toString("hex");
/** Vite preview 不读取 Pages 的 `_headers` 文件；仅给真实媒体 SW 补部署响应头。 */
function msFilePreviewHeaders(): Plugin {
  const applyCarrierHeader = (request: { url?: string }, response: { setHeader: (name: string, value: string) => void }) => {
    if (request.url?.split("?", 1)[0] === "/sandbox-carrier.html") {
      response.setHeader("Cache-Control", "no-cache");
    }
  };
  return {
    name: "keymaster-msfile-preview-headers",
    configureServer(server) {
      server.middlewares.use((request, response, next) => { applyCarrierHeader(request, response); next(); });
    },
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = request.url?.split("?", 1)[0];
        // 承载页必须能被钱包同源嵌入：全局 frame-ancestors/XFO 不适用于该路径（其单列响应头见 applyCarrierHeader 与 sandboxCarrierPlugin）。
        if (pathname !== "/sandbox-carrier.html") {
          response.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
          response.setHeader("X-Frame-Options", "DENY");
        }
        applyCarrierHeader(request, response);
        if (pathname === "/msfile-media-sw.js") {
          response.setHeader("Content-Type", "application/javascript; charset=utf-8");
          response.setHeader("Service-Worker-Allowed", "/");
          response.setHeader("Cache-Control", "no-cache");
        }
        next();
      });
    },
  };
}

/** 沙箱承载页由所安装的 keymaster-sandbox 生成，避免静态副本与 Loader 版本漂移。
 *  HTTP 头只限制同源嵌入（frame-ancestors 'self'），内层导航由页内 CSP meta 约束；不扩大到普通页面。 */
function sandboxCarrierPlugin(): Plugin {
  const serveCarrier = (
    request: { url?: string },
    response: { setHeader: (name: string, value: string) => void; end: (chunk?: string) => void },
    next: () => void,
  ) => {
    if (request.url?.split("?", 1)[0] === "/sandbox-carrier.html") {
      response.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
      response.setHeader("X-Frame-Options", "SAMEORIGIN");
      response.setHeader("Cache-Control", "no-cache");
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(sandboxCarrierDocument());
      return;
    }
    next();
  };
  return {
    name: "keymaster-sandbox-carrier",
    configureServer(server) {
      server.middlewares.use(serveCarrier);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveCarrier);
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "sandbox-carrier.html", source: sandboxCarrierDocument() });
    },
  };
}

function injectAppVersionMeta(): { name: string; transformIndexHtml: (html: string) => string } {
  return {
    name: "keymaster-version-meta",
    transformIndexHtml(html) {
      return html.replace(
        /(<meta name="keymaster:version" content=")[^"]*("\s*\/>)/,
        `$1${appVersion}$2`
      );
    }
  };
}

export default defineConfig({
  define: {
    __KEYMASTER_PRODUCT_SERVICES__: "true",
    __KEYMASTER_CONNECT_PRIVATE_GRANT__: JSON.stringify(connectPrivateGrant),
    __KEYMASTER_SETTINGS_PRIVATE_GRANT__: JSON.stringify(randomBytes(32).toString("hex")),

  },
  // 应用使用 history 路由。资源必须从站点根路径加载；相对 URL 会在
  // `/settings/system-status` 等深层路由被解析为 `/settings/_static/*`。
  base: "/",
  plugins: [
    devLogsPlugin({ runId: devLogRunId }),
    react(),
    coordinatorReleasePlugin(),
    injectAppVersionMeta(),
    msFilePreviewHeaders(),
    sandboxCarrierPlugin(),
  ],
  build: {
    rollupOptions: {
      // Service Worker 必须是站点根路径下的独立、稳定脚本，才能申请 `/`
      // scope。它不进入应用主 chunk，也不通过 SPA fallback 返回 index.html。
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        "msfile-media-sw": fileURLToPath(new URL("./src/msfileMediaServiceWorker.ts", import.meta.url)),
      },
      output: {
        entryFileNames: (chunk) => chunk.name === "msfile-media-sw"
          ? "msfile-media-sw.js"
          : "_static/[name]-[hash].js",
        chunkFileNames: "_static/[name]-[hash].js",
        assetFileNames: "_static/[name]-[hash][extname]",
      },
    },
    // 设计缘由：
    //   - 应用本身已经占用了业务路由 `/assets`（plugin-assets）。
    //   - Vite 默认把构建产物发到 `/assets/*`，部署到 Cloudflare Pages 时，
    //     这会让"业务路由前缀"与"静态资源前缀"同名，排障与规则配置都别扭。
    //   - 改成独立静态前缀后，Pages 上的资源路径会是 `/_static/*`，
    //     与应用路由彻底解耦。
    assetsDir: "_static",
    // 设计缘由：当前首包稳定略高于 Vite 默认 500 kB，项目初期先以降低构建噪音为主，
    // 暂不引入额外分包策略；保留一个略高于现状的阈值，避免无效告警。
    chunkSizeWarningLimit: 1024
  },
  worker: {
    format: "es"
  },
  server: {
    // Window 完成首屏模块加载之前预热 Worker 图，避免会话握手等待冷编译。
    warmup: { clientFiles: ["./src/keymasterSessionCoordinator.worker.ts"] },
    // 只监听本机地址，外部访问统一通过 Tailscale HTTPS 转发到 localhost。
    host: "127.0.0.1",
    // 允许所有主机访问 dev server（避免需要逐个添加域名到白名单）。
    allowedHosts: true,
    fs: { allow: [searchForWorkspaceRoot(fileURLToPath(new URL("./", import.meta.url))), bitfsSource] },
    headers: {
      // 开发服务器从 /src 提供 module SW 时也允许根 scope；生产由
      // public/_headers 为 Pages 提供同一响应头。
      "Service-Worker-Allowed": "/",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    },
  },
  resolve: {
    alias: {
      "keymaster-bitfs": join(bitfsSource, "dist", "index.js"),
      // 所有 React Hook 必须解析到
      // Keymaster 应用的同一份 React，避免 peer 依赖产生第二份 dispatcher。
      react: new URL("./node_modules/react", import.meta.url).pathname,
      // `keymaster-multisig-pool` 当前发布包直接 import Node `crypto`。
      // 浏览器构建只补它实际用到的 `createHmac` 最小能力，不引入整套 polyfill。
      // 用通用全局 URL 取绝对路径，避免依赖 node:url（本项目不引入 node 类型）。
      crypto: new URL("./src/shims/crypto.ts", import.meta.url).pathname
    },
    dedupe: ["react", "react-dom", "bsv8-channel-protocol", "bitfs-protocol"],
    // 让 Vite 直接消费 packages/* 源码（与 tsc 行为一致）。
    preserveSymlinks: false
  },
  optimizeDeps: {
    entries: ["index.html", "src/keymasterSessionCoordinator.worker.ts", "src/msfileMediaServiceWorker.ts"],
    exclude: ["keymaster-bitfs", "@sqlite.org/sqlite-wasm"],
    include: [
      "@noble/hashes/ripemd160",
      "@noble/hashes/sha256",
      "@noble/hashes/argon2",
      "@keymaster/plugin-vault > @noble/ciphers/chacha.js",
      "@noble/secp256k1"
    ]
  }
});
