import { useSatResources } from "./SatResourceContext.js";
// SatSubscription 广播网关页。
//
// 本页只操作 trusted admin service；不读取私钥、Channel 明文或完整 Wire。
// 连接/订阅失败保留服务端最后状态，订阅恢复由 Coordinator 管理。

import { useCallback, useState } from "react";
import type {
  SatOwnerSupplierSettingsV1,
  SatSubscriptionAdminService,
  SatSubscriptionSettingsSnapshot,
  SatSupplierConfigV1,
} from "@keymaster/contracts";
import { SAT_SUBSCRIPTION_SERVICE_CAPABILITY } from "@keymaster/contracts";
import { useOptionalPluginCapability } from "webloom-framework/react";
import { usePluginI18n, useOptionalResourceSelector } from "@keymaster/runtime";
import { Button, Modal } from "@keymaster/ui";
import { SAT_DEFAULT_SUPPLIER_ID } from "./defaults.js";
import { normalizeSupplierConfig } from "./satValidation.js";

function emptyDraft(): SatSupplierConfigV1 {
  return { supplierId: "", name: "", supplierPublicKeyHex: "", multiaddrs: [""], enabled: true };
}

/** 把 transport/SSP 的稳定错误码转换成用户可读的中文。 */
function satErrorMessage(cause: unknown): string {
  const code = cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
    ? (cause as { code: string }).code
    : "";
  const labels: Record<string, string> = {
    locked: "钱包已锁定",
    unavailable: "Sat 服务暂不可用",
    connect: "无法连接供应商",
    identity: "供应商身份校验失败",
    protocol: "协议响应无效",
    rejected: "供应商拒绝请求",
    unknown_result: "请求结果未知，请先核对当前状态再重试",
    validation: "输入参数无效",
    conflict: "配置或请求已发生冲突",
    config: "供应商配置无效"
  };
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "操作失败";
  return labels[code] ? `${labels[code]}：${detail}` : `SatSubscription 操作失败：${detail}`;
}

export function SatReconnectHeader({ service }: { service: SatSubscriptionAdminService }) {
  const { t } = usePluginI18n();
  const resources = useSatResources();
  const waiting = useOptionalResourceSelector<SatSubscriptionSettingsSnapshot, string[]>(
    resources, "sat-subscription.settings", [],
    resource => resource.data?.supplierViews
      .filter(view => view.connectionState === "awaiting-manual")
      .map(view => view.supplierId) ?? [], []
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!waiting.length && !busy) return null;

  async function reconnect() {
    setBusy(true);
    setFailed(false);
    try {
      const results = await Promise.allSettled(waiting.map(id => service.reconnectManually(id)));
      setFailed(results.some(result => result.status === "rejected"));
    } finally {
      setBusy(false);
    }
  }

  return <div className="sat-reconnect-header">
    <Button size="sm" className="sat-reconnect-header__button" disabled={busy} onClick={() => void reconnect()}>
      {t("sat.settings.connection.reconnectBroadcast", { defaultValue: "重新连接广播" })}
    </Button>
    {failed && <span role="status">{t("sat.settings.connection.reconnectFailed", { defaultValue: "广播连接请求失败，请重试" })}</span>}
  </div>;
}

/** 连接状态 → 红绿灯中文说明（字段中文解释，不要靠英文猜）。 */
function connectionStateLabel(state: string, tr: (key: string, fallback: string) => string): string {
  switch (state) {
    case "online":
      return tr("sat.settings.connectionState.online", "已连接（绿灯）");
    case "degraded":
      return tr("sat.settings.connectionState.degraded", "已降级（黄灯）");
    case "connecting":
      return tr("sat.settings.connectionState.connecting", "连接中（黄灯）");
    case "disabled":
      return tr("sat.settings.connectionState.disabled", "已停用（灰灯）");
    case "awaiting-manual":
      return tr("sat.settings.connectionState.awaiting-manual", "等待手动连接");
    case "disconnected":
    default:
      return tr("sat.settings.connectionState.disconnected", "未连接（红灯）");
  }
}

/**
 * 红绿灯无障碍说明必须恒含中文（AGENTS：字段要有中文说明），与当前
 * 界面语言无关；e2e 只认 data-state + 该中文，避免英文环境误判。
 */
function connectionLightChinese(state: string): string {
  switch (state) {
    case "online": return "已连接";
    case "degraded": return "已降级";
    case "connecting": return "连接中";
    case "disabled": return "已停用";
    case "awaiting-manual": return "等待手动连接";
    case "disconnected":
    default: return "未连接";
  }
}

