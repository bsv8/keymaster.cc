import { ShieldCheck } from "lucide-react";
import { usePluginI18n } from "@keymaster/runtime";
import { BRAND_WORDMARK, BrandIcon, LanguageSwitch } from "@keymaster/ui";

export interface OnboardingHeaderProps {
  /**
   * 当处于窄屏时，安全提示文案可以折叠隐藏（避免拥挤）。
   * 默认始终显示。
   */
  hideSecurityNote?: boolean;
}

export function OnboardingHeader({ hideSecurityNote = false }: OnboardingHeaderProps) {
  const i18n = usePluginI18n();
  const { t } = i18n;
  // 触发 languageChanged 重渲染。

  return (
    <header className="onboarding-header" role="banner">
      <div className="onboarding-header__row">
        <div className="onboarding-header__brand">
          <BrandIcon className="onboarding-header__brand-icon" />
          <div className="onboarding-header__brand-copy">
            <span className="onboarding-header__brand-mark">{BRAND_WORDMARK}</span>
            <span className="onboarding-header__brand-subtitle">
              {t("shell.onboarding.brandSubtitle", { defaultValue: "Local key vault" })}
            </span>
          </div>
        </div>
        <div className="onboarding-header__actions">
          <LanguageSwitch i18n={i18n} />
        </div>
      </div>
      {hideSecurityNote ? null : (
        <p className="onboarding-header__note" aria-live="polite">
          <ShieldCheck size={14} aria-hidden="true" />
          <span>
            {t("shell.onboarding.securityNote", {
              defaultValue:
                "Your keys never leave the browser. The password is never uploaded."
            })}
          </span>
        </p>
      )}
    </header>
  );
}
