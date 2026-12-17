// src/App.tsx
// 根组件只按真实启动/钱包状态渲染完整钱包，不设置独立协议页入口。
// 外部 App 打开钱包时也先完成正常创建/导入/解锁；连接由 Protocol 宿主接管，
// 不从 URL 开启旁路授权或第二套钱包界面。

import { Children, useRef } from "react";
import type { ApplicationBootstrapSnapshot, ApplicationBootstrapStatus, VaultService, VaultStatus } from "@keymaster/contracts";
import {
  VAULT_ENTRY_CAPABILITY,
  APPLICATION_BOOTSTRAP_READY_CAPABILITY,
  APPLICATION_BOOTSTRAP_RESOURCE_ID,
  VAULT_WALLET_STATE_CAPABILITY,
  VAULT_SERVICE_CAPABILITY,
} from "@keymaster/contracts";
import { useHasCapability, useOptionalCapability, useResource } from "webloom-framework/react";
import { useHostVersion, usePluginHost, useRuntimeStatus } from "@keymaster/runtime/assembly";
import { PAGE_UI_RENDERER_CAPABILITY, type PageUiRenderer, type PageFrameSlot } from "@keymaster/contracts";
import { useSyncExternalStore, useCallback, createContext, useContext, type ReactNode } from "react";
import { WalletEntryState } from "./shell/WalletEntryState.js";
import { useStartupText } from "./i18n/startup.js";

const ApplicationPages = createContext<PageUiRenderer | undefined>(undefined);
export function App() {
  const pages = useOptionalCapability(PAGE_UI_RENDERER_CAPABILITY);
  return <ApplicationPages.Provider value={pages}><ApplicationBootstrapApp /></ApplicationPages.Provider>;
}

/**
 * Resource definition 缺失时不渲染 useResource 子树。
 *
 * WebLoom 的 useResource 会通过 ensure() 启动资源；当 Storage bucket
 * 世代切换正在同步回收定义时，直接调用 ensure 会把一个可恢复的短暂窗口
 * 升级成 fatal。把检查放在独立组件层，既保留 Hook 规则，也让启动恢复
 * 页完全绕过应用启动资源。
 */
