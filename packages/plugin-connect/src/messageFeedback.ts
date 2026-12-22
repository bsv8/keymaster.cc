import { traceDev, type ApplicationConnections, type LaunchAppViewResult, type PageMessageSender } from "@keymaster/contracts";

type Translate = (key: string) => string;

export function reportLaunchExternal(message: PageMessageSender, result: LaunchAppViewResult, translate: Translate): void {
  if (!result.reusedExternal) return;
  message.show(translate("connect.appAction.openedExternallyTitle"), translate("connect.appAction.openedExternallyBody"));
}

/** 启动真实失败时发送本地化错误摘要，不显示底层异常原文。 */
export function reportLaunchFailure(message: PageMessageSender, translate: Translate, error: unknown): void {
  traceDev("connect.apps", "launch.failed", () => ({ error }));
  if (error instanceof Error && error.message.includes("已有相同应用在运行")) {
    message.show("已有相同应用在运行，请先关闭后再试。", "已有相同应用在运行，请先关闭后再试。");
    return;
  }
  message.show(translate("connect.appAction.openFailedTitle"), translate("connect.appAction.openFailed"));
}

/** 连接可能在点击和 Worker 处理之间结束，须等待跨窗口命令的实际结果。 */
export async function focusWithFeedback(host: Pick<ApplicationConnections, "focus">, message: PageMessageSender, connectionId: string, translate: Translate) {
  try {
    await host.focus(connectionId);
  } catch (error) {
    traceDev("connect.apps", "focus.failed", () => ({ error }));
    message.show(translate("connect.details.focusFailedTitle"), translate("connect.details.focusRetry"));
  }
}
