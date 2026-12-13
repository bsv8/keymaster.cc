import { resourcePorts } from "../public/resources.js";
import { views } from "../public/views.js";
import { runtimeUnit } from "@keymaster/contracts";
import windowContract from "../public/window.js";
import workerContract from "../public/worker.js";
import { defaultWocConfig } from "../wocSettings.js";
import { CHAIN_FEE_POLICY_WRITER_CAPABILITY, CHAIN_FEE_READER_CAPABILITY, bindWalletIdentity } from "@keymaster/contracts";
import { createChainFeeReader } from "../chainFeeReader.js";
import { createChainFeePolicyWriter } from "../chainFeePolicyWriter.js";
import { VAULT_WALLET_STATE_CAPABILITY } from "@keymaster/contracts";
import { WOC_COORDINATOR_CLIENT_BINDING_CAPABILITY } from "@keymaster/contracts";
import { createElement } from "react";
import { WocSettingsBlock } from "../pages/WocSettingsPage.js";
import { WocResourceProvider } from "../WocResourceContext.js";
import { OWNED_RESOURCE_ACCESS_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY } from "@keymaster/contracts";

// packages/plugin-woc/src/manifest.ts
// WOC 插件清单：注册 woc.service；设置通过 Page 贡献给 Page 的 BSV 链页面。
//
// 设计缘由（硬切换 008 收尾）：
//   - actor 必须挂到 runtime messageBus 才能与其它插件在同一总线上。
//   - 因此本插件显式声明对 RUNTIME_MESSAGE_BUS capability 的依赖。
//   - 业务插件仍只依赖 wocService，不再接触 messageBus。
//
// 硬切换 003：所有展示文案走 i18n；WOC 设置不再注入「设置 → 系统」。

import type {
  I18nPluginResources,
  PluginManifest,
  PluginSetup,
  WocConfig,
  WocService
} from "@keymaster/contracts";
import type { MessageBus } from "webloom-framework";
import { RUNTIME_MESSAGE_BUS, RESOURCE_REGISTRY_CAPABILITY, WOC_COORDINATOR_CONTROL_CAPABILITY, type WocCoordinatorControl, type P2pkhCoordinatorControl, WOC_CAPABILITY, CHAIN_HEIGHT_READER_CAPABILITY } from "@keymaster/contracts";
import { createChainHeightReader } from "../chainHeightReader.js";
import { createWocService } from "../wocService.js";
import { createWorkerWocViews } from "../workerWocViews.js";

const wocResources: I18nPluginResources = {
  namespace: "woc",
  resources: {
    en: {
      "woc.task.fees": "Network fee recommendation",
      "woc.crumb.settings": "Settings",
      "woc.crumb.woc": "WOC",
      "woc.page.title": "WOC settings",
      "woc.page.desc": "Configure requests per second. The WhatsOnChain endpoint is fixed.",
      "woc.settings.unavailable": "Wallet is locked or the WOC service is temporarily unavailable; unlock to continue configuring.",
      "woc.field.baseUrl": "WOC base URL",
      "woc.field.baseUrlDesc": "Fixed address: https://api.whatsonchain.com/v1/bsv",
      "woc.field.rps": "Requests per second",
      "woc.field.rpsDesc": "Public API recommends 2; custom proxy may allow higher.",
      "woc.action.save": "Save",
      "woc.action.reset": "Reset to default",
      "woc.action.saved": "Saved",
      "woc.status.section": "Queue status",
      "woc.status.queued": "Queued: ",
      "woc.status.inFlight": "In flight: ",
      "woc.status.lastError": "Last error: ",
      "woc.status.backoffLine": "WOC global backoff lifted at {{time}}",
      "woc.status.noBackoff": "No backoff",
      "woc.status.coordinated.ok": "Multi-tab coordination: enabled (Web Locks)",
      "woc.status.coordinated.warn": "Multi-tab coordination: disabled. The current browser does not support Web Locks, so cross-tab rate limiting cannot be guaranteed. Open only one wallet tab at a time, or switch to a Web-Locks-capable browser, to avoid triggering WOC rate limits."
    },
    "zh-CN": {
      "woc.task.fees": "网络建议费率",
      "woc.crumb.settings": "设置",
      "woc.crumb.woc": "WOC",
      "woc.page.title": "WOC 设置",
      "woc.page.desc": "配置每秒请求数。WhatsOnChain 地址固定不可修改。",
      "woc.settings.unavailable": "钱包已锁定或 WOC 服务暂不可用；解锁后可继续配置。",
      "woc.field.baseUrl": "WOC base URL",
      "woc.field.baseUrlDesc": "固定地址：https://api.whatsonchain.com/v1/bsv",
      "woc.field.rps": "每秒请求数",
      "woc.field.rpsDesc": "公共 API 建议默认 2；自定义代理可提高。",
      "woc.action.save": "保存",
      "woc.action.reset": "恢复缺省",
      "woc.action.saved": "已保存",
      "woc.status.section": "队列状态",
      "woc.status.queued": "排队：",
      "woc.status.inFlight": "飞行中：",
      "woc.status.lastError": "最近错误：",
      "woc.status.backoffLine": "WOC 全局 backoff 解除于 {{time}}",
      "woc.status.noBackoff": "无 backoff",
      "woc.status.coordinated.ok": "多标签页协调：已启用（Web Locks）",
      "woc.status.coordinated.warn": "多标签页协调：未启用。当前浏览器不支持 Web Locks，跨标签页限流无法保证；请只开一个钱包标签页或换用支持 Web Locks 的浏览器以避免触发 WOC 限流。"
    }
  }
};

