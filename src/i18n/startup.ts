import { getLanguage, subscribe } from "@keymaster/runtime";
import { useSyncExternalStore } from "react";

// The startup and crash pages can render before the host's i18n service exists.
const messages = {
  cryptoUnavailable: ["This browser has no usable cryptography backend.", "当前浏览器没有可用的密码加密后端。"],
  cryptoHelp: ["Use HTTPS, localhost, or a browser that supports the local fallback.", "请使用 HTTPS、localhost，或升级到支持本地兼容后端的现代浏览器。"],
  currentHost: ["Current host", "当前主机"],
  restarting: ["Restarting the wallet…", "正在重新启动钱包…"],
  recheck: ["Check again", "重新检查"],
  updating: ["Waiting for the wallet background service to finish its current operation and update…", "正在等待钱包后台完成当前操作并更新…"],
  legacy: ["An older wallet background service is still running. Close all wallet tabs, then reopen the wallet.", "上一版钱包后台仍在运行。请关闭所有钱包标签页，再重新打开钱包。"],
  stalePage: ["This page does not match the current wallet release. Check again.", "当前页面版本与发布版本不一致，请重新检查。"],
  updatePending: ["The wallet background service has not finished checking for updates or updating. Wait a moment, then refresh this page to try again.", "钱包后台的版本检查或更新尚未完成。请稍后刷新此页面重试。"],
  devUpdate: ["Worker update available. Refresh the wallet.", "Worker 有更新，刷新钱包"],
  resetFailed: ["The reset did not finish. The wallet has restarted. Check your data and try again.", "重置未完成。钱包运行已重新启动，请检查数据后重试。"],
  resourceUnavailable: ["Startup data temporarily unavailable", "应用启动资源暂不可用"],
  resourceRecovering: ["Wallet storage is recovering. Startup data is not available yet. Try again shortly.", "存储运行时正在恢复，启动状态资源尚未注册。请稍后重试。"],
  startupReadFailed: ["Unable to read startup status", "无法读取应用启动状态"],
  startupReadRetry: ["Startup status could not be read. Try again.", "启动状态资源读取失败，请重试。"],
  startupBlocked: ["Startup blocked", "应用启动被阻止"],
  startupBlockedHelp: ["The runtime blocked access to startup status. Check the runtime and try again.", "启动状态资源被运行时阻止，应用尚未安全启动。请检查运行时后重试。"],
  startupEmpty: ["Startup status unavailable", "应用启动状态为空"],
  startupEmptyHelp: ["Startup returned no usable status, so the wallet state could not be confirmed. Try again.", "启动状态资源没有返回可用快照，无法安全判断钱包状态。请重试。"],
  assemblyFailed: ["Unable to initialize the wallet", "应用装配失败"],
  assemblyRetry: ["Wallet initialization failed. Try again.", "应用装配失败，请重试。"],
  storageRecovering: ["Recovering wallet storage…", "正在恢复钱包存储…"],
  storageRecoveringTitle: ["Storage is recovering", "存储运行时正在恢复"],
  storageRecoveringHelp: ["Storage status is temporarily unavailable. The current wallet state was preserved. Try again shortly.", "存储状态资源暂不可用，已保留当前钱包状态；请稍后重试。"],
  storageInconsistent: ["Inconsistent local wallet state", "本地钱包状态不一致"],
  storageInconsistentHelp: ["Startup could not confirm that local wallet data is intact. Try again.", "启动快照尚未确认本地钱包结构完整，不能继续装配。请重试。"],
  storageNotReady: ["Storage is not ready", "存储运行时未就绪"],
  storageNotReadyHelp: ["Storage is available, but its control service is not ready yet. Try again shortly.", "启动快照已确认存储可用，但存储控制能力尚未注册。请稍后重试。"],
  preparingIdentity: ["Preparing wallet identity…", "正在准备钱包身份…"],
  preparingServices: ["Preparing wallet services…", "正在准备钱包服务…"],
  readingWallet: ["Reading wallet status…", "正在读取钱包状态…"],
  retry: ["Retry", "重试"],
  crashTitle: ["could not start or continue", "启动/运行失败"],
  crashDescription: ["The wallet encountered an unrecoverable error in this browser and stopped running.", "当前浏览器本地运行时发生不可恢复错误。应用已退出正常运行路径，无法继续提供服务。"],
  diagnostic: ["Diagnostics", "诊断信息"],
  phase: ["Phase", "阶段"],
  time: ["Time", "时间"],
  scope: ["Scope", "范围"],
  source: ["Source", "来源"],
  origin: ["Application origin", "应用 origin"],
  unknown: ["Unknown", "未知"],
  summary: ["Summary", "摘要"],
  diagnosticDetails: ["View redacted diagnostics", "查看脱敏技术诊断"],
  copyDiagnostic: ["Copy diagnostics", "复制诊断信息"],
  copiedDiagnostic: ["Redacted diagnostics copied", "已复制脱敏诊断"],
  copyFailed: ["Copy failed. Select and copy the diagnostics manually.", "复制失败，请手动选择诊断文本"],
  refresh: ["Refresh page", "刷新页面"],
} as const;

type StartupMessage = keyof typeof messages;

export function startupText(key: StartupMessage): string {
  return messages[key][getLanguage() === "zh-CN" ? 1 : 0];
}

export function useStartupText(): typeof startupText {
  useSyncExternalStore(subscribe, getLanguage, () => "en");
  return startupText;
}
