import type { WalletCoordinatorControl, WalletLifecycleService } from "@keymaster/contracts";
export type WalletMutationControl = Exclude<WalletCoordinatorControl, { type: "status" | "summary" | "cold-start" | "initialize" }>;
export interface WalletControlDependencies {
  lifecycle: WalletLifecycleService;
  reset(): void;
  /** 退出提交后由宿主同步未初始化投影（清空存储公钥与活动身份并广播退出）。 */
  exit(): void;
}

/** Vault owns wallet control dispatch; the host commits session and root projections. */
export async function executeWalletControl(control: WalletMutationControl, deps: WalletControlDependencies): Promise<unknown> {
  switch (control.type) {
    case "rename-key":
      await deps.lifecycle.rename(control.label);
      return { label: control.label };
    case "export-key-hold":
      return { bytes: await deps.lifecycle.exportKeyHold(control.recovery), keyHoldFormat: "keyhold" as const };
    case "exit-wallet": {
      // 宿主已在同一生命周期锁内密封入口、终止当前运行并排空写入；这里只条件
      // 删除当前 Key 与绑定，业务存储按网络与公钥保留，不写清理意图。
      await deps.lifecycle.exitWallet();
      deps.exit();
      return { exited: true as const };
    }
    case "reset-wallet": {
      // 两种清理都在生命周期内完成意图持久化与逐库删除/重建；成功后都丢弃
      // 本地绑定并由物理 Worker 退出接管，差别只在清理意图的 action。
      const result = await deps.lifecycle.resetWallet(control);
      deps.reset();
      return result;
    }
  }
}
