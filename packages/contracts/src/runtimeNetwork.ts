// 运行网络解析（唯一规则）：dev 固定测试网；非 dev 由环境变量
// `KEYMASTER_TESTNET` 决定（`true` → test，`false`/未设置 → main）。
// 运行期间网络固定，规则独立于构建工具；内部仍使用 `main` / `test`。
// 页面、Worker 与插件不得各自解释环境变量或从 Key 文件/draft 推断网络。
import type { BsvNetwork } from "./networkIdentity.js";

export interface RuntimeNetworkInput {
  /** 是否为开发构建/开发服务器（`import.meta.env.DEV`）。 */
  dev: boolean;
  /** `KEYMASTER_TESTNET` 原始字符串值（须显式解析，避免 `"false"` 被当真）。 */
  testnet?: string;
}

/**
 * 解析本次运行网络。dev 优先于环境变量；未约定的取值报配置错误，
 * 不静默落到任一网络。
 */
export function resolveRuntimeNetwork(input: RuntimeNetworkInput): BsvNetwork {
  if (input.dev) return "test";
  if (input.testnet === undefined || input.testnet === "false") return "main";
  if (input.testnet === "true") return "test";
  throw new Error(`KEYMASTER_TESTNET must be "true" or "false" when set, got ${JSON.stringify(input.testnet)}`);
}

/** Vite 构建环境投影：dev 服务器/开发模式优先，其余读复制后的测试网开关。 */
export function runtimeNetworkFromBuildEnv(
  env: { DEV?: boolean; MODE?: string; VITE_KEYMASTER_TESTNET?: string } | undefined,
): BsvNetwork {
  return resolveRuntimeNetwork({
    dev: env?.DEV === true || env?.MODE === "development" || env?.MODE === "dev",
    testnet: env?.VITE_KEYMASTER_TESTNET,
  });
}
