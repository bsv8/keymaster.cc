import type { ReactNode } from "react";
import { OnboardingHeader } from "./OnboardingHeader.js";
import { SiteFooter } from "./SiteFooter.js";

export interface OnboardingShellProps {
  children: ReactNode;
  /**
   * 内容宽度档位：
   *   - `narrow`（默认 480px）：新建钱包 / 解锁 / 单一表单。
   *   - `wide`（720px）：welcome 双卡片。
   *   - `wizard`（640px）：首启导入向导，承载 step progress。
   */
  width?: "narrow" | "wide" | "wizard";
  /**
   * 在窄屏 / 简单模式下隐藏安全提示（让 header 更紧凑）。
   * 默认 `false`——首启阶段用户更看重"安全心智"，应保持可见。
   */
  hideHeaderSecurityNote?: boolean;
}

export function OnboardingShell({
  children,
  width = "narrow",
  hideHeaderSecurityNote = false
}: OnboardingShellProps) {
  return (
    <div className="onboarding-shell">
      <OnboardingHeader hideSecurityNote={hideHeaderSecurityNote} />
      <main className="onboarding-shell__main">
        <div className={`onboarding-shell__panel onboarding-shell__panel--${width}`}>
          {children}
        </div>
      </main>
      <SiteFooter variant="onboarding" />
    </div>
  );
}
