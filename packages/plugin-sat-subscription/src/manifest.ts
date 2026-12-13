import { isDefaultSatSupplierId } from "./defaults.js";
import { installWindowP2pExecutor } from "@keymaster/window-network/window";
import { STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY } from "@keymaster/contracts";
import { SAT_COORDINATOR_CLIENT_BINDING_CAPABILITY } from "@keymaster/contracts";
import { createElement } from "react";
import { SatResourceProvider } from "./SatResourceContext.js";
import { I18N_SERVICE_CAPABILITY } from "@keymaster/contracts";
// SatSubscription 平台插件清单。
//
// SatSubscription 只提供 SSP 管理能力；Channel runtime 的唯一实例在
// SharedWorker Coordinator 中，通过受控 capability 暴露给业务插件。

import type {
  ChannelRuntimeFactory,
  I18nPluginResources,
  PluginContext,
  PluginManifest,
  PluginSetup,
  ResourceRegistry,
  SatSubscriptionAdminService,
  SatSubscriptionSettingsSnapshot,
  SessionCoordinatorClient
} from "@keymaster/contracts";
import {
  CHANNEL_RUNTIME_CAPABILITY,
  SAT_SUBSCRIPTION_PLUGIN_ID,
  SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
  SAT_COORDINATOR_CONTROL_CAPABILITY,
  RESOURCE_REGISTRY_CAPABILITY,
  OWNED_RESOURCE_ACCESS_CAPABILITY,
  PAGE_UI_REGISTRY_CAPABILITY,
  type SatCoordinatorControl,
  defineRuntimeUnitDependencies,
} from "@keymaster/contracts";

export { SAT_SUBSCRIPTION_PLUGIN_ID } from "@keymaster/contracts";
import { SatReconnectHeader, SatSubscriptionStatusBlock } from "./SatSubscriptionSettings.js";
import { SatWindowP2pLane } from "./satWindowLane.js";
import { createSatWorkerAdminService, createSatWorkerChannelRuntime } from "./satWorkerProxy.js";
import { CENTRAL_STORAGE_DECLARATIONS } from "@keymaster/contracts";

export const SAT_SUBSCRIPTION_ROUTE_PATH = "/settings/system-status";