export function SatSubscriptionSettings() {
  const { t } = usePluginI18n();
  // owner 作用域 capability 会在锁定时撤销；设置区可能正好挂载在系统设置
  // 页面上，必须按"暂不可用"渲染而不是抛错。
  const service = useOptionalPluginCapability(SAT_SUBSCRIPTION_SERVICE_CAPABILITY);
  if (!service) {
    return (
      <p className="sat-subscription-settings__unavailable">
        {t("sat.settings.unavailable", { defaultValue: "钱包已锁定或 SatSubscription 服务暂不可用；解锁后可继续配置。" })}
      </p>
    );
  }
  return <SatSubscriptionSettingsInner service={service} />;
}

function SatSubscriptionSettingsInner({ service }: { service: SatSubscriptionAdminService }) {
  const { t } = usePluginI18n();
  const tr = (key: string, fallback: string) => t(key, { defaultValue: fallback });
  const resources = useSatResources();
  // 锁定时资源定义会被注销，选择器必须能降级为 null 而不是抛错。
  const snapshot = useOptionalResourceSelector<
    SatSubscriptionSettingsSnapshot,
    SatSubscriptionSettingsSnapshot | null
  >(
    resources,
    "sat-subscription.settings",
    [],
    (resource) => resource.data ?? null,
    null
  );
  const [draft, setDraft] = useState<SatSupplierConfigV1>(emptyDraft);
  const [supplierEditorOpen, setSupplierEditorOpen] = useState(false);
  const [supplierEditorMode, setSupplierEditorMode] = useState<"create" | "edit">("create");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => {
    resources.invalidate("sat-subscription.settings", []);
  }, [resources]);

  const openSupplierEditor = () => {
    if (busy) return;
    setDraft(emptyDraft());
    setSupplierEditorMode("create");
    setMessage(null);
    setError(null);
    setSupplierEditorOpen(true);
  };

  const closeSupplierEditor = () => {
    if (busy) return;
    setSupplierEditorOpen(false);
    setSupplierEditorMode("create");
    setDraft(emptyDraft());
    setError(null);
  };

  const saveSupplier = async () => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      // Decode user-entered fields here; the trusted admin service uses the result directly.
      const config = normalizeSupplierConfig({ ...draft, multiaddrs: draft.multiaddrs.filter((value) => value.length > 0) });
      await service.upsertSupplier(config);
      setSupplierEditorOpen(false);
      setSupplierEditorMode("create");
      setDraft(emptyDraft());
      setMessage(tr("sat.settings.saved", "供应商配置已保存"));
      await reload();
    } catch (cause) {
      setError(satErrorMessage(cause));
    } finally { setBusy(false); }
  };

  const reconnectManually = async (supplierId: string) => {
    setBusy(true);
    setError(null);
    try {
      await service.reconnectManually(supplierId);
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  const editSupplier = (supplier: SatSupplierConfigV1) => {
    if (busy) return;
    setDraft({ ...supplier, multiaddrs: [...supplier.multiaddrs] });
    setSupplierEditorMode("edit");
    setMessage(null);
    setError(null);
    setSupplierEditorOpen(true);
  };

  const setDefault = async (supplierId: string) => {
    if (!snapshot?.ownerSettings) return;
    setBusy(true);
    try {
      await service.setOwnerSettings({ ...snapshot.ownerSettings, defaultPublishSupplierId: supplierId });
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  const toggleEnabled = async (supplier: SatSupplierConfigV1) => {
    setBusy(true);
    setError(null);
    try {
      await service.upsertSupplier({ ...supplier, multiaddrs: [...supplier.multiaddrs], enabled: !supplier.enabled });
      setMessage(!supplier.enabled ? tr("sat.settings.enabled", "供应商已启用") : tr("sat.settings.disabled", "供应商已停用"));
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  const toggleReceive = async (supplierId: string) => {
    if (!snapshot?.ownerSettings) return;
    const receiving = snapshot.ownerSettings.receiveSupplierIds.includes(supplierId);
    setBusy(true);
    try {
      // 设置页只修改 owner 的接收 Supplier 意图；实际 Supplier/频道三元组
      // 的 Subscribe/Unsubscribe 由 Coordinator 统一对账，避免这里与 Mux
      // 各发一次订阅请求。
      const next: SatOwnerSupplierSettingsV1 = {
        ...snapshot.ownerSettings,
        receiveSupplierIds: receiving
          ? snapshot.ownerSettings.receiveSupplierIds.filter((id) => id !== supplierId)
          : [...new Set([...snapshot.ownerSettings.receiveSupplierIds, supplierId])]
      };
      await service.setOwnerSettings(next);
      setMessage(receiving ? "已关闭接收意图，Coordinator 将继续对账退订" : "已保存接收意图，Coordinator 将继续对账订阅");
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  const refreshSubscriptions = async (supplierId: string) => {
    setBusy(true);
    setError(null);
    try {
      const result = await service.refreshSubscriptions({ supplierId });
      setMessage(tr("sat.settings.subscriptions.refreshed", `已刷新远端订阅（${result.channels.length} 个频道）`));
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  const deleteSupplier = async (supplier: SatSupplierConfigV1) => {
    const confirmed = typeof window === "undefined" || window.confirm(
      tr("sat.settings.deleteConfirm", `确认删除供应商 ${supplier.name || supplier.supplierId}？`)
    );
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await service.deleteSupplier(supplier.supplierId);
      if (draft.supplierId === supplier.supplierId) setDraft(emptyDraft());
      setMessage(tr("sat.settings.deleted", "供应商已删除。"));
      await reload();
    } catch (cause) { setError(satErrorMessage(cause)); }
    finally { setBusy(false); }
  };

  return (
    <section className="sat-subscription-settings">
      {message ? <p role="status">{message}</p> : null}
      {error && !supplierEditorOpen ? <p role="alert">{error}</p> : null}
      <div className="sat-subscription-settings__section-header">
        <h3 className="sat-subscription-settings__section-title">{tr("sat.settings.suppliers", "供应商")}</h3>
        <Button size="sm" onClick={openSupplierEditor} disabled={busy}>
          {tr("sat.settings.add", "新增供应商")}
        </Button>
      </div>
      {snapshot?.suppliers.length ? snapshot.suppliers.map((supplier) => {
        const builtIn = supplier.supplierId === SAT_DEFAULT_SUPPLIER_ID;
        const receiving = snapshot.ownerSettings?.receiveSupplierIds.includes(supplier.supplierId) ?? false;
        const view = snapshot.supplierViews.find((item) => item.supplierId === supplier.supplierId);
        const connectionState = view?.connectionState ?? "disconnected";
        return (
          <div key={supplier.supplierId} className="sat-subscription-settings__supplier" data-supplier-id={supplier.supplierId}>
            <strong>{supplier.name}</strong> <code>{supplier.supplierId}</code>
            <div>{tr("sat.settings.identity", "认证公钥")}: <code>{supplier.supplierPublicKeyHex}</code></div>
            {/* 使用运行时快照的拨号地址，确保显示的网关跟随当前身份网络。 */}
            <div className="sat-subscription-settings__server-uris">
              <span>{tr("sat.settings.serverUri", "服务器 URI")}</span>
              {supplier.multiaddrs.map((uri, index) => <code key={`${index}-${uri}`}>{uri}</code>)}
            </div>
            <div data-testid={`ss-connection-status-${supplier.supplierId}`} data-connection-status={connectionState}>
              <span
                data-testid={`ss-connection-light-${supplier.supplierId}`}
                data-connection-light={connectionState}
                data-state={connectionState}
                role="img"
                aria-label={`连接状态 Connection：${connectionState}（${connectionLightChinese(connectionState)}）`}
                title={`连接状态 Connection：${connectionState}（${connectionLightChinese(connectionState)}）`}
                className="sat-connection-light"
              />
              {" "}{tr("sat.settings.connection", "连接状态")}: {connectionState}（{connectionStateLabel(connectionState, tr)}）；{supplier.enabled ? tr("sat.settings.enabled", "已启用") : tr("sat.settings.disabled", "已停用")}
            </div>
            <div>{tr("sat.settings.desired", "期望订阅")}: {view?.desiredChannels.length ? view.desiredChannels.join(", ") : tr("sat.settings.none", "无")}；{tr("sat.settings.observed", "远端观察")}: {view?.observedChannels.length ? view.observedChannels.join(", ") : tr("sat.settings.none", "无")}</div>
            <div className="sat-subscription-settings__service-actions">
              {connectionState === "awaiting-manual" && (
                <Button size="sm" disabled={busy} onClick={() => void reconnectManually(supplier.supplierId)}>
                  {tr("sat.settings.connection.manual", "手动连接")}
                </Button>
              )}
              <Button size="sm" variant="secondary" disabled={busy || !supplier.enabled} onClick={() => void refreshSubscriptions(supplier.supplierId)}>{tr("sat.settings.subscriptions.refresh", "刷新远端订阅")}</Button>
            </div>
            <div>{tr("sat.settings.actions", "操作")}: {builtIn ? <span>内置默认 Supplier（不能编辑、停用或删除）</span> : <><Button size="sm" variant="secondary" disabled={busy} onClick={() => editSupplier(supplier)}>{tr("sat.settings.edit", "编辑")}</Button>{" "}<Button size="sm" variant="secondary" disabled={busy} onClick={() => void toggleEnabled(supplier)}>{supplier.enabled ? tr("sat.settings.disable", "停用") : tr("sat.settings.enable", "启用")}</Button>{" "}<Button size="sm" variant="secondary" disabled={busy || !supplier.enabled} onClick={() => void setDefault(supplier.supplierId)}>{tr("sat.settings.default", "设为默认发布")}</Button>{" "}<Button size="sm" variant="secondary" disabled={busy || !supplier.enabled} onClick={() => void toggleReceive(supplier.supplierId)}>{receiving ? tr("sat.settings.receive.off", "关闭接收") : tr("sat.settings.receive.on", "启用接收")}</Button>{" "}<Button size="sm" variant="danger" disabled={busy} onClick={() => void deleteSupplier(supplier)}>{tr("sat.settings.delete", "删除")}</Button></>}</div>
          </div>
        );
      }) : <p>{tr("sat.settings.empty", "尚未配置供应商。")}</p>}
      <Modal
        open={supplierEditorOpen}
        title={supplierEditorMode === "edit"
          ? tr("sat.settings.editing", "编辑供应商")
          : tr("sat.settings.add", "新增供应商")}
        onClose={closeSupplierEditor}
        data-testid="sat-supplier-editor"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={closeSupplierEditor}>
              {tr("common.action.cancel", "取消")}
            </Button>
            <Button
              loading={busy}
              onClick={() => void saveSupplier()}
            >
              {supplierEditorMode === "edit"
                ? tr("sat.settings.saveEdit", "保存修改")
                : tr("sat.settings.save", "保存供应商")}
            </Button>
          </>
        }
      >
        <p className="sat-supplier-editor__description">
          {tr("sat.settings.supplierEditor.description", "填写供应商身份与连接地址；保存已有供应商时会更新原配置。")}
        </p>
        <div className="sat-supplier-editor__fields">
          <label className="sat-supplier-editor__field">
            <span>{tr("sat.settings.id", "供应商编号")}</span>
            <input
              aria-label={tr("sat.settings.id", "供应商编号")}
              placeholder={tr("sat.settings.id", "供应商编号")}
              value={draft.supplierId}
              disabled={busy || supplierEditorMode === "edit"}
              onChange={(event) => setDraft({ ...draft, supplierId: event.target.value })}
            />
          </label>
          <label className="sat-supplier-editor__field">
            <span>{tr("sat.settings.name", "名称")}</span>
            <input
              aria-label={tr("sat.settings.name", "名称")}
              placeholder={tr("sat.settings.name", "名称")}
              value={draft.name}
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>
          <label className="sat-supplier-editor__field">
            <span>{tr("sat.settings.key", "供应商公钥")}</span>
            <input
              aria-label={tr("sat.settings.key", "供应商公钥")}
              placeholder={tr("sat.settings.key", "供应商公钥（66 位小写 hex）")}
              value={draft.supplierPublicKeyHex}
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, supplierPublicKeyHex: event.target.value })}
            />
          </label>
          <label className="sat-supplier-editor__field">
            <span>{tr("sat.settings.addresses", "libp2p 地址")}</span>
            <textarea
              aria-label={tr("sat.settings.addresses", "libp2p 地址")}
              placeholder={tr("sat.settings.addresses", "libp2p 地址，每行一个")}
              value={draft.multiaddrs.join("\n")}
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, multiaddrs: event.target.value.split("\n") })}
            />
          </label>
          <label className="sat-supplier-editor__checkbox">
            <input
              type="checkbox"
              checked={draft.enabled}
              disabled={busy}
              onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
            />
            {tr("sat.settings.enabledField", "启用供应商")}
          </label>
        </div>
        {error ? <p className="sat-supplier-editor__error" role="alert">{error}</p> : null}
      </Modal>
    </section>
  );
}


/** 网关块的标题与业务 UI 都在 Sat 的 consumer 内执行。 */
export function SatSubscriptionStatusBlock() {
  const { t } = usePluginI18n();
  return <section className="system-status-page__module" aria-labelledby="system-status-sat-subscription.system-status-title" data-system-status-module="sat-subscription.system-status">
    <header className="system-status-page__module-header">
      <h2 id="system-status-sat-subscription.system-status-title">{t("sat.settings.title", { defaultValue: "SatSubscription" })}</h2>
      <p>{t("sat.settings.description", { defaultValue: "SSP / Channel" })}</p>
    </header>
    <SatSubscriptionSettings />
  </section>;
}