const wocPluginDefinition = {
  id: "woc",
  name: "WOC",
  description: "WhatsOnChain API 代理：唯一 WOC 入口、全局限流、优先级队列、429 backoff、多标签页协调。",

  units: [runtimeUnit(windowContract), runtimeUnit(workerContract)],
  i18n: wocResources,
  async setup(ctx) {
    const wallet = bindWalletIdentity(ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope), ctx.scope.signal);
    const coordinator = ctx.capability(WOC_COORDINATOR_CLIENT_BINDING_CAPABILITY).bind(ctx.consumer, ctx.scope) as WocCoordinatorControl | undefined;
    if (!coordinator) throw new Error("WOC Coordinator control is unavailable");
    const { chainFeePolicyUpdate, ...publicCoordinator } = coordinator;
    void chainFeePolicyUpdate;
    ctx.provide(WOC_COORDINATOR_CONTROL_CAPABILITY, Object.freeze(publicCoordinator) as P2pkhCoordinatorControl);
    const messageBus = ctx.capability(RUNTIME_MESSAGE_BUS);
    const bootstrap: Partial<WocConfig> = {};
    const bootstrapResult = await coordinator.p2pkhProviderConfigGet("woc");
    if (bootstrapResult.status === "ok") {
      // baseUrl 锁定只读，不接受持久化覆盖；仅 RPS 为用户设置。
      const requestsPerSecond = (bootstrapResult.value as { requestsPerSecond?: unknown }).requestsPerSecond;
      if (typeof requestsPerSecond === "number" && Number.isFinite(requestsPerSecond) && requestsPerSecond > 0) {
        bootstrap.requestsPerSecond = requestsPerSecond;
      }
    }
    wallet.assertActive();
    const service = createWocService({ messageBus, network: () => wallet.identity.bsvNetwork, initialConfig: bootstrap });
    await service.ready();
    ctx.extension.registerSettingsReset?.(async () => {
      const result = await coordinator.p2pkhProviderConfigReset("woc");
      if (result.status !== "accepted" && result.status !== "ok") throw new Error("message" in result ? result.message : "WOC reset failed");
      service.updateConfig(defaultWocConfig(wallet.identity.bsvNetwork));
    });
    wallet.assertActive();
    // WOC capability 只向页面插件暴露只读方法。完整句柄仍由 Worker
    // 自己保留并用于注册物理广播 Provider，页面即使拿到运行时对象也
    // 不存在 `broadcast` 出口。
    const workerViews = createWorkerWocViews(service, wallet);
    ctx.provide(WOC_CAPABILITY, workerViews.query);

    // 链高度读取器：把 Coordinator 的 `chain.height` 广播转成页面侧的
    // get / 订阅 / 退订。刷新由后台同步任务按用户设置的间隔驱动，
    // 页面只读内存中的最近一次节点读数。
    const chainHeightReader = createChainHeightReader({ coordinatorClient: coordinator, wallet });
    ctx.provide(CHAIN_HEIGHT_READER_CAPABILITY, chainHeightReader);
    const chainFeeReader = createChainFeeReader(coordinator, wallet);
    ctx.provide(CHAIN_FEE_READER_CAPABILITY, chainFeeReader);
    ctx.provide(CHAIN_FEE_POLICY_WRITER_CAPABILITY, createChainFeePolicyWriter(coordinator, wallet));

    // chain.height：页面用 Resource Store 读链高度；订阅即退订，跨标签
    // 更新由 Coordinator 单点广播驱动。
    const resources = ctx.capability(RESOURCE_REGISTRY_CAPABILITY);
    resources.register<import("@keymaster/contracts").ChainHeightSnapshot, readonly string[]>({
      id: resourcePorts.height.id,
      scope: "global",
      key: () => [resourcePorts.height.id],
      load: async () => chainHeightReader.get(),
      subscribe: (_args, _context, invalidate) => chainHeightReader.subscribe(invalidate),
      equals: (previous, next) => {
        if (previous === next) return true;
        if (!previous || !next) return false;
        return previous.height === next.height
          && previous.available === next.available
          && previous.network === next.network;
      },
      invalidation: "immediate"
    });

    resources.register<WocConfig, readonly string[]>({ id: resourcePorts.config.id, scope: "global", key: () => [resourcePorts.config.id],
      load: async () => service.getConfig(), subscribe: (_args, _context, invalidate) => service.onConfigChange(invalidate), invalidation: "immediate" });
    resources.register<import("@keymaster/contracts").WocQueueSnapshot, readonly string[]>({ id: resourcePorts.queue.id, scope: "global", key: () => [resourcePorts.queue.id],
      load: async () => service.getQueueSnapshot(), subscribe: (_args, _context, invalidate) => service.onQueueChange(invalidate), invalidation: "immediate" });
    const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
    ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope).view.register({
      ...views.wocSettings, label: { key: "woc.settings.title", fallback: "WOC" }, order: 20,
      render: () => createElement(WocResourceProvider, { reader, children: createElement(WocSettingsBlock) }),
    });
    return () => {
      // 硬切换 001：bridge 到 service.dispose()。
      // actor detach + 取消 messageBus handle 都在 dispose 内。
      workerViews.dispose();
      service.dispose();
      chainHeightReader.dispose?.();
      chainFeeReader.dispose();
    };
  }
} satisfies PluginManifest & { setup: PluginSetup };

const { setup: wocSetup, ...wocPlugin } = wocPluginDefinition;

export default function windowPlugin() {
  return { manifest: wocPlugin, setup: wocSetup };
}
