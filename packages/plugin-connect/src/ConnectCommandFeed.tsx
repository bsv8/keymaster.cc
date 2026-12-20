import { operationText } from "./applicationText.js";
import { usePluginI18n, usePluginLocale } from "@keymaster/runtime";
// packages/plugin-connect/src/ConnectCommandFeed.tsx
// popup 命令流 feed 组件（活请求区 + 历史区 两段渲染）。
//
// 设计缘由（施工单 2026-06-27 002 硬切换：活请求区固定槽位 +
// 历史区分离 + 同类请求不复用卡位）：
//   - 活请求区：未终态 request（waiting_unlock_manual / waiting_unlock_auto /
//     confirming / queued / executing），按 service 投影的 `commands`
//     前段（createdAt asc，recordId 次级稳定）渲染。
//   - 历史区：终态 request（approved / rejected / failed / timed_out），
//     按 service 投影的 `commands` 后段（updatedAt desc）渲染。
//   - 两个区块有明确视觉分组（活请求区视觉重点突出；历史区视觉弱化）。
//   - 活请求卡**全部默认展开**，并按 `recordId` 稳定绑定展开态。
//   - 历史卡默认折叠，用户手动展开看详情；不允许出现确认 / 取消按钮。
//   - 不再用 `i === 0` 决定唯一展开卡——活请求卡按 recordId 独立状态。
//   - 视图层**不**参与 service 业务：所有状态都通过 props 传入；不做
//     任何排序、不做 id 去重、不改写任何 record。

import { useState } from "react";
import { Button, PageHeader } from "@keymaster/ui";
import { formatShortPublicKey } from "@keymaster/contracts";
import { interpretLockingScript } from "keymaster-connect/script";
import type {
  P2pkhTransferAssetId,
  ConnectCommandFeedState,
  ProtocolCommandRecord,
  ProtocolMethod,
  ConnectService,
  ConnectSessionSnapshot
} from "@keymaster/contracts";

/** 资产展示名：只区分 bsv-mainnet / bsv-testnet。 */
function formatAssetLabel(assetId: P2pkhTransferAssetId | undefined): string {
  return assetId === "bsv-testnet" ? "BSV Testnet" : "BSV";
}

/* ============== 公开 props ============== */

export interface ConnectCommandFeedProps {
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  feed: ConnectCommandFeedState;
  service: ConnectService;
  snap: ConnectSessionSnapshot;
  /** 当前 wall-clock（epoch ms）；由父组件 1s 滴答推进；用于倒计时渲染。 */
  now: number;
}

const DECISION_LABEL_KEY: Record<Exclude<ProtocolCommandRecord["decision"], "rejected">, string> = {
  pending: "connect.feed.decision.pending",
  approved: "connect.feed.decision.approved",
  failed: "connect.feed.decision.failed"
};

/**
 * rejected 终态在 popup 内部要尽量反映本地真相：
 *   - user_canceled：用户本地点取消；
 *   - client_canceled：client web 发 cancel 命中；
 *   - 旧记录 / 其它未知值：回退到通用"已拒绝"。
 */
function decisionLabelForCommand(
  command: ProtocolCommandRecord,
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string
): string {
  if (command.paymentStatus) {
    if (command.paymentStatus === "accepted" || command.paymentStatus === "already_known") return t("connect.payment.execution.accepted", { defaultValue: "节点已接受" });
    if (command.paymentStatus === "not_signed" && command.failureReason === "insufficient_balance") return t("connect.payment.execution.insufficient");
    if (command.paymentStatus === "not_signed") return t("connect.payment.execution.notSigned", { defaultValue: "未签名" });
    if (command.paymentStatus === "failed") return t("connect.payment.execution.failed", { defaultValue: "付款失败" });
    return t("connect.payment.execution.unresolved", { defaultValue: "付款待核实" });
  }
  if (command.decision === "rejected") {
    if (command.failureReason === "user_canceled") {
      return t("connect.feed.decision.rejected.user_canceled", {
        defaultValue: "你已取消"
      });
    }
    if (command.failureReason === "client_canceled") {
      return t("connect.feed.decision.rejected.client_canceled", {
        defaultValue: "对方主动取消"
      });
    }
    return t("connect.feed.decision.rejected", { defaultValue: "已拒绝" });
  }
  const decisionKey = DECISION_LABEL_KEY[command.decision];
  const defaultValue =
    command.decision === "pending"
      ? "等待"
      : command.decision === "approved"
      ? "已批准"
      : "执行失败";
  return t(decisionKey, { defaultValue });
}

/**
 * 顶层：根据 service 投影的 `commands` 把活请求区 / 历史区分别渲染。
 *
 * service 已按"活请求区 createdAt asc + 历史区 updatedAt desc"投影；
 * 本组件只负责分两段渲染，**不**再做排序。
 */