function ApplicationBootstrapApp() {
  const startupText = useStartupText();
  const host = usePluginHost();
  const bootstrap = useOptionalCapability(APPLICATION_BOOTSTRAP_READY_CAPABILITY);
  const hostVersion = useHostVersion();
  const resourceArgs = [String(hostVersion)] as const;
  const hasBootstrapResource = host.resourceRegistry?.get(APPLICATION_BOOTSTRAP_RESOURCE_ID) !== undefined;

  if (!hasBootstrapResource) {
    return (
      <WalletEntryState error
        title={startupText("resourceUnavailable")}
        message={startupText("resourceRecovering")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }

  return <ApplicationBootstrapResourceApp host={host} hostVersion={hostVersion} bootstrap={bootstrap} />;
}

interface ApplicationBootstrapResourceAppProps {
  host: ReturnType<typeof usePluginHost>;
  hostVersion: number;
  bootstrap: ApplicationBootstrapStatus | undefined;
}

function retryStartup(
  host: ReturnType<typeof usePluginHost>,
  bootstrap: ApplicationBootstrapStatus | undefined,
  resourceArgs: readonly string[]
): void {
  // invalidate() 只触发已有定义的资源重新读取，不会像 ensure() 一样因
  // 定义暂缺而抛错；bootstrap.retry() 则沿用现有装配恢复语义。
  host.resourceStore.invalidate(APPLICATION_BOOTSTRAP_RESOURCE_ID, resourceArgs);
  void bootstrap?.retry().catch(() => undefined);
}

function ApplicationBootstrapResourceApp({ host, hostVersion, bootstrap }: ApplicationBootstrapResourceAppProps) {
  const startupText = useStartupText();
  // Subscribe at the decision owner, not only inside an already-unlocked shell.
  // Local lock presentation precedes async bootstrap/host version changes.
  useRuntimeStatus();
  // 启动资源定义可能在重绑窗口短暂缺席；靠 hasUnlockEntry 记住已挂载的
  // 解锁入口，避免把受控重绑窗口发布成终态错误。
  // Keep the existing unlock form mounted until this Window's business scopes
  // are ready. Worker unlock success alone must not insert a startup screen.
  const hasUnlockEntry = useRef(false);
  const hadReadyWallet = useRef(false);
  const resourceArgs = [String(hostVersion)] as const;
  const snapshot = useResource<ApplicationBootstrapSnapshot>(
    host.resourceStore,
    APPLICATION_BOOTSTRAP_RESOURCE_ID,
    resourceArgs
  );

  const hasVaultService = useHasCapability(VAULT_SERVICE_CAPABILITY);
  const hasVaultWalletState = useHasCapability(VAULT_WALLET_STATE_CAPABILITY);
  const vaultService = useOptionalCapability(VAULT_SERVICE_CAPABILITY);

  // Lock revokes business scopes before bootstrap resources settle. The
  // authoritative locked Vault goes straight to its entry, never through a
  // bootstrap loading page. 损坏恢复由 Vault 入口界面自己呈现。
  if (snapshot.status !== "error" && snapshot.status !== "blocked" && snapshot.data?.phase !== "error"
    && (hadReadyWallet.current || snapshot.data?.storageReady === true)
    && snapshot.data?.storageReady !== false
    && hasVaultWalletState
    && readVaultStatus(vaultService) === "locked") {
    hasUnlockEntry.current = true;
    return <WalletEntry />;
  }

  if (snapshot.status === "error") {
    return (
      <WalletEntryState error
        title={startupText("startupReadFailed")}
        message={snapshot.error?.message ?? startupText("startupReadRetry")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }
  if (snapshot.status === "blocked") {
    return (
      <WalletEntryState error
        title={startupText("startupBlocked")}
        message={startupText("startupBlockedHelp")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }

  // 初次 pending/stale 且没有 data 时，不能把“未知”折算为
  // storageReady=false；只有真实快照 ready 后才允许进入 setup。
  // 后续 pending/stale 若保留旧 data，则继续使用旧决定，避免刷新闪回首次设置。
  const bootstrapSnapshot = snapshot.data;
  if (!bootstrapSnapshot) {
    if (snapshot.status === "pending" || snapshot.status === "stale") {
      // hostVersion changes the resource arguments as plugins register. Its new
      // record has no data yet; preserve only the already mounted unlock entry,
      // never infer that business pages are ready from an older record.
      const currentVault = readVaultStatus(vaultService);
      if (hasUnlockEntry.current
        && hasVaultWalletState && (currentVault === "locked" || currentVault === "unlocked")) {
        return <WalletEntry />;
      }
      return <WalletEntryState />;
    }
    return (
      <WalletEntryState error
        title={startupText("startupEmpty")}
        message={startupText("startupEmptyHelp")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }

  // Resource Store 会把“已有 data 的加载失败”表示为 stale；明确的 error
  // 仍然不应悄悄使用旧决定，避免把一个真实读取错误隐藏成业务页面。
  if (bootstrapSnapshot.phase === "error") {
    return (
      <WalletEntryState error
        title={startupText("assemblyFailed")}
        message={bootstrapSnapshot.error ?? startupText("assemblyRetry")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }

  // 本地钱包尚未就绪（uninitialized）：提供创建或导入入口。损坏/版本过新
  // 由 Vault 入口界面呈现恢复模式（phase 同为 storage-onboarding 时入口
  // 内部以冷启动结论区分），绝不提供创建入口覆盖仍可能可恢复的数据。
  if (bootstrapSnapshot.phase === "storage-onboarding") {
    if (hasVaultService) {
      return <WalletEntry />;
    }
    return <WalletEntryState />;
  }

  if (!bootstrapSnapshot.storageReady) {
    return (
      <WalletEntryState error
        title={startupText("storageInconsistent")}
        message={startupText("storageInconsistentHelp")}
        onRetry={() => retryStartup(host, bootstrap, resourceArgs)}
      />
    );
  }
  const vaultStatus = readVaultStatus(vaultService);
  if (vaultStatus === "booting" || vaultStatus === undefined) return <WalletEntryState />;

  // Vault 与 WalletState 是读取钱包真值和提供创建/解锁入口的前置条件。
  // 缺能力时只能停在占位页：不能把「capability 还没注册」误判成空钱包而
  // 渲染创建入口，那会诱导用户在错误的判断上覆盖数据。
  if (!bootstrapSnapshot.vaultCapabilityReady || !hasVaultService || !hasVaultWalletState) {
    return <WalletEntryState />;
  }
  // locked 不需要等 vault-selection 之后的业务插件装配：解锁页与创建/导入
  // 入口都只依赖第一阶段就已经注册的 Vault 能力。
  if (vaultStatus === "locked") {
    hasUnlockEntry.current = true;
    return <WalletEntry />;
  }
  if (vaultStatus === "uninitialized") {
    hasUnlockEntry.current = false;
    return <WalletEntry />;
  }

  const applicationReady = bootstrapSnapshot.phase === "connect-apps-ready"
    && bootstrapSnapshot.storageReady
    && bootstrapSnapshot.vaultCapabilityReady
    && bootstrapSnapshot.vaultSelectionReady
    && bootstrapSnapshot.hasUnlockedActiveKey
    && bootstrapSnapshot.ownerAppsReady
    && bootstrapSnapshot.connectAppsReady
    && hasVaultService
    && hasVaultWalletState;
  if (!applicationReady && hasUnlockEntry.current) {
    return <WalletEntry />;
  }
  if (!bootstrapSnapshot.vaultSelectionReady) return <WalletEntryState message={startupText("preparingIdentity")} />;
  if (!applicationReady) return <WalletEntryState message={startupText("preparingServices")} />;
  hasUnlockEntry.current = false;
  hadReadyWallet.current = true;
  return <UnlockedApp />;
}

function readVaultStatus(vaultService: VaultService | undefined): VaultStatus | undefined {
  if (!vaultService) return undefined;
  try {
    return vaultService.status();
  } catch {
    return undefined;
  }
}

function WalletEntry() {
  const vault = useOptionalCapability(VAULT_ENTRY_CAPABILITY);
  return vault ? <>{vault.render()}</> : <WalletEntryState />;
}

function UnlockedApp() {
  return <ApplicationFrame slot="screen-guard">
    <ApplicationFrame slot="ai-onboarding"><ApplicationFrame slot="unlocked-shell" /></ApplicationFrame>
  </ApplicationFrame>;
}

/** Trusted app selects a registered entry; Page retains every executable closure. */
function ApplicationFrame({ slot, children }: { slot: PageFrameSlot; children?: ReactNode }) {
  const pages = useContext(ApplicationPages);
  const subscribe = useCallback((listener: () => void) => pages?.subscribe(listener) ?? (() => {}), [pages]);
  const snapshot = useCallback(() => pages?.revision() ?? 0, [pages]);
  useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!pages) return <WalletEntryState />;
  const frames = pages.renderFrame(slot, children);
  // AI is optional product UI; disabling it must not hide the entire wallet.
  return <>{slot === "ai-onboarding" && Children.count(frames) === 0 ? children : frames}</>;
}
