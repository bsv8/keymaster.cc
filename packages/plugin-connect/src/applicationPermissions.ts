import type { ApplicationAuthorizationSettings, EffectiveApplicationAuthorizationSettings, ProtocolMethod } from "@keymaster/contracts";
import { assertAppPublicKeyHex } from "@keymaster/contracts";

/** Stable application identity; verified connections of the same App share grants. */
export function applicationKey(appPublicKeyHex: string): string {
  return assertAppPublicKeyHex(appPublicKeyHex);
}

/**
 * 许可主键：已验证发布身份的连接按 App 公钥归属（跨 origin/渠道/版本共享，
 * 同名或同源不同公钥不串用）。未验证身份直接拒绝，不回退来源键。
 */
export function permissionKeyFor(_transportOrigin: string, appPublicKeyHex?: string): string {
  return assertAppPublicKeyHex(appPublicKeyHex);
}

/** Only external Connect operations. No wallet-internal policy or funding approval is installed here. */
export const APPROVAL_METHODS = ["identity.get", "intent.sign", "cipher.encrypt", "cipher.decrypt", "payment.pay"] as const satisfies readonly ProtocolMethod[];
type ApplicationApprovalMethod = (typeof APPROVAL_METHODS)[number];

export function requiresApplicationApproval(method: ProtocolMethod): method is ApplicationApprovalMethod {
  return APPROVAL_METHODS.some(approvalMethod => approvalMethod === method);
}

/** 固定自动执行的方法：身份固定声明与加解密不再逐项许可（仍受连接/解锁/复核约束）。 */
export const FIXED_AUTO_METHODS = ["identity.get", "cipher.encrypt", "cipher.decrypt"] as const satisfies readonly ProtocolMethod[];

/** 策略归属键：网络 + 钱包公钥 + 已验证 App 公钥。 */
export function authorizationSettingsKey(network: "main" | "test", walletPublicKeyHex: string, appPublicKeyHex: string): string {
  return JSON.stringify(["keymaster.connect-authorization.v1", network, walletPublicKeyHex.toLowerCase(), assertAppPublicKeyHex(appPublicKeyHex).toLowerCase()]);
}

/** 新 App 的空持久记录：额度覆盖留空（跟随全局），仅累计与签名开关有初值。 */
export function defaultAuthorizationSettings(network: "main" | "test", walletPublicKeyHex: string, appPublicKeyHex: string): ApplicationAuthorizationSettings {
  const app = assertAppPublicKeyHex(appPublicKeyHex);
  return {
    key: authorizationSettingsKey(network, walletPublicKeyHex, app),
    network,
    walletPublicKeyHex: walletPublicKeyHex.toLowerCase(),
    appPublicKeyHex: app.toLowerCase(),
    singleLimitOverrideSats: null,
    cumulativeLimitOverrideSats: null,
    cumulativeUsedSats: "0",
    permanentIntentSignEnabled: false,
    revision: 0,
    updatedAt: 0,
  };
}

/** 按字段解析生效额度：显式覆盖优先（含显式 0），否则对应全局生效值。 */
export function resolveEffectiveLimits(
  stored: ApplicationAuthorizationSettings,
  global: { singleLimitSats: string; cumulativeLimitSats: string },
  globalRevision: number,
): EffectiveApplicationAuthorizationSettings {
  return {
    settings: stored,
    singleLimitSats: stored.singleLimitOverrideSats ?? global.singleLimitSats,
    cumulativeLimitSats: stored.cumulativeLimitOverrideSats ?? global.cumulativeLimitSats,
    singleLimitSource: stored.singleLimitOverrideSats !== null ? "override" : "global",
    cumulativeLimitSource: stored.cumulativeLimitOverrideSats !== null ? "override" : "global",
    globalRevision,
  };
}

/** 非负整数 sat 的规范十进制字符串校验（拒绝空、符号、小数与前导零折叠歧义）。 */
export function parseAuthorizationSats(value: string): bigint | null {
  if (!/^(0|[1-9][0-9]*)$/u.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export interface PaymentBudgetEvaluation {
  canAuto: boolean;
  overSingle: boolean;
  overCumulative: boolean;
  allowReset: boolean;
}

/** 与审批决定相关的授权事实（不含修订号）：无关设置变化不改变该比较结果。 */
export interface RelevantBudgetFacts {
  single: string;
  cumulative: string;
  used: string;
  singleSource: "override" | "global";
  cumulativeSource: "override" | "global";
}

export function relevantBudgetFacts(effective: EffectiveApplicationAuthorizationSettings): RelevantBudgetFacts {
  return {
    single: effective.singleLimitSats,
    cumulative: effective.cumulativeLimitSats,
    used: effective.settings.cumulativeUsedSats,
    singleSource: effective.singleLimitSource,
    cumulativeSource: effective.cumulativeLimitSource,
  };
}

export function sameRelevantBudgetFacts(a: RelevantBudgetFacts, b: RelevantBudgetFacts): boolean {
  return a.single === b.single && a.cumulative === b.cumulative && a.used === b.used &&
    a.singleSource === b.singleSource && a.cumulativeSource === b.cumulativeSource;
}

/** 本轮付款一旦进入人工审批，不再返回自动分支（失效重审只能再次人工确认）。 */
export function shouldAutoApprove(manualReviewStarted: boolean, canAuto: boolean): boolean {
  return !manualReviewStarted && canAuto;
}

/**
 * 跟随全局的刷新归并：用户已改勾选（dirty）时保留其选择，
 * 后台刷新不得覆盖尚未保存的编辑；未编辑时按存储覆盖状态同步。
 */
export function nextFollowGlobal(storedBothNull: boolean, dirtyFollowGlobal: boolean, current: boolean): boolean {
  return dirtyFollowGlobal ? current : storedBothNull;
}

/** 双额度纯决策：等于上限不算超额；任一上限为 0 时自动支付关闭；未知交易永不自动。 */
export function evaluatePaymentBudget(input: {
  actualSpendSats: bigint;
  singleLimitSats: bigint;
  cumulativeLimitSats: bigint;
  cumulativeUsedSats: bigint;
  known: boolean;
}): PaymentBudgetEvaluation {
  const overSingle = input.actualSpendSats > input.singleLimitSats;
  const overCumulative = input.cumulativeUsedSats + input.actualSpendSats > input.cumulativeLimitSats;
  const limitsEnabled = input.singleLimitSats > 0n && input.cumulativeLimitSats > 0n;
  return {
    canAuto: input.known && limitsEnabled && !overSingle && !overCumulative,
    overSingle,
    overCumulative,
    allowReset: input.cumulativeLimitSats > 0n && overCumulative,
  };
}
