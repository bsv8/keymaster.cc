import { useEffect, useState } from "react";
import { Button, PageHeader } from "@keymaster/ui";
import { getDevLogTargetInfo, onDevLogTargetChange, type DevLogTargetInfo } from "@keymaster/contracts";
import { usePluginI18n } from "@keymaster/runtime";

/** 开发版调试页：只呈现本窗口的 Dev Log ID 与连接状态，不在页面内执行代码。 */
export function DebugSettingsPage() {
  const { t } = usePluginI18n();
  const [info, setInfo] = useState<DevLogTargetInfo>(() => getDevLogTargetInfo());
  const [copied, setCopied] = useState(false);
  useEffect(() => onDevLogTargetChange(setInfo), []);
  const copy = async () => {
    if (!info.devLogId) return;
    try {
      await navigator.clipboard.writeText(info.devLogId);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="debug-settings-page">
      <PageHeader
        title={t("settings.debug.title", { defaultValue: "Debug" })}
        description={t("settings.debug.description", { defaultValue: "Locate this window from the local km-log CLI for development debugging." })}
      />
      <div className="debug-settings-page__row">
        <span>{t("settings.debug.devLogId", { defaultValue: "Dev Log ID" })}</span>
        <code>{info.devLogId ?? "…"}</code>
        <Button variant="ghost" onClick={() => void copy()} disabled={!info.devLogId}>
          {t("settings.debug.copy", { defaultValue: "Copy ID" })}
        </Button>
        {copied && <span role="status">{t("settings.debug.copied", { defaultValue: "Copied" })}</span>}
      </div>
      <div className="debug-settings-page__row">
        <span>{t("settings.debug.connection", { defaultValue: "Connection" })}</span>
        <span role="status">{info.connected
          ? t("settings.debug.connected", { defaultValue: "Connected" })
          : t("settings.debug.disconnected", { defaultValue: "Not connected" })}
        </span>
      </div>
      <p className="debug-settings-page__hint">
        {t("settings.debug.hint", { defaultValue: "In a configured local km-log, run `km-log targets` to list this window and its workers, then `km-log eval --target <Dev Log ID> --code '...'`." })}
      </p>
    </div>
  );
}
