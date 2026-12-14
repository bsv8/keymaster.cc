import { useEffect, useRef, useState } from "react";
import { Globe, Check } from "lucide-react";
import { Button } from "./Button.js";
import type { I18nService } from "@keymaster/contracts";
import type { SupportedLanguage } from "@keymaster/contracts";

const SUPPORTED: SupportedLanguage[] = ["en", "zh-CN"];

export function LanguageSwitch({ i18n }: { i18n: Pick<I18nService, "t" | "language" | "setLanguage"> }) {
  const { t, language, setLanguage } = i18n;
  // 触发 languageChanged 重渲染：切换后按钮 label / 当前高亮项立即更新。
  const currentLang = language();

  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // 点击外部 / Esc 关闭下拉。
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (!rootRef.current) return;
      if (!rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const labels: Record<SupportedLanguage, string> = {
    en: t("common.locale.en", { defaultValue: "English" }),
    "zh-CN": t("common.locale.zh-CN", { defaultValue: "简体中文" })
  };
  const current = labels[currentLang];

  async function pick(v: SupportedLanguage) {
    setOpen(false);
    await setLanguage(v);
  }

  return (
    <div className="language-switch" ref={rootRef}>
      <Button
        variant="ghost"
        className={`language-switch__button ${open ? "is-open" : ""}`}
        iconLeft={<Globe size={16} />}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("shell.topbar.language.label", { defaultValue: "切换语言" })}
        title={t("shell.topbar.language.label", { defaultValue: "切换语言" })}
      >
        {current}
      </Button>
      {open ? (
        <div className="language-switch__panel" role="menu">
          {SUPPORTED.map((code) => {
            const active = code === currentLang;
            return (
              <button
                key={code}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`language-switch__item ${active ? "is-active" : ""}`}
                onClick={() => {
                  void pick(code);
                }}
              >
                <Globe size={14} className="language-switch__item-icon" />
                <span className="language-switch__item-label">{labels[code]}</span>
                {active ? <Check size={14} className="language-switch__item-mark" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
