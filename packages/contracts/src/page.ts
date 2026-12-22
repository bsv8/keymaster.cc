// page 只公开注册和渲染入口，不公开贡献方组件、consumer 或私有服务列表。
import { defineCapability, definePort, type PublicPort, type PluginConsumer, type LifecycleScope } from "webloom-framework";
import type { ScopedRegistryView } from "webloom-framework/advanced";
import type { ReactNode } from "react";
import type { I18nText } from "./i18n.js";

export interface PageUiLocation {
  readonly path: string;
  readonly children?: ReactNode;
  readonly width?: "narrow" | "wide" | "wizard";
  readonly params: Readonly<Record<string, string>>;
}
interface PageUiCommon extends PublicPort<PageUiLocation> { order?: number; label: I18nText; render(location: PageUiLocation): ReactNode }
export type PageUiContribution = PageUiCommon & (
  | { kind: "page"; path: string; settingsPlacement?: "after" | "embedded" }
  | { kind: "settings-block"; path: string }
  | { kind: "frame"; slot: PageFrameSlot }
  | { kind: "home"; slot: "main" | "aside"; space?: { id: string; label: I18nText; order: number }; visibleWhen?: (context: { unlocked: boolean }) => boolean }
  | { kind: "header"; slot: "topbar" | "above-header" | "topbar-end" }
);
type ViewTarget<T> = T extends PageUiContribution ? Omit<T, keyof PageUiCommon | "visibleWhen" | "space"> : never;

/** 对外路由和插槽只声明一次。渲染函数、可见性和组件状态留在实现层。 */
export function definePageView<const T extends ViewTarget<PageUiContribution>>(id: string, target: T) {
  const location = "path" in target ? target.path : target.slot;
  const port = { ...definePort<PageUiLocation>(id, target.kind + " " + location), ...target };
  return Object.freeze<typeof port>(port);
}

export interface PageUiRegistration {
  renderOwned(id: string, location: PageUiLocation): ReactNode;
  register(entry: PageUiContribution): void;
  unregister(id: string): void;
}
export interface PageUiRegistry {
  /** 使用贡献方真实 consumer 与 Scope 创建框架注册视图，归属不接受自报字符串。 */
  bind(consumer: PluginConsumer, scope: LifecycleScope): ScopedRegistryView<PageUiRegistration>;
}
export type PageFrameSlot = "screen-mask-status" | "unlocked-shell" | "screen-guard" | "wallet-recovery" | "wallet-guard" | "uri-action" | "ai-conversations" | "ai-session-list" | "ai-session-actions" | "ai-onboarding";
export type ApplicationOpenMode = "iframe" | "popup";
export interface ApplicationView {
  readonly mode: ApplicationOpenMode;
  readonly id: string;
  readonly title: string;
  readonly origin: string;
  readonly source: Window;
  readonly closed: boolean;
  navigate(url: string): void;
  focus(): void;
  close(): void;
}
/** 承载页初始化消息（与 SDK sandboxCarrierInitMessage 形状一致）。 */
export interface SandboxCarrierInit {
  type: "sandbox-carrier-init";
  instanceId: string;
  cfg: {
    token: string;
    generation: string;
    entrySeedHashHex: string;
    expected: { seedHashHex: string; mime: string; size: number }[];
  };
  loaderDocument: string;
}
export interface WorkspaceResultView {
  readonly id: string;
  readonly title: string;
  render(): ReactNode;
  close(): void;
}
export interface PageUiRenderer {
  openResult(input: { id: string; title: string; render(): ReactNode; onClose(): void }): WorkspaceResultView;
  resultViews(): readonly WorkspaceResultView[];
  activeResult(): string | null;
  selectResult(id: string | null): void;
  openApplication(input: { id: string; title: string; origin: string; mode: ApplicationOpenMode; onClose(): void }): ApplicationView;
  /**
   * Files 沙箱视图：不透明来源 iframe（sandbox 仅 allow-scripts），内容由
   * deliverSandboxDocument 设置的受控引导 srcdoc 提供；origin 为逻辑
   * 受众 `keymaster-app:<appPublicKeyHex>`，不是浏览器 origin。
   */
  openSandboxApplication(input: { id: string; title: string; aud: string; onClose(): void }): ApplicationView & { deliverSandboxDocument(init: SandboxCarrierInit): void };
  applicationViews(): readonly ApplicationView[];
  activeApplication(): string | null;
  selectApplication(id: string | null): void;
  attachApplicationOutlet(element: HTMLElement | null): void;
  /** 精确路径优先，其次按静态段优先匹配 :param 路径。 */
  hasPage(path: string): boolean;
  hasSettings(path: string): boolean;
  revision(): number;
  renderPage(path: string): ReactNode;
  renderSettings(path: string): ReactNode;
  renderFrame(slot: PageFrameSlot, children?: ReactNode, width?: "narrow" | "wide" | "wizard"): ReactNode;
  renderHome(slot: "main" | "aside", unlocked: boolean): ReactNode;
  renderHeader(slot: "topbar" | "above-header" | "topbar-end"): ReactNode;
  subscribe(listener: () => void): () => void;
}
export const PAGE_UI_REGISTRY_CAPABILITY = defineCapability<PageUiRegistry>({ kind: "local", id: "page.ui.registry", version: "1" });
export const PAGE_UI_RENDERER_CAPABILITY = defineCapability<PageUiRenderer>({ kind: "local", id: "page.ui.renderer", version: "1" });

/** 钱包入口和恢复守卫先于解锁后的 Page 注册。各自的 UI 绑定贡献插件实例。 */
export const VAULT_ENTRY_CAPABILITY = defineCapability<{ render(): ReactNode }>({ kind: "local", id: "vault.entry", version: "1" });
export const STORAGE_GUARD_CAPABILITY = defineCapability<{ render(children: ReactNode): ReactNode }>({ kind: "local", id: "storage.guard", version: "1" });