export function ConnectCommandFeed(props: ConnectCommandFeedProps) {
  const { t, feed } = props;
  if (!feed.currentOrigin) {
    return (
      <div className="protocol-feed protocol-feed--empty">
        <p className="protocol-feed__hint">
          {t("connect.feed.empty.waitingOrigin", {
            defaultValue: "等待来自外部站点的第一条请求。命令历史会按该站点的 origin 归档。"
          })}
        </p>
      </div>
    );
  }
  const historyWarning = !feed.historyAvailable ? (
    <div className="protocol-feed__notice protocol-feed__notice--warn">
      {t("connect.feed.historyUnavailable", {
        defaultValue: "历史不可用：本地数据库读取失败。当前命令仍可正常执行，但不会持久化。"
      })}
    </div>
  ) : null;
  if (!feed.commands.length) {
    return (
      <div className="protocol-feed protocol-feed--no-history">
        {historyWarning}
      </div>
    );
  }
  const split = splitFeedByTerminal(feed.commands);
  return (
    <div className="protocol-feed">
      {historyWarning}
      {split.live.length > 0 ? (
        <FeedSection
          kind="live"
          t={t}
          commands={split.live}
          service={props.service}
          now={props.now}
          defaultExpanded
        />
      ) : null}
      {split.history.length > 0 ? (
        <FeedSection
          kind="history"
          t={t}
          commands={split.history}
          service={props.service}
          now={props.now}
          defaultExpanded={false}
        />
      ) : null}
    </div>
  );
}

/**
 * 把 service 投影后的 commands 拆为活请求区 + 历史区。
 *
 * 注意：这里不**重排**——service 已经按"活请求区 + 历史区"投影好；
 * 只按 phase 是否终态切片分组。终态判定与 service 的 `isTerminalPhase`
 * 保持一致。
 */
function splitFeedByTerminal(commands: ProtocolCommandRecord[]): {
  live: ProtocolCommandRecord[];
  history: ProtocolCommandRecord[];
} {
  const live: ProtocolCommandRecord[] = [];
  const history: ProtocolCommandRecord[] = [];
  for (const c of commands) {
    if (isTerminalPhase(c.phase)) history.push(c);
    else live.push(c);
  }
  return { live, history };
}

function isTerminalPhase(phase: ProtocolCommandRecord["phase"]): boolean {
  return (
    phase === "approved" ||
    phase === "rejected" ||
    phase === "failed" ||
    phase === "timed_out"
  );
}

/* ============== 区块（活请求区 / 历史区） ============== */

/**
 * 单个区块（活请求区或历史区）。
 *
 * 设计要点：
 *   - 区块标题清楚区分"待处理请求"vs"历史"。
 *   - 区块内的卡片都用 `CommandCard`，但用 `kind` 控制默认展开态 +
 *     区块样式（活请求卡视觉重点突出，历史卡视觉弱化）。
 *   - 区块标题挂 `id` 给顶栏"回到最新"锚点用。
 */