const resources: I18nPluginResources = {
  namespace: "common",
  resources: {
    en: {
      "sat.settings.connectionIndicator": "Connection: {{state}} ({{label}})",
      "sat.error.locked": "The wallet is locked",
      "sat.error.unavailable": "Sat service is unavailable",
      "sat.error.connect": "Could not connect to the supplier",
      "sat.error.identity": "Supplier identity verification failed",
      "sat.error.protocol": "Invalid protocol response",
      "sat.error.rejected": "Supplier rejected the request",
      "sat.error.unknown_result": "Result unknown. Check current status before retrying.",
      "sat.error.validation": "Invalid input",
      "sat.error.conflict": "Configuration or request conflict",
      "sat.error.config": "Invalid supplier configuration",
      "sat.error.failure": "SatSubscription operation failed",
      "sat.error.detail": "{{summary}}: {{detail}}",
      "sat.settings.intentOff": "Receiving disabled. The wallet will continue reconciling unsubscriptions.",
      "sat.settings.intentOn": "Receiving preferences saved. The wallet will continue reconciling subscriptions.",
      "sat.settings.fixedSupplier": "Built-in default supplier (cannot be edited, disabled or removed)",
      "sat.settings.title": "SatSubscription",
      "sat.settings.description": "Multi-supplier SSP subscriptions.",
      "sat.settings.unavailable": "Wallet is locked or SatSubscription is temporarily unavailable; unlock to continue configuring.",
      "sat.settings.suppliers": "Suppliers",
      "sat.settings.identity": "Authenticated public key",
      "sat.settings.serverUri": "Server URI",
      "sat.settings.connection": "Connection",
      "sat.settings.actions": "Actions",
      "sat.settings.edit": "Edit",
      "sat.settings.editing": "Edit supplier",
      "sat.settings.enable": "Enable",
      "sat.settings.disable": "Disable",
      "sat.settings.enabled": "Enabled",
      "sat.settings.disabled": "Disabled",
      "sat.settings.enabledField": "Enable supplier",
      "sat.settings.desired": "Desired subscriptions",
      "sat.settings.observed": "Remote observed",
      "sat.settings.none": "none",
      "sat.settings.subscriptions.refresh": "Refresh remote subscriptions",
      "sat.settings.subscriptions.refreshed": "Remote subscriptions refreshed.",
      "sat.settings.default": "Use for new Publish",
      "sat.settings.receive.on": "Enable receive",
      "sat.settings.receive.off": "Disable receive",
      "sat.settings.delete": "Delete",
      "sat.settings.deleteConfirm": "Delete this supplier?",
      "sat.settings.deleted": "Supplier deleted.",
      "sat.settings.empty": "No suppliers configured.",
      "sat.settings.add": "Add supplier",
      "sat.settings.saveEdit": "Save changes",
      "sat.settings.supplierEditor.description": "Enter the supplier identity and connection addresses. Saving an existing supplier updates its current configuration.",
      "sat.settings.id": "Supplier id",
      "sat.settings.name": "Display name",
      "sat.settings.key": "Supplier public key",
      "sat.settings.addresses": "libp2p addresses",
      "sat.settings.save": "Save supplier",
      "sat.settings.saved": "Supplier configuration saved.",
      "sat.settings.connectionState.online": "Connected (green)",
      "sat.settings.connectionState.degraded": "Degraded (yellow)",
      "sat.settings.connectionState.connecting": "Connecting (yellow)",
      "sat.settings.connectionState.disabled": "Disabled (gray)",
      "sat.settings.connectionState.disconnected": "Disconnected (red)",
      "sat.settings.connectionState.awaiting-manual": "Waiting for manual connection",
      "sat.settings.connection.manual": "Connect manually",
      "sat.settings.connection.reconnectBroadcast": "Reconnect broadcast",
      "sat.settings.connection.reconnectFailed": "Could not request reconnection. Try again.",
    },
    "zh-CN": {
      "sat.settings.connectionIndicator": "连接状态 Connection：{{state}}（{{label}}）",
      "sat.error.locked": "钱包已锁定",
      "sat.error.unavailable": "Sat 服务暂不可用",
      "sat.error.connect": "无法连接供应商",
      "sat.error.identity": "供应商身份校验失败",
      "sat.error.protocol": "协议响应无效",
      "sat.error.rejected": "供应商拒绝请求",
      "sat.error.unknown_result": "请求结果未知，请先核对当前状态再重试",
      "sat.error.validation": "输入参数无效",
      "sat.error.conflict": "配置或请求已发生冲突",
      "sat.error.config": "供应商配置无效",
      "sat.error.failure": "SatSubscription 操作失败",
      "sat.error.detail": "{{summary}}：{{detail}}",
      "sat.settings.intentOff": "已关闭接收意图，Coordinator 将继续对账退订",
      "sat.settings.intentOn": "已保存接收意图，Coordinator 将继续对账订阅",
      "sat.settings.fixedSupplier": "内置默认 Supplier（不能编辑、停用或删除）",
      "sat.settings.title": "SatSubscription",
      "sat.settings.description": "多供应商 SSP 订阅。",
      "sat.settings.unavailable": "钱包已锁定或 SatSubscription 暂不可用；解锁后可继续配置。",
      "sat.settings.suppliers": "供应商",
      "sat.settings.identity": "认证公钥",
      "sat.settings.serverUri": "服务器 URI",
      "sat.settings.connection": "连接状态",
      "sat.settings.actions": "操作",
      "sat.settings.edit": "编辑",
      "sat.settings.editing": "编辑供应商",
      "sat.settings.enable": "启用",
      "sat.settings.disable": "停用",
      "sat.settings.enabled": "已启用",
      "sat.settings.disabled": "已停用",
      "sat.settings.enabledField": "启用供应商",
      "sat.settings.desired": "期望订阅",
      "sat.settings.observed": "远端观察",
      "sat.settings.none": "无",
      "sat.settings.subscriptions.refresh": "刷新远端订阅",
      "sat.settings.subscriptions.refreshed": "已刷新远端订阅",
      "sat.settings.default": "设为新消息默认发布",
      "sat.settings.receive.on": "启用接收",
      "sat.settings.receive.off": "关闭接收",
      "sat.settings.delete": "删除",
      "sat.settings.deleteConfirm": "确认删除该供应商？删除不会自动回收供应商余额。",
      "sat.settings.deleted": "供应商已删除。",
      "sat.settings.empty": "尚未配置供应商。",
      "sat.settings.add": "新增供应商",
      "sat.settings.saveEdit": "保存修改",
      "sat.settings.supplierEditor.description": "填写供应商身份与连接地址；保存已有供应商时会更新原配置。",
      "sat.settings.id": "供应商编号",
      "sat.settings.name": "显示名称",
      "sat.settings.key": "供应商公钥",
      "sat.settings.addresses": "libp2p 地址",
      "sat.settings.save": "保存供应商",
      "sat.settings.saved": "供应商配置已保存。",
      "sat.settings.connectionState.online": "已连接（绿灯）",
      "sat.settings.connectionState.degraded": "已降级（黄灯）",
      "sat.settings.connectionState.connecting": "连接中（黄灯）",
      "sat.settings.connectionState.disabled": "已停用（灰灯）",
      "sat.settings.connectionState.disconnected": "未连接（红灯）",
      "sat.settings.connectionState.awaiting-manual": "等待手动连接",
      "sat.settings.connection.manual": "手动连接",
      "sat.settings.connection.reconnectBroadcast": "重新连接广播",
      "sat.settings.connection.reconnectFailed": "广播连接请求失败，请重试",
    }
  }
};

