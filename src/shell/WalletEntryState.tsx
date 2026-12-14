import { useStartupText } from "../i18n/startup.js";
import { type ReactNode } from "react";

/** Unknown is not an empty wallet. Show state inside the normal entry panel,
 * without exposing create/import/unlock controls before identity is known. */
export function WalletEntryState({ title = "Keymaster", message, error = false, onRetry }: {
  title?: string; message?: ReactNode; error?: boolean; onRetry?: () => void;
}) {
  const startupText = useStartupText();
  const content = <div className="wallet-entry-state" aria-busy={!error} role={error ? "alert" : undefined}>
    <h1>{title}</h1>
    <p role={error ? undefined : "status"} aria-live="polite">{message ?? startupText("readingWallet")}</p>
    {onRetry && <button type="button" className="ui-button" onClick={onRetry}>{startupText("retry")}</button>}
  </div>;
  return <div className="onboarding-shell"><main className="onboarding-shell__main"><div className="onboarding-shell__panel onboarding-shell__panel--narrow">{content}</div></main></div>;
}
