import { getAiDefaults } from "@keymaster/contracts";
import type { BsvNetwork } from "@keymaster/contracts";

// AI 系统提示缺省值唯一来源于统一缺省值目录 `ai.systemPrompt`。
// 网络必须显式传递，禁止默认。
export function defaultSystemPrompt(network: BsvNetwork): string {
  return getAiDefaults(network).systemPrompt;
}
