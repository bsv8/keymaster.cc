import { useMsFileResources } from "./MsFileResourceContext.js";
// packages/plugin-msfile/src/MsFileSettings.tsx
// /settings/local-files 的本地文件页：读取并发 / 采集上报 / Connect App 授权。
// 页面只在 Vault unlocked 时通过设置菜单进入。
// 所有读写都通过 `msfile.service`；本组件不接触 platform K-V repository。

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  MsFileAppAuthorizationView,
  MsFileCollectorConfig,
  MsFileCollectorConfigInput,
  MsFileCollectorStatus,
  MsFileReadConcurrencySettings,
  MsFileSatoshiAmount,
  MsFileFileService,
  MsFileSettingsSnapshot,
} from "@keymaster/contracts";
import { useOptionalPluginCapability } from "webloom-framework/react";
import { usePluginI18n, useOptionalResourceSelector } from "@keymaster/runtime";
import { Button, Modal, PageHeader } from "@keymaster/ui";
import { MSFILE_SERVICE_CAPABILITY } from "@keymaster/contracts";
import {
  MSFILE_MAX_BLOCK_BYTES,
  MSFILE_MAX_SEED_BYTES,
  MSFILE_READ_CONCURRENCY_HARD_LIMITS,
  normalizeMsFileReadConcurrencySettings,
  normalizeMsFileSatoshiAmount,
} from "@keymaster/contracts";

/** `msfile.status` 资源快照（由 plugin manifest 注册）。 */
export interface MsFileStatusResourceSnapshot {
  status: string;
  mediaBlockReadConcurrency: number;
  globalSeedReadConcurrency: number;
  globalBlockReadConcurrency: number;
}

type ConcurrencyField = keyof MsFileReadConcurrencySettings;
type ConcurrencyDraft = Record<ConcurrencyField, string>;
function concurrencyDraft(settings: MsFileReadConcurrencySettings): ConcurrencyDraft {
  return {
    mediaBlockReadConcurrency: String(settings.mediaBlockReadConcurrency),
    globalSeedReadConcurrency: String(settings.globalSeedReadConcurrency),
    globalBlockReadConcurrency: String(settings.globalBlockReadConcurrency),
  };
}