function FeedSection({
  kind,
  t,
  commands,
  service,
  now,
  defaultExpanded
}: {
  kind: "live" | "history";
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  commands: ProtocolCommandRecord[];
  service: ConnectService;
  now: number;
  defaultExpanded: boolean;
}) {
  const sectionClass = `protocol-feed__section protocol-feed__section--${kind}`;
  const title =
    kind === "live"
      ? t("connect.feed.section.live", { defaultValue: "待处理请求" })
      : t("connect.feed.section.history", { defaultValue: "历史" });
  const anchorId = kind === "live" ? "protocol-feed-live-top" : "protocol-feed-history-top";
  return (
    <section className={sectionClass} aria-label={title}>
      <h2 className="protocol-feed__section-title" id={anchorId}>
        {title}
        <span className="protocol-feed__section-count">
          <code>{commands.length}</code>
        </span>
      </h2>
      <ul className="protocol-feed__list">
        {commands.map((c) => (
          <CommandCard
            key={c.id}
            t={t}
            command={c}
            initiallyExpanded={defaultExpanded}
            service={service}
            now={now}
            kind={kind}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * 单张命令卡：按 record.id 独立交互；不再假设"最新一张才是活卡"。
 *
 * 活请求区 / 历史区共用同一个组件，区别：
 *   - 活请求区：默认展开，按 recordId 稳定 key；卡片内可呈现
 *     `confirming` / `waiting_unlock_*` / `queued` / `executing` 的交互体。
 *   - 历史区：默认折叠；卡片内只显示 summary，不显示交互按钮。
 */
export function CommandCard({
  t,
  command,
  initiallyExpanded,
  service,
  now,
  kind,
  showHeader = true
}: {
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  command: ProtocolCommandRecord;
  initiallyExpanded: boolean;
  service: ConnectService;
  now: number;
  kind: "live" | "history";
  showHeader?: boolean;
}) {
  const locale = usePluginLocale();
  // 展开态**必须**按 recordId 稳定绑定：组件 key={c.id} 由 React 保证，
  // 这里只在自己状态机内维护 expanded 布尔值。
  const [expanded, setExpanded] = useState<boolean>(initiallyExpanded);
  const decisionLabel = decisionLabelForCommand(command, t);
  // 终态：status = "timed_out" 单独显示"超时"文案。
  const statusLabel =
    command.status === "timed_out"
      ? t("connect.feed.status.timed_out", { defaultValue: "超时" })
      : command.status;
  const cardClass = [
    "protocol-feed__card",
    `protocol-feed__card--${command.decision}`,
    `protocol-feed__card--phase-${command.phase}`,
    kind === "history" ? "protocol-feed__card--history" : "protocol-feed__card--live"
  ].join(" ");
  return (
    <li
      className={cardClass}
      data-record-id={command.id}
      data-method={command.method}
      data-status={command.status}
      data-phase={command.phase}
      data-payment-status={command.paymentStatus}
    >
      {showHeader && <button
        type="button"
        className="protocol-feed__card-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="protocol-feed__card-method">
          <span>{operationText(t, command.method)}</span>
        </span>
        <span className={`protocol-feed__card-decision protocol-feed__card-decision--${command.decision}`}>
          {decisionLabel}
        </span>
        {command.status === "timed_out" ? (
          <span className="protocol-feed__card-status protocol-feed__card-status--timed_out">
            {statusLabel}
          </span>
        ) : null}
        {command.phase === "queued" ? (
          <span className="protocol-feed__card-status protocol-feed__card-status--queued">
            {t("connect.feed.status.queued", { defaultValue: "已确认，等待执行" })}
          </span>
        ) : null}
        {command.phase === "executing" ? (
          <span className="protocol-feed__card-status protocol-feed__card-status--executing">
            {t("connect.feed.status.executing", { defaultValue: "处理中" })}
          </span>
        ) : null}
        {command.phase === "waiting_unlock_manual" ? (
          <span className="protocol-feed__card-status protocol-feed__card-status--waiting_unlock">
            {t("connect.feed.status.waiting_unlock_manual", { defaultValue: "等待解锁（人工）" })}
          </span>
        ) : null}
        {command.phase === "waiting_unlock_auto" ? (
          <span className="protocol-feed__card-status protocol-feed__card-status--waiting_unlock">
            {t("connect.feed.status.waiting_unlock_auto", { defaultValue: "等待解锁（自动）" })}
          </span>
        ) : null}
        <span className="protocol-feed__card-time">
          {new Date(command.updatedAt).toLocaleString(locale)}
        </span>
      </button>}
      {(!showHeader || expanded) ? (
        <div className="protocol-feed__card-body">
          <CardBody
            t={t}
            command={command}
            service={service}
            now={now}
            kind={kind}
          />
        </div>
      ) : null}
    </li>
  );
}

/* ============== 卡片 body：按 phase 渲染交互体 ============== */

function CardBody({
  t,
  command,
  service,
  now,
  kind
}: {
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  command: ProtocolCommandRecord;
  service: ConnectService;
  now: number;
  kind: "live" | "history";
}) {
  // 历史区块的卡片：直接走只读 summary，不显示任何交互按钮。
  if (kind === "history") {
    return <ReadOnlyBody t={t} command={command} />;
  }
  // 活请求区块内，终态卡片虽然被划到 history 段，但 service 内部终态
  // 路径里仍可能短暂进入活请求区（state 推进的中间瞬间）。这种卡也
  // 走只读 summary——交互已不可用。
  if (
    command.decision === "approved" ||
    command.decision === "rejected" ||
    command.decision === "failed"
  ) {
    return <ReadOnlyBody t={t} command={command} />;
  }

  if (command.phase === "waiting_unlock_manual") {
    return (
      <WaitingUnlockCardBody
        t={t}
        command={command}
      />
    );
  }
  if (command.phase === "waiting_unlock_auto") {
    return (
      <WaitingUnlockAutoCardBody t={t} command={command} />
    );
  }
  if (command.phase === "confirming") {
    return (
      <ConfirmCardBody
        t={t}
        command={command}
        service={service}
        now={now}
      />
    );
  }
  if (command.phase === "queued") {
    return <QueuedCardBody t={t} command={command} service={service} />;
  }
  if (command.phase === "executing") {
    return <ExecutingCardBody t={t} command={command} />;
  }
  return <ReadOnlyBody t={t} command={command} />;
}

/* ============== 等待解锁（人工确认） ============== */

function WaitingUnlockCardBody({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  return (
    <>
      <PageHeader
        title={t("connect.feed.waitingUnlock.title", { defaultValue: "等待解锁" })}
        description={t("connect.feed.waitingUnlock.manualDesc", {
          defaultValue: "此请求需要解锁 Keymaster。解锁后会进入确认页。"
        })}
      />
      <RequestSummary t={t} command={command} />
    </>
  );
}

function WaitingUnlockAutoCardBody({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  return (
    <>
      <PageHeader
        title={t("connect.feed.waitingUnlock.title", { defaultValue: "等待解锁" })}
        description={t("connect.feed.waitingUnlock.autoDesc", {
          defaultValue: "此请求会在解锁后自动执行。"
        })}
      />
      <RequestSummary t={t} command={command} />
    </>
  );
}

/* ============== 确认卡（解锁后人工确认阶段） ============== */

function ConfirmCardBody({
  t,
  service,
  command,
  now
}: {
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  service: ConnectService;
  command: ProtocolCommandRecord;
  now: number;
}) {
  const { t: translate } = usePluginI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const deadline = service.confirmDeadlineMs(command.id);
  const remainingSeconds = deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000));
  const budget = command.paymentBudget;
  const decide = async (decision: "approve" | "approve-reset-cumulative") => {
    setBusy(true); setError(undefined);
    try {
      await service.confirmByUser(command.id, decision, {
        approvalRevision: command.approvalRevision,
        settingsRevision: command.paymentBudget?.settingsRevision,
        globalRevision: command.paymentBudget?.globalRevision,
        planDigest: command.paymentPreview?.planDigest,
      });
    } catch { setError(t("connect.command.confirmSaveFailed")); } finally { setBusy(false); }
  };
  return (
    <>
      <PageHeader
        title={t("connect.confirm.title", { defaultValue: "确认请求" })}
        description={t(`connect.confirm.method.${command.method}`, { defaultValue: command.method })}
      />
      <ConfirmDetails t={t} command={command} />
      {budget?.businessType === "map-publication" && budget.mapPublication ? <MapPublicationExplanation command={command} /> : null}
      <DomainQuoteExplanation command={command} />
      <DomainOrderExplanation command={command} />
      {command.paymentPreview ? <PaymentPreviewDetails command={command} /> : null}
      {budget ? <section className="application-payment-budget"><h3>{translate("connect.payment.budget.title")}</h3><dl>
        <dt>{translate("connect.payment.budget.actualSpend")}</dt><dd>{budget.actualSpendSats} sat</dd>
        <dt>{translate("connect.payment.budget.singleLimit")}</dt><dd>{budget.singleLimitSats} sat</dd>
        <dt>{translate("connect.payment.budget.cumulativeLimit")}</dt><dd>{budget.cumulativeLimitSats} sat</dd>
        <dt>{translate("connect.payment.budget.cumulativeBefore")}</dt><dd>{budget.cumulativeBeforeSats} sat</dd>
        <dt>{translate("connect.payment.budget.cumulativeAfter")}</dt><dd>{budget.cumulativeAfterApproveSats} sat</dd>
        {budget.allowReset ? <><dt>{translate("connect.payment.budget.cumulativeAfterReset")}</dt><dd>{budget.cumulativeAfterResetSats} sat</dd></> : null}
      </dl>
        {budget.overSingle ? <p className="application-warning">{translate("connect.payment.budget.overSingle")}</p> : null}
        {budget.overCumulative ? <p className="application-warning">{translate("connect.payment.budget.overCumulative")}</p> : null}
        {budget.manualReasons?.includes("data-switch-off") ? <p className="application-warning">{translate("connect.payment.budget.dataSwitchOff")}</p> : null}
      </section> : null}
      {budget && budget.unknownReasons.length ? <section className="application-payment-unknown"><h3>{budget.identified ? translate("connect.payment.budget.manualTitle") : translate("connect.payment.budget.unknownTitle")}</h3>
        {budget.unknownReasons.map(reason => <p className="application-warning" key={reason}>{reason}</p>)}
      </section> : null}
      {error ? <p role="alert">{error}</p> : null}
      <div className="protocol-popup__actions">
        <Button disabled={busy || remainingSeconds === 0} onClick={() => void decide("approve")}>
          {budget?.businessType === "map-publication" ? translate("connect.command.approvePublish") : t("connect.confirm.confirm", { defaultValue: "确认" })}
        </Button>
        {budget?.allowReset ? <Button disabled={busy || remainingSeconds === 0} onClick={() => void decide("approve-reset-cumulative")}>
          {translate("connect.command.approveReset")}
        </Button> : null}
        <Button
          variant="ghost"
          disabled={busy}
          onClick={async () => { try { await service.rejectByUser(command.id, command.phase, command.approvalRevision); } catch { setError(translate("connect.command.rejectionSaveFailed")); } }}
        >
          {t("connect.confirm.cancel", { defaultValue: "取消" })}
        </Button>
        <CountdownBadge t={t} remainingSeconds={remainingSeconds} />
      </div>
    </>
  );
}

function shortenHex(value: string): string {
  return value.length > 16 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

/** MAP v1 业务说明（Worker 结构化事实，页面只负责本地化展示）。 */
function MapPublicationExplanation({ command }: { command: ProtocolCommandRecord }) {
  const { t: translate } = usePluginI18n();
  const budget = command.paymentBudget;
  const map = budget?.mapPublication;
  if (!map || !budget) return null;
  const title = map.type === "reply"
    ? translate("connect.map.titleReply")
    : map.format.startsWith("application/") ? translate("connect.map.titleData") : translate("connect.map.titlePost");
  const formatLabel = map.format === "text/markdown" ? translate("connect.map.formatMarkdown")
    : map.format === "text/plain" ? translate("connect.map.formatPlain")
    : map.format === "application/json" ? translate("connect.map.formatJson")
    : map.format === "application/cbor" ? translate("connect.map.formatCbor") : map.format;
  return <section className="application-payment-map"><h3>{title}</h3><dl>
    <dt>{translate("connect.map.app")}</dt><dd>{command.paymentPreview?.appName ?? command.paymentPreviewSummary?.appName ?? ""}<br /><code>{command.paymentPreview?.origin ?? command.origin}</code></dd>
    <dt>{translate("connect.map.format")}</dt><dd>{formatLabel}</dd>
    <dt>{translate("connect.map.author")}</dt><dd>{translate("connect.map.authorSelf")}</dd>
    <dt>{translate("connect.map.contentRef")}</dt><dd><code>{shortenHex(map.content)}</code></dd>
    {map.father ? <><dt>{translate("connect.map.father")}</dt><dd><code>{shortenHex(map.father)}</code></dd></> : null}
  </dl>
    <p>{translate("connect.map.consequence")}</p>
    <p><strong>{budget.actualSpendSats} sat</strong>（{translate("connect.payment.budget.actualSpend")}，含矿工费 {budget.feeSats} sat）</p>
  </section>;
}

/** 域名报价结构化事实（Worker 解释，页面只本地化展示；与审批卡复用同一解释）。 */
function DomainQuoteExplanation({ command }: { command: ProtocolCommandRecord }) {
  const { t: translate } = usePluginI18n();
  const quote = command.paymentBudget?.domainQuote;
  if (!quote) return null;
  return <section className="application-payment-domain-quote"><h3>{translate("connect.domainQuote.title")}</h3><dl>
    <dt>{translate("connect.domainQuote.name")}</dt><dd><code>{quote.name}</code></dd>
    <dt>{translate("connect.domainQuote.term")}</dt><dd>{quote.years}</dd>
    <dt>{translate("connect.domainQuote.amount")}</dt><dd>{quote.amount} sat</dd>
    <dt>{translate("connect.domainQuote.stopHeight")}</dt><dd>{quote.stopHeight}</dd>
    <dt>{translate("connect.domainQuote.buyer")}</dt><dd><code>{shortenHex(quote.buyerPublicKeyHex)}</code></dd>
    <dt>{translate("connect.domainQuote.publisher")}</dt><dd><code>{shortenHex(quote.publisherAddress)}</code>{quote.publisherPublicKeyHex ? <><br /><code>{shortenHex(quote.publisherPublicKeyHex)}</code></> : null}</dd>
  </dl>
    <p className={quote.verified ? undefined : "application-warning"}>{translate(quote.verified ? "connect.domainQuote.verified" : "connect.domainQuote.unverified")}</p>
  </section>;
}

/** 域名订单结构化事实：仅订单标识，业务内容不能由标记本身确认。 */
function DomainOrderExplanation({ command }: { command: ProtocolCommandRecord }) {
  const { t: translate } = usePluginI18n();
  const order = command.paymentBudget?.domainOrder;
  if (!order) return null;
  return <section className="application-payment-domain-order"><h3>{translate("connect.domainOrder.title")}</h3><dl>
    <dt>{translate("connect.domainOrder.id")}</dt><dd><code>{shortenHex(order.orderId)}</code></dd>
  </dl>
    <p className="application-warning">{translate("connect.domainOrder.note")}</p>
  </section>;
}

function PaymentDecisionDetails({ command }: { command: ProtocolCommandRecord }) {
  const { t } = usePluginI18n();
  const audit = command.authorization;
  if (!command.paymentBudget || !audit?.planDigest) return null;
  return <dl className="protocol-popup__list">
    <dt>{t("connect.activity.detailAuthorization")}</dt>
    <dd>{t(audit.basis === "payment-budget" ? "connect.payment.auto" : audit.basis === "manual-reset" ? "connect.command.approveReset" : "connect.permission.manual")}</dd>
    {audit.hasData && audit.dataPublicationSource && <>
      <dt>{t("connect.details.dataPublication")}</dt>
      <dd>{t(audit.dataPublicationAllowed ? "connect.details.dataEffectiveOn" : "connect.details.dataEffectiveOff")} · {t(audit.dataPublicationSource === "global" ? "connect.details.limitSourceGlobal" : "connect.details.limitSourceOverride")}</dd>
    </>}
    <dt>{t("connect.payment.budget.cumulativeBefore")}</dt><dd>{audit.cumulativeBeforeSats} sat</dd>
    <dt>{t("connect.payment.budget.cumulativeAfter")}</dt><dd>{audit.cumulativeAfterSats} sat</dd>
  </dl>;
}

export function ApplicationRequestDetails({ command }: { command: ProtocolCommandRecord }) {
  return <>
    {command.seedHashHex && <dl className="protocol-popup__list"><FileSeedHashDetails seedHashHex={command.seedHashHex} /></dl>}
    {command.textSummary && <p>{command.textSummary}</p>}
    <PaymentPreviewDetails command={command} readOnly />
    <MapPublicationExplanation command={command} />
    <PaymentDecisionDetails command={command} />
    <DomainQuoteExplanation command={command} />
    <DomainOrderExplanation command={command} />
  </>;
}

function FileSeedHashDetails({ seedHashHex }: { seedHashHex?: string }) {
  const { t: translate } = usePluginI18n();
  if (!seedHashHex) return null;
  return <>
    <dt>{translate("connect.command.seedHash")}</dt>
    <dd><code>{seedHashHex}</code></dd>
  </>;
}

function PaymentPreviewDetails({ command, readOnly = false }: { command: ProtocolCommandRecord; readOnly?: boolean }) {
  const { t: translate } = usePluginI18n();
  const payment = command.paymentPreview;
  if (!payment) {
    // 终止历史只保留脱敏摘要：展示金额与脚本摘要，不再展示脚本正文。
    const summary = command.paymentPreviewSummary;
    if (!summary) return null;
    return <section className="application-payment-preview"><h3>{translate("connect.payment.preview.title")}</h3><dl>
      <dt>{translate("connect.payment.preview.origin")}</dt><dd>{summary.appName}<br /><code>{summary.origin}</code></dd>
      <dt>{translate("connect.payment.preview.amount")}</dt><dd>{summary.businessTotalSats} sat</dd>
      <dt>{translate("connect.payment.preview.fee")}</dt><dd>{summary.feeSats} sat</dd>
      <dt>{translate("connect.payment.preview.spend")}</dt><dd>{summary.totalSpendSats} {translate("connect.payment.preview.includingFees")}</dd>
      <dt>{translate("connect.payment.preview.digest")}</dt><dd><code>{summary.planDigest}</code></dd>
    </dl>
      <div className="application-payment-outputs"><h4>{translate("connect.payment.preview.outputs")}</h4><ol>
        {summary.outputs.map((output, index) => <li key={output.vout ?? index} data-output-role={output.role} data-output-index={output.vout ?? index}>
          <div><strong>#{output.vout}</strong> [{output.role}] {output.valueSats} sat · <code>{output.scriptSha256}</code></div>
        </li>)}
      </ol></div>
    </section>;
  }
  const businessTotal = (() => {
    try { return BigInt((payment as { businessTotalSats?: string }).businessTotalSats ?? "0").toString(); }
    catch { return "0"; }
  })();
  const fee = (() => {
    try { return BigInt(payment.feeSats).toString(); } catch { return payment.feeSats; }
  })();
  const change = (() => {
    try { return BigInt(payment.changeAmountSats).toString(); } catch { return payment.changeAmountSats; }
  })();
  const actualSpend = (() => {
    try { return (BigInt(businessTotal) + BigInt(payment.feeSats)).toString(); } catch { return businessTotal; }
  })();
  const outputs = Array.isArray((payment as { outputs?: unknown }).outputs) ? (payment as { outputs: Array<{ vout: number; scriptHex: string; valueSats: string; role: string }> }).outputs : [];
  return <section className="application-payment-preview"><h3>{translate("connect.payment.preview.title")}</h3><dl>
    <dt>{translate("connect.payment.preview.origin")}</dt><dd>{payment.appName}<br /><code>{payment.origin}</code></dd>
    <dt>{translate("connect.payment.preview.publisher")}</dt><dd><code>{payment.publisherPublicKeyHex}</code></dd>
    <dt>{translate("connect.payment.preview.amount")}</dt><dd>{businessTotal} sat</dd>
    <dt>{translate("connect.payment.preview.fee")}</dt><dd>{fee} sat</dd>
    <dt>{translate("connect.payment.preview.change")}</dt><dd>{change} sat</dd>
    <dt>{translate("connect.payment.preview.spend")}</dt><dd>{actualSpend} {translate("connect.payment.preview.includingFees")}</dd>
    <dt>{readOnly ? translate("connect.payment.preview.digest") : translate("connect.payment.preview.approvePlan")}</dt><dd><code>{(payment as { planDigest?: string }).planDigest ?? ""}</code></dd>
  </dl>
    <div className="application-payment-outputs">
      <h4>{translate("connect.payment.preview.outputs")}</h4>
      <ol>
        {outputs.map((output, index) => (
          <li key={output.vout ?? index} data-output-role={output.role} data-output-index={output.vout ?? index}>
            <PaymentOutputExplanation output={output} assetId={command.assetId} />
          </li>
        ))}
      </ol>
    </div>
    {!readOnly && <p className="application-warning">{translate("connect.payment.preview.warning")}</p>}
  </section>;
}

function PaymentOutputExplanation({ output, assetId }: { output: { vout: number; scriptHex: string; valueSats: string; role: string }; assetId?: P2pkhTransferAssetId }) {
  const { t: translate } = usePluginI18n();
  const scriptHex = (output.scriptHex ?? "").toLowerCase();
  const amountText = `${output.valueSats} sat`;
  const interpreted = interpretOutputScript(scriptHex, output.valueSats, translate, assetId);
  return <div className="application-payment-output">
    <div><strong>#{output.vout}</strong> [{output.role}] [{interpreted.kindLabel}] {amountText}</div>
    <div>{interpreted.detail}</div>
    <div>{translate("connect.payment.preview.script")} <code>{scriptHex}</code></div>
  </div>;
}

function interpretOutputScript(scriptHex: string, valueSats: string, t: ReturnType<typeof usePluginI18n>["t"], assetId?: P2pkhTransferAssetId): { kindLabel: string; detail: React.ReactNode } {
  const amountText = t("connect.payment.output.amount", { amount: `${valueSats} sat` });
  const amountSats = Number(valueSats);
  const amount = Number.isSafeInteger(amountSats) ? amountSats : 0;
  try {
    const interpreted = interpretLockingScript(scriptHex, amount);
    if (interpreted.kind === "p2pkh") {
      return { kindLabel: "P2PKH", detail: <>{t("connect.payment.output.address")} <code>{assetId === "bsv-testnet" ? interpreted.addressTestnet : interpreted.addressMainnet}</code> · {amountText}</> };
    }
    if (interpreted.kind === "p2pk") {
      return { kindLabel: "P2PK", detail: <>{t("connect.payment.output.publicKey")} <code>{interpreted.publicKeyHex}</code> · {amountText}</> };
    }
    if (interpreted.kind === "multisig") {
      return { kindLabel: t("connect.payment.output.multisig", { required: interpreted.m, total: interpreted.n }), detail: <>{t("connect.payment.output.signatures", { count: interpreted.m })} · {t("connect.payment.output.keys")} <code>{interpreted.publicKeysHex.join(", ")}</code> · {amountText}</> };
    }
    if (interpreted.kind === "op_return") {
      return { kindLabel: t("connect.payment.output.data"), detail: <>{t("connect.payment.output.data")} <code>{interpreted.dataHex || t("connect.payment.output.empty")}</code>{interpreted.dataText ? <> ({t("connect.payment.output.dataText", { text: interpreted.dataText })})</> : null} · {amountText}</> };
    }
  } catch {
    // 按未知脚本展示，不误导。
  }
  return { kindLabel: t("connect.payment.output.unknown"), detail: <>{t("connect.payment.output.unknownUsage")} · {amountText}</> };
}

/* ============== queued 卡（已确认，等待执行） ============== */

function QueuedCardBody({
  t,
  command,
  service
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
  service: ConnectService;
}) {
  return (
    <>
      <PageHeader
        title={t("connect.feed.queued.title", { defaultValue: "已确认，等待执行" })}
        description={t(`connect.confirm.method.${command.method}`, { defaultValue: command.method })}
      />
      <RequestSummary t={t} command={command} />

    </>
  );
}

/* ============== 执行中卡 ============== */

function ExecutingCardBody({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  return (
    <>
      <PageHeader
        title={t("connect.confirm.title", { defaultValue: "确认请求" })}
        description={t("connect.executing", { defaultValue: "处理中…" })}
      />
      <RequestSummary t={t} command={command} />
    </>
  );
}

/* ============== 只读 summary（历史卡片 + 终态卡片） ============== */

function ReadOnlyBody({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  const { t: translate } = usePluginI18n();
  const { t: displayText, language } = usePluginI18n();
  return (
    <dl>
      <dt>{t("connect.feed.origin", { defaultValue: "来源站点" })}</dt>
      <dd>
        <code>{command.origin}</code>
      </dd>
      <dt>{t("connect.feed.requestId", { defaultValue: "请求 id" })}</dt>
      <dd>
        <code>{command.requestId}</code>
      </dd>
      <FileSeedHashDetails seedHashHex={command.seedHashHex} />
      {command.textSummary ? (
        <>
          <dt>{t("connect.feed.text", { defaultValue: "提示文案" })}</dt>
          <dd>{command.textSummary}</dd>
        </>
      ) : null}
      {command.claimsSummary.length > 0 ? (
        <>
          <dt>{t("connect.feed.claims", { defaultValue: "请求的 claims" })}</dt>
          <dd>
            <ul>
              {command.claimsSummary.map((c) => (
                <li key={c}>
                  <code>{c}</code>
                </li>
              ))}
            </ul>
          </dd>
        </>
      ) : null}
      {command.contentType ? (
        <>
          <dt>{t("connect.feed.contentType", { defaultValue: "内容类型" })}</dt>
          <dd>
            <code>{command.contentType}</code>（{command.payloadSize} bytes）
          </dd>
        </>
      ) : null}
      {command.assetId ? (
        <>
          <dt>{t("connect.feed.asset", { defaultValue: "资产" })}</dt>
          <dd>
            <code>{formatAssetLabel(command.assetId)}</code>
          </dd>
        </>
      ) : null}
      {command.recipientAddress ? (
        <>
          <dt>{t("connect.feed.recipient", { defaultValue: "收款地址" })}</dt>
          <dd>
            <code>{command.recipientAddress}</code>
          </dd>
        </>
      ) : null}
      {command.amountSatoshis !== undefined ? (
        <>
          <dt>{t("connect.feed.amount", { defaultValue: "金额" })}</dt>
          <dd>
            <code>{command.amountSatoshis}</code> sats
          </dd>
        </>
      ) : null}
      {command.action ? (
        <>
          <dt>{t("connect.feed.action", { defaultValue: "动作" })}</dt>
          <dd>
            <code>{command.action}</code>
          </dd>
        </>
      ) : null}
      {command.counterpartyPublicKeyHex ? (
        <>
          <dt>{t("connect.feed.counterparty", { defaultValue: "对端公钥" })}</dt>
          <dd>
            <code>{formatShortPublicKey(command.counterpartyPublicKeyHex)}</code>
          </dd>
        </>
      ) : null}
      {command.operationId ? (
        <>
          <dt>{t("connect.feed.operationId", { defaultValue: "操作 id" })}</dt>
          <dd>
            <code>{command.operationId}</code>
          </dd>
        </>
      ) : null}
      {command.autoApproved ? (
        <>
          <dt>{t("connect.feed.autoApproved", { defaultValue: "自动通过" })}</dt>
          <dd>
            <code>yes</code>
          </dd>
        </>
      ) : null}
      {/* 施工单 2026-06-28 002 硬切换：owner 唯一真值 = `ownerPublicKeyHex`。
          业务方法（除 connect.login）展示"该 request 所属 session owner 公钥"；
          connect.login 记录上 ownerPublicKeyHex 在用户点确认时落定。 */}
      <dt>{t("connect.feed.ownerKey", { defaultValue: "owner 公钥" })}</dt>
      <dd>
        <code>{command.ownerPublicKeyHex || "n/a"}</code>
      </dd>
      {command.walletPublicKeyHex ? (
        <>
          <dt>{t("connect.feed.walletPublicKeyHex", { defaultValue: "session id" })}</dt>
          <dd>
            <code>{command.walletPublicKeyHex}</code>
          </dd>
        </>
      ) : null}
      {command.paymentStatus ? <><dt>{translate("connect.payment.preview.result")}</dt><dd>{command.paymentStatus === "accepted" || command.paymentStatus === "already_known" ? translate("connect.payment.execution.acceptedDetail") : command.paymentStatus === "not_signed" ? translate("connect.payment.execution.notSigned") : command.paymentStatus === "failed" ? translate("connect.payment.execution.failedShort") : translate("connect.payment.execution.verify")} · {command.paymentStatus}</dd></> : null}
      {command.errorCode ? (
        <>
          <dt>{t("connect.feed.error", { defaultValue: "错误" })}</dt>
          <dd>
            <code>{command.errorCode}</code>: {command.errorMessage}
          </dd>
        </>
      ) : null}
      {command.failureReason ? (
        <>
          <dt>{t("connect.feed.failureReason", { defaultValue: "本地原因" })}</dt>
          <dd>
            <code>{command.failureReason}</code>
          </dd>
        </>
      ) : null}
      <dt>{t("connect.feed.timeline", { defaultValue: "时间" })}</dt>
      <dd>
        {displayText("connect.command.created", { date: new Date(command.createdAt).toLocaleString(language()) })}
        <br />
        {displayText("connect.command.updated", { date: new Date(command.updatedAt).toLocaleString(language()) })}
        {command.finishedAt > 0 ? (
          <>
            <br />
            {displayText("connect.command.finished", { date: new Date(command.finishedAt).toLocaleString(language()) })}
          </>
        ) : null}
      </dd>
    </dl>
  );
}

/* ============== 倒计时 badge ============== */

function CountdownBadge({
  t,
  remainingSeconds
}: {
  t: (key: string, values?: { defaultValue?: string; seconds?: number }) => string;
  remainingSeconds: number | null;
}) {
  if (remainingSeconds === null) return null;
  return (
    <span className="protocol-popup__countdown" aria-live="polite">
      {t("connect.countdown.remaining", {
        defaultValue: `剩余 ${remainingSeconds} 秒`,
        seconds: remainingSeconds
      })}
    </span>
  );
}

/* ============== 命令摘要 ============== */

function RequestSummary({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  return (
    <dl className="protocol-popup__list">
      <dt>{t("connect.feed.method", { defaultValue: "方法" })}</dt>
      <dd>
        <span>{operationText(t, command.method)}</span>
      </dd>
      <dt>{t("connect.feed.origin", { defaultValue: "来源站点" })}</dt>
      <dd>
        <code>{command.origin}</code>
      </dd>
      <FileSeedHashDetails seedHashHex={command.seedHashHex} />
      {command.textSummary ? (
        <>
          <dt>{t("connect.feed.text", { defaultValue: "提示文案" })}</dt>
          <dd>{command.textSummary}</dd>
        </>
      ) : null}
    </dl>
  );
}

/* ============== 确认详情（方法特定） ============== */

function ConfirmDetails({
  t,
  command
}: {
  t: (key: string, values?: { defaultValue?: string }) => string;
  command: ProtocolCommandRecord;
}) {
  // 历史持久化的 command 不带 params（安全），所以读 params 的 detail 路径
  // 仅适用于活跃卡。这里直接复用 summary 文本与摘要字段。
  const params = command as unknown as { params?: Record<string, unknown> };
  const p = (params.params ?? {}) as Record<string, unknown>;
  const method = command.method;
  const aud = (p.aud as string | undefined) ?? null;
  const text = (p.text as string | undefined) ?? "";
  const claims = Array.isArray(p.claims)
    ? (p.claims as unknown[]).filter((c): c is string => typeof c === "string")
    : [];
  const contentType = (p.contentType as string | undefined) ?? undefined;
  const contentField = p.content as { bytes?: { byteLength?: number } } | undefined;
  const cipherField = p.cipherbytes as { bytes?: { byteLength?: number } } | undefined;
  const contentBytes =
    typeof contentField?.bytes?.byteLength === "number"
      ? contentField.bytes.byteLength
      : typeof cipherField?.bytes?.byteLength === "number"
      ? cipherField.bytes.byteLength
      : 0;
  return (
    <>
      <RequestSummary t={t} command={command} />
      <dl className="protocol-popup__list">
        {aud ? (
          <>
            <dt>{t("connect.confirm.origin", { defaultValue: "来源站点" })}</dt>
            <dd>
              <code>{aud}</code>
            </dd>
          </>
        ) : null}
        {text ? (
          <>
            <dt>{t("connect.confirm.appText", { defaultValue: "应用自述（未经钱包核验）" })}</dt>
            <dd>{text}</dd>
          </>
        ) : null}
        {claims.length > 0 ? (
          <>
            <dt>{t("connect.confirm.claims", { defaultValue: "请求的 claims" })}</dt>
            <dd>
              <ul>
                {claims.map((c) => (
                  <li key={c}>
                    <code>{c}</code>
                  </li>
                ))}
              </ul>
            </dd>
          </>
        ) : null}
        {contentType ? (
          <>
            <dt>{t("connect.confirm.contentType", { defaultValue: "内容类型" })}</dt>
            <dd>
              <code>{contentType}</code>（{contentBytes} bytes）
            </dd>
          </>
        ) : null}
        {command.method === "intent.sign" || command.method === "identity.get" ? <>
          <dt>{t("connect.confirm.window", { defaultValue: "有效期" })}</dt>
          <dd>{t("connect.confirm.envelopeLifetime", { defaultValue: "自钱包签发时起 5 分钟" })}</dd>
        </> : null}
        {command.assetId ? (
          <>
            <dt>{t("connect.confirm.p2pkh.asset", { defaultValue: "资产" })}</dt>
            <dd>
              <code>{formatAssetLabel(command.assetId)}</code>
            </dd>
          </>
        ) : null}
        {command.recipientAddress ? (
          <>
            <dt>{t("connect.confirm.p2pkh.recipient", { defaultValue: "收款地址" })}</dt>
            <dd>
              <code>{command.recipientAddress}</code>
            </dd>
          </>
        ) : null}
        {command.amountSatoshis !== undefined ? (
          <>
            <dt>{t("connect.confirm.p2pkh.amount", { defaultValue: "金额" })}</dt>
            <dd>
              <code>{command.amountSatoshis}</code> sats
            </dd>
          </>
        ) : null}
        {method.startsWith("feepool.") && command.counterpartyPublicKeyHex ? (
        <>
          <dt>{t("connect.confirm.feepool.counterparty", { defaultValue: "对端公钥" })}</dt>
          <dd>
              <code>{formatShortPublicKey(command.counterpartyPublicKeyHex)}</code>
          </dd>
        </>
      ) : null}
      </dl>
    </>
  );
}
