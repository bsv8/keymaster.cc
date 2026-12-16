import { usePluginI18n } from "@keymaster/runtime";
import { useState } from "react";
import { formatShortPublicKey, type ConnectAuthSnapshot, type ConnectService } from "@keymaster/contracts";

type Translate = (key: string, values?: { defaultValue?: string }) => string;

/** 登录认证属于当前条目对应的外部申请。 */
export function ApplicationAuthentication({ service, auth, t }: { service: ConnectService; auth: ConnectAuthSnapshot; t: Translate }) {
  const { t: translate } = usePluginI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const wallet = auth.login?.wallet;
  return <section className="protocol-auth__panel">
    <p>{translate("connect.approval.connectionOnly")}</p>
    {wallet ? <p>{wallet.label} · <code>{formatShortPublicKey(wallet.publicKeyHex)}</code></p> : <p>{t("connect.approval.identityNotReady")}</p>}
    <form className="protocol-auth__form" onSubmit={async event => {
      event.preventDefault();
      if (busy || !wallet || !auth.canSubmit || !auth.recordId) return;
      setBusy(true); setError(undefined);
      try {
        await service.confirmConnectLogin(auth.recordId);
      } catch (cause) { setError(cause instanceof Error ? cause.message : "Authentication failed"); }
      finally { setBusy(false); }
    }}>
      {error ? <p role="alert">{error}</p> : null}
      <div className="protocol-popup__actions"><button type="button" disabled={busy} onClick={async () => { try { await service.rejectConnectRequest(auth.recordId!); } catch { setError("Request rejection could not be saved"); } }}>{t("connect.connect.cancel", { defaultValue: "取消" })}</button>
        <button type="submit" disabled={busy || auth.submitted || !auth.canSubmit || !wallet}>{t("connect.connect.login.confirm", { defaultValue: "确认连接" })}</button></div>
    </form>
  </section>;
}