const satSubscriptionPluginDefinition = {
  id: SAT_SUBSCRIPTION_PLUGIN_ID,
  name: "SatSubscription",
  description: "SSP multi-supplier subscriptions.",
  i18n: resources,

  units: [{
    id: "sat-subscription.window",
    runtime: "window-main",
    connect: { providerMethods: ["channel.publish", "channel.subscription_set"] },
    scopeKind: "owner-session",
    provides: [
      SAT_SUBSCRIPTION_SERVICE_CAPABILITY,
      CHANNEL_RUNTIME_CAPABILITY,
      SAT_COORDINATOR_CONTROL_CAPABILITY
    ],
    dependencies: defineRuntimeUnitDependencies([
      { capability: SAT_COORDINATOR_CLIENT_BINDING_CAPABILITY, sourceRuntime: "window-main", reason: "声明本插件的受限 Coordinator 连接" },
      { capability: I18N_SERVICE_CAPABILITY, sourceRuntime: "window-main", reason: "本单元的 setup 或 UI 使用" },
      { capability: OWNED_RESOURCE_ACCESS_CAPABILITY, reason: "UI 仅消费本实例的网关资源" },
      { capability: RESOURCE_REGISTRY_CAPABILITY, reason: "广播网关业务读取统一经过 Resource Store" },
      { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "注册 SatSubscription 广播网关" },
    ]),
  }, {
    id: "sat-subscription.coordinator-worker",
    runtime: "shared-worker",
    scopeKind: "owner-session",
    storage: CENTRAL_STORAGE_DECLARATIONS.satSubscriptionFiles,
    provides: [SAT_SUBSCRIPTION_SERVICE_CAPABILITY],
    dependencies: defineRuntimeUnitDependencies([
      { capability: STORAGE_FILE_CLIENTS_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商状态的受限文件客户端" },
      { capability: VAULT_WALLET_STATE_CAPABILITY, sourceRuntime: "shared-worker", reason: "供应商会话所属身份" },
    ]),
  }],
  setup(ctx: PluginContext) {
    const coordinator = ctx.capability(SAT_COORDINATOR_CLIENT_BINDING_CAPABILITY).bind(ctx.consumer, ctx.scope) as SatCoordinatorControl | undefined;
    if (!coordinator) throw new Error("Sat Coordinator control is unavailable");
    ctx.provide(SAT_COORDINATOR_CONTROL_CAPABILITY, coordinator);
    const stopNetwork = installWindowP2pExecutor(coordinator, "sat-subscription", new SatWindowP2pLane());
    ctx.onDispose(stopNetwork);
    const admin = createSatWorkerAdminService(coordinator);
    ctx.extension.registerSettingsReset?.(async () => {
      const snapshot = await admin.getSettingsSnapshot();
      for (const supplier of snapshot.suppliers) {
        if (!isDefaultSatSupplierId(supplier.supplierId)) await admin.deleteSupplier(supplier.supplierId);
      }
    });
    ctx.provide(SAT_SUBSCRIPTION_SERVICE_CAPABILITY, admin);
    const channelRuntimeFactory: ChannelRuntimeFactory = {
      forPlugin: (pluginId) => createSatWorkerChannelRuntime(coordinator, { kind: "plugin", pluginId }),
      forSystem: (systemId) => createSatWorkerChannelRuntime(coordinator, { kind: "system", systemId })
    };
    ctx.provide(CHANNEL_RUNTIME_CAPABILITY, channelRuntimeFactory);

    const resources = ctx.capability(RESOURCE_REGISTRY_CAPABILITY);
    const emptySettingsSnapshot = (): SatSubscriptionSettingsSnapshot => ({
      ownerPublicKeyHex: null,
      supplierGeneration: 1,
      suppliers: [],
      ownerSettings: null,
      supplierViews: []
    });
    resources.register<SatSubscriptionSettingsSnapshot, readonly string[]>({
      id: "sat-subscription.settings",
      scope: "active-key",
      key: (_args, context) => [
        "sat-subscription.settings",
        context.activePublicKeyHex ?? "none"
      ],
      load: async (_args, context) => {
        if (!context.activePublicKeyHex) return emptySettingsSnapshot();
        const service = context.optionalCapability(SAT_SUBSCRIPTION_SERVICE_CAPABILITY);
        if (!service) throw new Error("SatSubscription admin service is unavailable");
        return service.getSettingsSnapshot();
      },
      subscribe: (_args, _context, invalidate) => coordinator.subscribeTopic("sat.events", invalidate),
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      invalidation: "immediate"
    });


    const status = ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope);
    const reader = ctx.capability(OWNED_RESOURCE_ACCESS_CAPABILITY).bind(ctx.consumer, ctx.scope);
    status.view.register({
      id: "sat-subscription.reconnect",
      kind: "header",
      slot: "topbar",
      order: 890,
      label: { key: "sat.settings.connection.reconnectBroadcast", fallback: "Reconnect broadcast" },
      render: () => createElement(SatResourceProvider, { reader, children: createElement(SatReconnectHeader, { service: admin }) }),
    });
    const statusId = "sat-subscription.system-status";
    status.view.register({
      id: statusId,
      path: SAT_SUBSCRIPTION_ROUTE_PATH,
      label: { key: "sat.settings.title", fallback: "SatSubscription" },
      kind: "settings-block",
      render: () => createElement(SatResourceProvider, { reader, children: createElement(SatSubscriptionStatusBlock) }),
      order: 25
    });

  }
} satisfies PluginManifest & { setup: PluginSetup };

const { setup: satSubscriptionSetup, ...satSubscriptionPlugin } = satSubscriptionPluginDefinition;
export { satSubscriptionSetup, satSubscriptionPlugin };
