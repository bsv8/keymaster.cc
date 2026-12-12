import { usePluginI18n } from "@keymaster/runtime";
import { useState } from "react";
import { usePluginCapability, useHasPluginCapability } from "webloom-framework/react";
import { useResourceViewSelector } from "@keymaster/runtime";
import { MSFILE_SERVICE_CAPABILITY, formatShortPublicKey, type ConnectAuthSnapshot, type ConnectService, type MsFileApprovalDecision, type MsFilePendingApprovalView } from "@keymaster/contracts";
import { useConnectResources } from "./ConnectResourceContext.js";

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

/** MSFile 的价格约束继续使用业务自身的 once/always 上限，不恢复钱包内部付款审批。 */
export function MsFileApprovalSection({ t, approvalId }: { t: Translate; approvalId?: string }) {
  const available = useHasPluginCapability(MSFILE_SERVICE_CAPABILITY);
  return available ? <MsFileApproval t={t} approvalId={approvalId} /> : null;
}
function MsFileApproval({ t, approvalId }: { t: Translate; approvalId?: string }) {
  const service = usePluginCapability(MSFILE_SERVICE_CAPABILITY);
  const status = useResourceViewSelector<{ approvals: MsFilePendingApprovalView[] }, { approvals: MsFilePendingApprovalView[] }>(useConnectResources(), "connect.msfile-approvals", [], snapshot => snapshot.data ?? { approvals: service.listPendingApprovals() }, (a, b) => JSON.stringify(a.approvals) === JSON.stringify(b.approvals));
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const approvals = status.approvals.filter(value => !approvalId || value.approvalId === approvalId);
  async function decide(id: string, decision: MsFileApprovalDecision) {
    if (busy) return;
    setBusy(true); setError(undefined);
    try { await service.resolveApproval(id, decision); setAmounts(previous => { const next = { ...previous }; delete next[id]; return next; }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Price approval failed"); }
    finally { setBusy(false); }
  }
  return <div className="protocol-popup__msfile-approvals" role="group" aria-label={t("msfile.approvals.title", { defaultValue: "Price increase requested" })}>{approvals.map(value => <section key={value.approvalId} className="protocol-msfile-approval-card">
    <dl><dt>App</dt><dd>{value.appName} ({value.appId})</dd><dt>Kind</dt><dd>{value.kind}</dd><dt>Current cap</dt><dd>{value.effectiveMaxPriceSatoshis}</dd><dt>Hash</dt><dd><code>{value.contentHashHint}…</code></dd></dl>
    {error ? <p role="alert">{error}</p> : null}
    <input type="text" inputMode="numeric" aria-label={t("msfile.approvals.newLimit")} placeholder={t("msfile.approvals.newLimit", { defaultValue: "New maximum price (satoshis)" })} value={amounts[value.approvalId] ?? ""} onChange={event => setAmounts(previous => ({ ...previous, [value.approvalId]: event.target.value.replace(/[^0-9]/g, "") }))} />
    <div className="protocol-msfile-approval-actions"><button type="button" disabled={busy} onClick={() => void decide(value.approvalId, { action: "reject" })}>{t("connect.confirm.reject", { defaultValue: "拒绝" })}</button>
      {(["once", "always"] as const).map(scope => <button type="button" key={scope} disabled={busy || !amounts[value.approvalId]} onClick={() => void decide(value.approvalId, { action: "allow", scope, newMaxPriceSatoshis: amounts[value.approvalId]! })}>{t(scope === "once" ? "msfile.approvals.allowOnce" : "msfile.approvals.allowAlways", { defaultValue: scope === "once" ? "Allow once" : "Always allow up to this amount" })}</button>)}</div>
  </section>)}</div>;
}
