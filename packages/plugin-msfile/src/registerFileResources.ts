import {
  MSFILE_READ_CONCURRENCY_RECOMMENDED, RESOURCE_REGISTRY_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY,
  type MsFileFileService, type PluginContext,
} from "@keymaster/contracts";
import { registerMsFileMediaResource } from "./msfileMediaResource.js";
import { msfileErrorMessage } from "./msfileErrors.js";

export function registerFileResources(ctx: PluginContext, service: MsFileFileService, domain: "msfile" | "bitfs") {
  const resources_ = ctx.capability(RESOURCE_REGISTRY_CAPABILITY);
  const walletStateForUi = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
  resources_.register({ id: `${domain}.ui.vault-status`, scope: "global", key: () => [`${domain}.ui.vault-status`],
    load: async () => walletStateForUi.snapshot().status, subscribe: (_args, _context, invalidate) => walletStateForUi.subscribe(invalidate), invalidation: "immediate" });
  registerMsFileMediaResource(resources_, service, `${domain}.media.session`);
  const resourceId = `${domain}.status`;
  resources_.register<
    {
      status: import("@keymaster/contracts").MsFileServiceStatus;
      globalSettings: import("@keymaster/contracts").MsFileGlobalPriceSettings | null;
      supplierGeneration: number;
      mediaBlockReadConcurrency: number;
      globalSeedReadConcurrency: number;
      globalBlockReadConcurrency: number;
      globalStatConcurrency: number;
      approvals: import("@keymaster/contracts").MsFilePendingApprovalView[];
      error?: { code: string; message: string };
    },
    readonly string[]
  >({
    id: resourceId,
    scope: "global",
    key: () => [resourceId],
    load: async () => {
      let globalSettings: import("@keymaster/contracts").MsFileGlobalPriceSettings | null = null;
      let supplierGeneration = 0;
      let mediaBlockReadConcurrency = MSFILE_READ_CONCURRENCY_RECOMMENDED.mediaBlockReadConcurrency;
      let globalSeedReadConcurrency = MSFILE_READ_CONCURRENCY_RECOMMENDED.globalSeedReadConcurrency;
      let globalBlockReadConcurrency = MSFILE_READ_CONCURRENCY_RECOMMENDED.globalBlockReadConcurrency;
      let globalStatConcurrency = MSFILE_READ_CONCURRENCY_RECOMMENDED.globalStatConcurrency;
      let error: { code: string; message: string } | undefined;
      try {
        const snapshot = await service.getSettingsSnapshot();
        globalSettings = snapshot.globalSettings;
        supplierGeneration = snapshot.supplierGeneration;
        mediaBlockReadConcurrency = snapshot.mediaBlockReadConcurrency;
        globalSeedReadConcurrency = snapshot.globalSeedReadConcurrency;
        globalBlockReadConcurrency = snapshot.globalBlockReadConcurrency;
        globalStatConcurrency = snapshot.globalStatConcurrency;
      } catch (cause) {
        // 仍按 null 阻止继续读取，但保留具体原因，不能让存储或恢复异常
        // 在资源边界变成只有 unavailable 的空快照。
        const code = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
          ? cause.code : "msfile_unavailable";
        error = { code, message: msfileErrorMessage(cause, code) };
      }
      return {
        status: service.status(),
        globalSettings,
        supplierGeneration,
        mediaBlockReadConcurrency,
        globalSeedReadConcurrency,
        globalBlockReadConcurrency,
        globalStatConcurrency,
        approvals: service.listPendingApprovals(),
        ...(error ? { error } : {}),
      };
    },
    subscribe: (_args, _context, invalidate) => service.subscribe(invalidate),
    invalidation: "immediate"
  });

  // active-key 资源只携带生命周期标识，不携带文件、Seed 或 Block 字节。
  // Resource Store 会在 active key 切换时销毁旧记录并取消其加载。
  const lifecycleResourceId = domain === "msfile" ? "msfile.home.lifecycle" : "bitfs.lifecycle";
  resources_.register<
    import("@keymaster/contracts").VaultLifecycleSnapshot,
    readonly string[]
  >({
    id: lifecycleResourceId,
    scope: "active-key",
    key: (_args, context) => [lifecycleResourceId, context.activePublicKeyHex ?? "none"],
    load: async (_args, context) => {
      const walletState = walletStateForUi;
      return walletState.snapshot();
    },
    subscribe: (_args, context, invalidate) => {
      const walletState = walletStateForUi;
      return walletState.subscribe(() => invalidate());
    },
    invalidation: "immediate"
  });

}
