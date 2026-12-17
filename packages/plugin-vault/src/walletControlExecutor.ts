import type { WalletCoordinatorControl, WalletLifecycleService } from "@keymaster/contracts";
export type WalletMutationControl = Exclude<WalletCoordinatorControl, { type: "status" | "summary" | "cold-start" | "initialize" }>;
export interface WalletControlDependencies {
  lifecycle: WalletLifecycleService;
  reset(): void;
}

/** Vault owns wallet control dispatch; the host commits session and root projections. */
export async function executeWalletControl(control: WalletMutationControl, deps: WalletControlDependencies): Promise<unknown> {
  switch (control.type) {
    case "rename-key":
      await deps.lifecycle.rename(control.label);
      return { label: control.label };
    case "export-key-hold":
      return { bytes: await deps.lifecycle.exportKeyHold(control.recovery), keyHoldFormat: "keyhold" as const };
    case "reset-wallet": {
      // 两种清理都在生命周期内完成意图持久化与逐库删除/重建；成功后都丢弃
      // 本地绑定并由物理 Worker 退出接管，差别只在清理意图的 action。
      const result = await deps.lifecycle.resetWallet(control);
      deps.reset();
      return result;
    }
  }
}