function estimateInFlightBytes(settings: MsFileReadConcurrencySettings): number {
  return settings.globalSeedReadConcurrency * MSFILE_MAX_SEED_BYTES
    + settings.globalBlockReadConcurrency * MSFILE_MAX_BLOCK_BYTES;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MiB`;
}

export function MsFileSettings() {
  const { t } = usePluginI18n();
  const service = useOptionalPluginCapability(MSFILE_SERVICE_CAPABILITY);
  return (
    <div className="msfile-settings-page">
      <PageHeader
        title={t("msfile.settings.page.title", { defaultValue: "Local files" })}
        description={t("msfile.settings.page.description", {
          defaultValue: "Configure local files, collection reporting and Connect App authorizations."
        })}
      />
      {service ? <MsFileSettingsInner service={service} /> : (
        <p className="msfile-settings__unavailable">
          {t("msfile.settings.unavailable", { defaultValue: "钱包已锁定或 MSFile 服务暂不可用；解锁后可继续配置。" })}
        </p>
      )}
    </div>
  );
}

function MsFileSettingsInner({ service }: { service: MsFileFileService }) {
  const { t, language } = usePluginI18n();
  const reader = useMsFileResources();
  // 订阅一律走 Resource Store（react 资源边界门禁）；manifest 已注册 msfile.status。
  // 锁定时资源定义会被注销，选择器必须能降级为本地推荐值。
  const statusFallback: MsFileStatusResourceSnapshot = {
    status: service.status(),
    // statusResource 的并发字段仅用于重载触发，不展示：首载前用零值占位，不伪装成某网络缺省。
    mediaBlockReadConcurrency: 0,
    globalSeedReadConcurrency: 0,
    globalBlockReadConcurrency: 0,
  };
  const statusResource = useOptionalResourceSelector<MsFileStatusResourceSnapshot, MsFileStatusResourceSnapshot>(
    reader,
    "msfile.status",
    [],
    (snapshot) => snapshot.data ?? statusFallback,
    statusFallback
  );
  const [snapshot, setSnapshot] = useState<MsFileSettingsSnapshot | null>(null);
  const [authorizations, setAuthorizations] = useState<MsFileAppAuthorizationView[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 并发输入框初始为空（ honest loading 态）：reload 成功后由生效快照回填；未加载前保存会被校验拒绝，不产生写入。
  const [concurrencyDraftState, setConcurrencyDraftState] = useState<ConcurrencyDraft>(() => ({
    mediaBlockReadConcurrency: "",
    globalSeedReadConcurrency: "",
    globalBlockReadConcurrency: "",
  }));
  const [collectorConfig, setCollectorConfig] = useState<MsFileCollectorConfig | null>(null);
  const [collectorDraft, setCollectorDraft] = useState<string | null>(null);
  const [collectorDialogError, setCollectorDialogError] = useState<string | null>(null);
  // 新钱包缺省开启；reload 读到已保存配置后以保存值为准（含显式关闭）。
  const [collectorEnabled, setCollectorEnabled] = useState(true);
  const [collectorStatus, setCollectorStatus] = useState<MsFileCollectorStatus | null>(null);
  const [collectorSaving, setCollectorSaving] = useState(false);
  const [collectorTesting, setCollectorTesting] = useState(false);
  // 测试结果绑定被测地址：地址变化后旧结果不再展示（渲染时按地址过滤）。
  const [collectorTestResult, setCollectorTestResult] = useState<{ endpoint: string; ok: boolean; text: string } | null>(null);
  const collectorTestSeqRef = useRef(0);
  const initialConcurrencyRef = useRef<MsFileReadConcurrencySettings | null>(null);
  // 首次配置读取成功前禁用开关和添加入口。
  const [collectorConfigReady, setCollectorConfigReady] = useState(false);
  const [collectorConfigLoadFailed, setCollectorConfigLoadFailed] = useState(false);
  const collectorConfigReadyRef = useRef(false);

  const reload = useCallback(async () => {
    try {
      const next = await service.getSettingsSnapshot();
      setSnapshot(next);
      setAuthorizations(await service.listAppAuthorizations());
      try {
        const collectorConfig: MsFileCollectorConfig | undefined = await service.getCollectorConfig?.();
        if (collectorConfig) {
          setCollectorConfig(collectorConfig);
          setCollectorEnabled(collectorConfig.enabled);
          collectorConfigReadyRef.current = true;
          setCollectorConfigReady(true);
          setCollectorConfigLoadFailed(false);
        } else if (!collectorConfigReadyRef.current) {
          // 旧代理缺采集能力：不假装已加载，开关保持禁用并明确提示（见采集区）。
          setCollectorConfigLoadFailed(true);
        }
      } catch {
        // 读取失败且从未成功：保持禁用并提示；已成功过则保留当前状态，不回退禁用。
        if (!collectorConfigReadyRef.current) setCollectorConfigLoadFailed(true);
      }
      try {
        setCollectorStatus(await service.getCollectorStatus?.() ?? null);
      } catch {
        setCollectorStatus(null);
      }
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [service]);

  useEffect(() => {
    void reload();
  }, [reload, statusResource]);

  useEffect(() => {
    if (!snapshot) return;
    const effective = {
      mediaBlockReadConcurrency: snapshot.mediaBlockReadConcurrency,
      globalSeedReadConcurrency: snapshot.globalSeedReadConcurrency,
      globalBlockReadConcurrency: snapshot.globalBlockReadConcurrency,
    };
    setConcurrencyDraftState(concurrencyDraft(effective));
    initialConcurrencyRef.current = { ...effective };
  }, [snapshot?.mediaBlockReadConcurrency, snapshot?.globalSeedReadConcurrency, snapshot?.globalBlockReadConcurrency]);

  function editCollectorDraft(value: string | null) {
    collectorTestSeqRef.current++;
    setCollectorDraft(value);
    setCollectorTesting(false);
    setCollectorTestResult(null);
    setCollectorDialogError(null);
  }

  async function changeCollector(input: MsFileCollectorConfigInput) {
    if (!collectorConfigReady || collectorSaving || !service.updateCollectorConfig) return;
    setError(null);
    setStatusMessage(null);
    setCollectorDialogError(null);
    setCollectorSaving(true);
    if ("enabled" in input) setCollectorEnabled(input.enabled);
    try {
      await service.updateCollectorConfig(input);
      if ("add" in input) editCollectorDraft(null);
      if ("remove" in input) setCollectorTestResult(null);
      await reload();
      if ("enabled" in input) setStatusMessage(t(input.enabled ? "msfile.settings.collector.enabledOn" : "msfile.settings.collector.enabledOff"));
    } catch (cause) {
      if ("enabled" in input) setCollectorEnabled(!input.enabled);
      const message = cause instanceof Error ? cause.message : String(cause);
      if ("add" in input) setCollectorDialogError(message);
      else setError(message);
    } finally {
      setCollectorSaving(false);
    }
  }

  const draftUrl = collectorDraft?.trim() ?? "";
  const canSaveCollector = collectorTestResult?.ok && collectorTestResult.endpoint === draftUrl;

  async function testCollectorService(endpoint: string) {
    setError(null);
    setStatusMessage(null);
    setCollectorTestResult(null);
    setCollectorDialogError(null);
    const seq = ++collectorTestSeqRef.current;
    if (!service.testCollectorService) {
      setCollectorTestResult({ endpoint, ok: false, text: t("msfile.settings.reportingUnsupported") });
      return;
    }
    if (endpoint === "") {
      setCollectorTestResult({ endpoint, ok: false, text: t("msfile.settings.collector.endpointEmpty") });
      return;
    }
    setCollectorTesting(true);
    try {
      const result = await service.testCollectorService(endpoint);
      if (seq !== collectorTestSeqRef.current) return;
      setCollectorTestResult({ endpoint, ok: result.ok, text: result.ok
        ? t("msfile.settings.collector.testOk", { httpStatus: result.httpStatus ?? "" })
        : t("msfile.settings.collector.testFailed", { error: result.error ?? "Failed" }) });
    } catch (cause) {
      if (seq !== collectorTestSeqRef.current) return;
      setCollectorTestResult({ endpoint, ok: false, text: t("msfile.settings.collector.testFailed", { error: cause instanceof Error ? cause.message : String(cause) }) });
    } finally {
      if (seq === collectorTestSeqRef.current) setCollectorTesting(false);
    }
  }

  async function saveConcurrencySettings() {
    setError(null);
    setStatusMessage(null);
    const candidate = normalizeMsFileReadConcurrencySettings({
      mediaBlockReadConcurrency: Number(concurrencyDraftState.mediaBlockReadConcurrency),
      globalSeedReadConcurrency: Number(concurrencyDraftState.globalSeedReadConcurrency),
      globalBlockReadConcurrency: Number(concurrencyDraftState.globalBlockReadConcurrency),
    });
    if (!candidate) {
      setError(t("msfile.settings.readConcurrency.validation", {
        defaultValue: "请输入大于等于 1 的安全整数；媒体并发不能大于全局 Block 并发。",
      }));
      return;
    }
    const initial = initialConcurrencyRef.current;
    const patch: Partial<MsFileReadConcurrencySettings> = {};
    if (initial) {
      for (const key of Object.keys(candidate) as (keyof MsFileReadConcurrencySettings)[]) {
        if ((candidate as unknown as Record<string, unknown>)[key] !== (initial as unknown as Record<string, unknown>)[key]) {
          (patch as unknown as Record<string, unknown>)[key] = (candidate as unknown as Record<string, unknown>)[key];
        }
      }
      if (Object.keys(patch).length === 0) return;
    } else return;
    try {
      await service.updateReadConcurrencySettings(patch);
      initialConcurrencyRef.current = candidate;
      setStatusMessage(t("msfile.settings.readConcurrency.saved", {
        defaultValue: "并发设置已保存。新媒体 Session 使用媒体值；之后排队的读取使用全局值。",
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const serviceStatus = statusResource.status;

  return (
    <section className="msfile-settings" aria-label={t("msfile.settings.group", { defaultValue: "Local files" })}>
      {error ? <p className="msfile-settings__feedback is-error" role="alert">{error}</p> : null}
          {statusMessage ? <p className="msfile-settings__feedback is-success" role="status">{statusMessage}</p> : null}
          <div className="msfile-settings__overview" aria-label={t("msfile.settings.overview.label", { defaultValue: "配置状态" })}>
            <div className="msfile-settings__overview-card">
              <span>{t("msfile.settings.overview.service", { defaultValue: "服务状态" })}</span>
              <strong className={`is-${serviceStatus}`}>
                {t(`msfile.settings.overview.service.${serviceStatus}`, {
                  defaultValue: serviceStatus === "ready" ? "可用" : serviceStatus === "unconfigured" ? "需要配置" : "暂不可用"
                })}
              </strong>
            </div>
          </div>
      <section className="msfile-settings__section" id="msfile-performance" aria-labelledby="msfile-performance-title">
        <header className="msfile-settings__section-header">
          <div>
            <h2 id="msfile-performance-title">{t("msfile.settings.section.performance", { defaultValue: "读取性能" })}</h2>
            <p>{t("msfile.settings.section.performance.desc", { defaultValue: "调整当前设备的并发读取能力，不改变文件校验规则。" })}</p>
          </div>
        </header>
        <div className="msfile-settings__concurrency-grid">
          <ConcurrencySettingRow
            field="mediaBlockReadConcurrency"
            value={concurrencyDraftState.mediaBlockReadConcurrency}
            label={t("msfile.settings.readConcurrency.media", { defaultValue: "单个媒体 Session 的 Block 读取数" })}
            max={MSFILE_READ_CONCURRENCY_HARD_LIMITS.mediaBlockReadConcurrency}
            onChange={(value) => setConcurrencyDraftState((current) => ({ ...current, mediaBlockReadConcurrency: value }))}
          />
          <ConcurrencySettingRow
            field="globalSeedReadConcurrency"
            value={concurrencyDraftState.globalSeedReadConcurrency}
            label={t("msfile.settings.readConcurrency.seed", { defaultValue: "全局 Seed 读取数" })}
            max={MSFILE_READ_CONCURRENCY_HARD_LIMITS.globalSeedReadConcurrency}
            onChange={(value) => setConcurrencyDraftState((current) => ({ ...current, globalSeedReadConcurrency: value }))}
          />
          <ConcurrencySettingRow
            field="globalBlockReadConcurrency"
            value={concurrencyDraftState.globalBlockReadConcurrency}
            label={t("msfile.settings.readConcurrency.block", { defaultValue: "全局 Block 读取数" })}
            max={MSFILE_READ_CONCURRENCY_HARD_LIMITS.globalBlockReadConcurrency}
            onChange={(value) => setConcurrencyDraftState((current) => ({ ...current, globalBlockReadConcurrency: value }))}
          />
        </div>
        {(() => {
          const current = normalizeMsFileReadConcurrencySettings({
            mediaBlockReadConcurrency: Number(concurrencyDraftState.mediaBlockReadConcurrency),
            globalSeedReadConcurrency: Number(concurrencyDraftState.globalSeedReadConcurrency),
            globalBlockReadConcurrency: Number(concurrencyDraftState.globalBlockReadConcurrency),
          });
          return current ? (
            <p className="msfile-settings__callout">
              {t("msfile.settings.readConcurrency.estimate", {
                defaultValue: "媒体最坏在途字节估算：{{bytes}}（Seed 并发 × 16 MiB + Block 并发 × 256 KiB）。",
                bytes: formatMiB(estimateInFlightBytes(current)),
              })}
            </p>
          ) : null;
        })()}
        <div className="msfile-settings__section-actions">
          <Button onClick={() => void saveConcurrencySettings()}>
            {t("msfile.settings.readConcurrency.save", { defaultValue: "保存并发设置" })}
          </Button>
        </div>
      </section>

      <section className="msfile-settings__section" id="msfile-collector" aria-labelledby="msfile-collector-title">
        <header className="msfile-settings__section-header">
          <div>
            <h2 id="msfile-collector-title">{t("msfile.settings.section.collector", { defaultValue: "采集上报" })}</h2>
            <p>{t("msfile.settings.section.collector.desc", { defaultValue: "将共享系统仓内全部完整文件的名称、介绍、长度与类型上报到采集服务（包括导入与购买所得）。" })}</p>
          </div>
        </header>
        <div className="msfile-settings__form-grid">
          <label className="msfile-settings__switch is-wide">
            <input
              type="checkbox"
              role="switch"
              checked={collectorEnabled}
              disabled={!collectorConfigReady || collectorSaving || !service.updateCollectorConfig}
              onChange={(event) => void changeCollector({ enabled: event.target.checked })}
            />
            <span className="msfile-settings__switch-track" aria-hidden="true"><span className="msfile-settings__switch-thumb" /></span>
            <span>{t("msfile.settings.collector.enable", { defaultValue: "启用采集上报" })}</span>
          </label>
          <ul className="msfile-settings__endpoints is-wide" style={{ gridColumn: "1 / -1" }}>
            {collectorConfig?.endpoints.map(endpoint => (
              <li key={endpoint} className="msfile-settings__endpoint-card">
                <div className="msfile-settings__endpoint-header">
                  <span style={{ overflowWrap: "anywhere" }}>{endpoint}</span>
                  <div className="msfile-settings__endpoint-actions">
                    {endpoint === collectorConfig.defaultEndpoint && <strong>{t("msfile.settings.collector.default")}</strong>}
                    <Button variant="secondary" disabled={collectorSaving || collectorTesting || !service.testCollectorService}
                      onClick={() => void testCollectorService(endpoint)}>{t("msfile.settings.collector.test")}</Button>
                    {endpoint !== collectorConfig.defaultEndpoint && (
                      <Button variant="secondary" disabled={collectorSaving || !service.updateCollectorConfig}
                        onClick={() => void changeCollector({ remove: endpoint })}>{t("msfile.settings.collector.delete")}</Button>
                    )}
                  </div>
                </div>
                {collectorDraft === null && collectorTestResult?.endpoint === endpoint && (
                  <p className={collectorTestResult.ok ? "msfile-settings__ok" : "msfile-settings__error"} role={collectorTestResult.ok ? "status" : "alert"}>
                    {collectorTestResult.text}
                  </p>
                )}
              </li>
            ))}
          </ul>
          <div className="msfile-settings__field is-wide">
            <strong>{t("msfile.settings.collector.status", { defaultValue: "提交状态" })}</strong>
            <p>{collectorStatus
              ? t("msfile.settings.collector.statusLine", {
                pending: t("msfile.settings.collector.statusLine.pending", { pendingCount: collectorStatus.pendingCount }),
                inflight: collectorStatus.inflight ? t("msfile.settings.collector.statusLine.inflight") : "",
                lastSuccess: collectorStatus.lastSuccessAt
                  ? t("msfile.settings.collector.statusLine.lastSuccess", { time: new Date(collectorStatus.lastSuccessAt).toLocaleString(language()) })
                  : "",
                lastError: collectorStatus.lastError
                  ? t("msfile.settings.collector.statusLine.lastError", { error: collectorStatus.lastError })
                  : "",
              })
              : t("msfile.settings.collector.statusUnknown")}</p>
          </div>
        </div>
        {!collectorConfigReady && collectorConfigLoadFailed ? (
          <p className="msfile-settings__error" role="alert">{t("msfile.settings.collector.loadFailed")}</p>
        ) : null}
        <div className="msfile-settings__section-actions">
          <Button disabled={!collectorConfigReady || collectorSaving || collectorTesting || !service.updateCollectorConfig}
            onClick={() => editCollectorDraft("")}>{t("msfile.settings.collector.add")}</Button>
        </div>
        <Modal open={collectorDraft !== null} title={t("msfile.settings.collector.add")}
          closeButtonLabel={t("msfile.settings.collector.close", { defaultValue: "Close" })}
          onClose={() => { if (!collectorSaving) editCollectorDraft(null); }}
          footer={<Button disabled={!draftUrl || collectorTesting || collectorSaving || !service.testCollectorService}
            onClick={() => canSaveCollector ? void changeCollector({ add: draftUrl }) : void testCollectorService(draftUrl)}>
            {t(collectorTesting ? "msfile.settings.collector.testing" : canSaveCollector ? "msfile.settings.collector.save" : "msfile.settings.collector.test")}
          </Button>}>
          <div className="msfile-settings__field">
            <label htmlFor="msfile-collector-endpoint">{t("msfile.settings.collector.endpoint")}</label>
            <input id="msfile-collector-endpoint" className="msfile-settings__control" inputMode="url"
              placeholder="https://collector.example.com" value={collectorDraft ?? ""} disabled={collectorSaving}
              onChange={event => editCollectorDraft(event.target.value)} />
            {collectorTestResult?.endpoint === draftUrl && (
              <p className={collectorTestResult.ok ? "msfile-settings__ok" : "msfile-settings__error"} role={collectorTestResult.ok ? "status" : "alert"}>
                {collectorTestResult.text}
              </p>
            )}
            {collectorDialogError && <p className="msfile-settings__error" role="alert">{collectorDialogError}</p>}
          </div>
        </Modal>
      </section>

      <section className="msfile-settings__section" id="msfile-app-permissions" aria-labelledby="msfile-app-permissions-title">
        <header className="msfile-settings__section-header">
          <div>
            <h2 id="msfile-app-permissions-title">{t("msfile.settings.section.apps", { defaultValue: "应用权限" })}</h2>
            <p>{t("msfile.settings.section.apps.desc", { defaultValue: "查看 Connect App 的使用记录。MSFile 读写不设应用限额。" })}</p>
          </div>
          <span className="msfile-settings__count">{authorizations.length}</span>
        </header>
        {authorizations.length === 0 ? (
          <p className="msfile-settings__empty">{t("msfile.settings.apps.empty", { defaultValue: "No apps yet." })}</p>
        ) : (
          <ul className="msfile-settings__apps">
            {authorizations.map((view) => (
              <AppAuthorizationRow
                key={`${view.key.ownerPublicKeyHex}|${view.key.origin}`}
                view={view}
              />
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

function ConcurrencySettingRow(props: {
  field: ConcurrencyField;
  value: string;
  label: string;
  hint?: string;
  max: number;
  onChange: (value: string) => void;
}) {
  const { field, value, label, hint, max, onChange } = props;
  const inputId = `msfile-${field}`;
  return (
    <div className="msfile-settings__field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        className="msfile-settings__control"
        type="number"
        min={1}
        max={max}
        step={1}
        inputMode="numeric"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint ? <p className="msfile-settings__hint">{hint}</p> : null}
    </div>
  );
}

function AppAuthorizationRow(props: {
  view: MsFileAppAuthorizationView;
}) {
  const { t } = usePluginI18n();
  const { view } = props;
  return (
    <li className="msfile-settings__app-card">
      <div className="msfile-settings__app-header">
        <div>
          <strong>{view.appName}</strong>
          <span>{view.key.origin}</span>
        </div>
        <code title={view.key.origin}>{view.key.origin}</code>
      </div>
      <p className="msfile-settings__hint">
        {t("msfile.settings.apps.scope", { defaultValue: "仅访问自己的应用仓；系统仓对该应用不可见。" })}
      </p>
    </li>
  );
}
