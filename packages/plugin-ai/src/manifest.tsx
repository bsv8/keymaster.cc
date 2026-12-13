import { createElement, type ComponentType } from "react";
import { ScopedPluginConsumerProvider, useInstanceActive } from "@keymaster/runtime";
import {
  APPLICATION_AI_TOOLS_CAPABILITY, BREADCRUMB_REGISTRY_CAPABILITY, BUSINESS_REGISTRY_CAPABILITY, CENTRAL_STORAGE_DECLARATIONS,
  BITFS_WINDOW_CAPABILITY, I18N_SERVICE_CAPABILITY, MSFILE_SERVICE_CAPABILITY, PAGE_UI_REGISTRY_CAPABILITY, PAGE_UI_RENDERER_CAPABILITY,
  STORAGE_FILE_CLIENTS_CAPABILITY, VAULT_LOCAL_SECRET_CAPABILITY, VAULT_WALLET_STATE_CAPABILITY,
  bindWalletIdentity, defineRuntimeUnitDependencies, type PluginContext, type PluginManifest, type PluginSetup, type WorkspaceResultView,
} from "@keymaster/contracts";
import { P2PKH_CAPABILITY } from "@keymaster/plugin-p2pkh";
import { createAiRepository } from "./repository.js";
import { AiRuntime } from "./runtime.js";
import { AiGate, AiSettings, Conversations, SessionActions, SessionList } from "./Ui.js";
import { Sandbox } from "./Sandbox.js";
import { object, string } from "./tools.js";
import "./styles.css";

export const aiPlugin = {
  id: "ai", name: "AI", description: "本地加密会话、浏览器直连供应商、动态工具和隔离的单文件结果。",
  i18n: { namespace: "ai", resources: {
    en: {
      "ai.error.https": "AI provider URLs must use HTTPS except on localhost.",
      "ai.error.credentials": "AI provider URLs cannot include credentials, a query or a fragment.",
      "ai.error.http": "AI provider request failed (HTTP {{status}}). Check the key, model, quota and cross-origin support.",
      "ai.error.invalidJson": "The AI provider returned an invalid JSON object.",
      "ai.error.provider": "The AI provider returned an error. Check the model and request settings.",
      "ai.error.modelList": "The provider model list is invalid. Enter a model name manually.",
      "ai.error.modelId": "The provider returned an invalid model ID.",
      "ai.error.selectModel": "Select a model.",
      "ai.error.invalidReply": "The AI provider returned no valid reply.",
      "ai.error.incompleteReply": "The AI reply is incomplete. Adjust the model output limit and try again.",
      "ai.error.tokenLimit": "The AI reply reached the output limit. Incomplete tool parameters were discarded.",
      "ai.error.blockedReply": "The AI provider returned no valid reply. The provider may have blocked it.",
      "ai.error.finishReason": "The AI reply ended early: {{reason}}",
      "ai.error.replySize": "The AI reply is invalid or too large.",
      "ai.error.emptyReply": "The AI provider returned an empty reply.",
      "ai.error.invalidTool": "The AI tool call has an invalid format.",
      "ai.error.toolArguments": "AI tool arguments must be a JSON object.",
      "ai.error.tabMissing": "This result tab is unavailable in the current conversation.",
      "ai.error.inactive": "The AI conversation is no longer active.",
      "ai.error.disabled": "AI is disabled.",
      "ai.error.operation": "The AI operation failed.",
      "ai.error.conversationMissing": "This AI conversation does not exist.",
      "ai.error.stopBeforeSwitch": "Stop the current reply before switching models.",
      "ai.error.stopBeforeRemove": "Stop this conversation first.",
      "ai.error.setup": "Configure a provider and select a model.",
      "ai.error.busy": "This conversation is still busy. Try again shortly.",
      "ai.error.toolLimit": "AI paused after several tool calls. Review the results before continuing.",
      "ai.error.aborted": "AI processing stopped. Operations already submitted remain in effect.",
      "ai.error.run": "AI processing failed.",
      "ai.error.tabExpired": "This result tab has expired.",
      "ai.error.feedbackLimit": "Feedback exceeds the 64 KB limit.",
      "ai.error.feedbackInvalid": "Feedback must include an action string and a values object.",
      "ai.result.frameTitle": "AI result: {{title}}",
      "ai.chat.code": "Code",
      "ai.chat.toolCallCount": "Tool calls: {{value1}}",
      "ai.settings.close": "Close",
      "ai.chat.copy": "Copy",
      "ai.chat.image": "Image",
      "ai.chat.waitResult": "Waiting for result",
      "ai.chat.processDetails": "Process details",
      "ai.chat.processCount": "Process entries: {{count}}",
      "ai.chat.messageCount": "Messages: {{count}}",
      "ai.chat.showAgain": "Open result again",
      "ai.result.generated": "AI-generated",
      "ai.chat.copied": "Copied",
      "ai.chat.copyUnsupported": "Clipboard access is unavailable. Select and copy the text manually.",
      "ai.chat.resultUnavailable": "Result unavailable",
      "ai.chat.arguments": "Arguments",
      "ai.chat.result": "Result",
      "ai.chat.processing": "Working…",
      "ai.chat.modelLoadFailed": "Could not load models",
      "ai.chat.selectModel": "Select model",
      "ai.chat.configureProvider": "Configure an AI provider",
      "ai.chat.selectAiModel": "Select AI model",
      "ai.chat.reasoning": "Reasoning effort",
      "ai.chat.reasoningUnavailable": "Supported reasoning levels are unavailable. Using the model default.",
      "ai.chat.defaultReasoning": "Default reasoning",
      "ai.chat.toolsToggle": "Toggle AI tools",
      "ai.chat.tools": "Tools",
      "ai.chat.stop": "Stop",
      "ai.chat.closeModel": "Close model picker",
      "ai.chat.provider": "AI provider",
      "ai.chat.model": "AI model",
      "ai.chat.modelSearch": "Search or enter a model name",
      "ai.chat.loadingModels": "Loading models…",
      "ai.chat.modelList": "Models",
      "ai.chat.refreshModels": "Refresh list",
      "ai.chat.useModel": "Use this model",
      "ai.chat.noProvider": "No AI provider configured.",
      "ai.chat.providerSettings": "AI provider settings",
      "ai.chat.toolSettings": "AI tool settings",
      "ai.chat.aiTools": "AI tools",
      "ai.chat.closeTools": "Close tool settings",
      "ai.chat.available": "Available",
      "ai.chat.offline": "Offline",
      "ai.chat.saving": "Encrypting and saving…",
      "ai.chat.moreSettings": "More AI settings",
      "ai.chat.searchSessions": "Search conversations",
      "ai.chat.deleteNamed": "Delete conversation {{value1}}",
      "ai.chat.deleteConfirm": "Delete this conversation and its saved HTML results?",
      "ai.chat.start": "Start an AI conversation",
      "ai.chat.newSession": "New conversation",
      "ai.chat.messages": "AI conversation messages",
      "ai.chat.greeting": "How can I help?",
      "ai.chat.latest": "Jump to latest message",
      "ai.chat.sessionProviderMissing": "This conversation’s provider is not configured.",
      "ai.chat.configure": "Configure AI",
      "ai.chat.sendToAi": "Send to AI",
      "ai.chat.message": "Message…",
      "ai.chat.send": "Send",
      "ai.result.navigated": "The page navigated and its interaction channel closed. Reopen the result to continue.",
      "ai.result.notReady": "The result page is still loading. Reopen it to try again.",
      "ai.result.tooMany": "Interaction limit reached. Reopen the result to continue.",
      "ai.result.wait": "Wait for the current submission to finish.",
      "ai.result.submitting": "Submitting to the conversation…",
      "ai.result.accepted": "The wallet received your submission.",
      "ai.result.submitError": "Submission failed",
      "ai.result.submitFailed": "Submission failed: {{value1}}",
      "ai.result.channelFailed": "Could not open the interaction channel: {{value1}}",
      "ai.result.sandboxHint": "This result opens in isolation. Keep passwords and private keys out of it.",
      "ai.result.back": "Back to conversation",
      "ai.result.processingFailed": "AI processing failed: {{value1}}",
      "ai.result.processing": "The conversation received your submission and is still processing it.",
      "ai.result.finished": "Processing finished. See the conversation for the result.",
      "ai.result.privacy": "Input stays local until you submit it to the AI provider. Reopening the result runs its scripts again.",
      "ai.settings.global": "Enable AI for this wallet in the current browser. Turning it off keeps your settings and conversation history.",
      "ai.settings.toggleFailed": "Could not save the AI setting. Reload and try again.",
      "ai.settings.enable": "Enable AI",
      "ai.settings.https": "Providers must use HTTPS except on localhost.",
      "ai.settings.urlCredentials": "The URL cannot contain credentials, a query or a fragment.",
      "ai.settings.required": "Enter a name and an API key.",
      "ai.settings.onboarding": "Set up AI (optional)",
      "ai.settings.description": "The wallet encrypts keys and conversations locally. Your browser connects directly to the provider you choose.",
      "ai.settings.saving": "Encrypting and saving settings…",
      "ai.settings.privacy": "Your chosen AI provider may receive chat messages, page submissions and wallet or BitFS information from tools. Review its privacy policy. Keys, chats and results are stored locally with encryption. Your browser connects directly to the provider.",
      "ai.settings.switchNotice": "After you switch providers, your next message sends the full conversation context to the new provider.",
      "ai.settings.provider": "Provider",
      "ai.settings.providerHelp": "Preset providers only require an API key. Custom providers let you specify an API format and URL. Availability depends on the provider, model, API key and cross-origin support. The wallet does not proxy providers that block browser access.",
      "ai.settings.add": "Add",
      "ai.settings.noProviders": "No providers yet. Select Add to set one up.",
      "ai.settings.edit": "Edit",
      "ai.settings.delete": "Delete",
      "ai.settings.editProvider": "Edit provider",
      "ai.settings.addProvider": "Add provider",
      "ai.settings.providerFields": "Preset providers only require an API key. Custom providers require a name, API format and URL.",
      "ai.settings.customProvider": "Custom provider",
      "ai.settings.name": "Name",
      "ai.settings.apiFormat": "API format",
      "ai.settings.baseUrl": "API base URL",
      "ai.settings.saveChanges": "Save changes",
      "ai.settings.systemPrompt": "System prompt",
      "ai.settings.promptHint": "Applies to new conversations. Existing conversations keep their original prompt.",
      "ai.settings.savePrompt": "Save prompt",
      "ai.settings.resetPrompt": "Reset to default prompt",
      "ai.settings.tools": "Tool settings",
      "ai.settings.toolsHelp": "Enable tools individually. AI can only call enabled tools. The tools_refresh tool stays enabled to refresh the list.",
      "ai.settings.available": "Available",
      "ai.settings.offline": "Offline",
      "ai.settings.finish": "Finish and open wallet",
      "ai.settings.skip": "Skip and open wallet",
      "ai.settings.newSession": "＋ New",
    },
    "zh-CN": {
      "ai.error.https": "AI 地址必须使用 HTTPS（本机除外）",
      "ai.error.credentials": "AI 地址不能含凭据、查询参数或片段",
      "ai.error.http": "AI 供应商请求失败（HTTP {{status}}）；请检查密钥、模型、额度和跨域支持",
      "ai.error.invalidJson": "AI 供应商返回了无效 JSON 对象",
      "ai.error.provider": "AI 供应商返回错误；请检查模型及请求配置",
      "ai.error.modelList": "供应商模型列表格式无效，可手动输入模型名称",
      "ai.error.modelId": "供应商返回的模型标识无效",
      "ai.error.selectModel": "请选择模型",
      "ai.error.invalidReply": "AI 未返回有效回复",
      "ai.error.incompleteReply": "AI 回复未完成，请调整模型输出限制后重试",
      "ai.error.tokenLimit": "AI 回复达到输出上限，未保存不完整工具参数",
      "ai.error.blockedReply": "AI 未返回有效回复（可能被供应商拦截）",
      "ai.error.finishReason": "AI 回复未完整结束：{{reason}}",
      "ai.error.replySize": "AI 回复格式无效或过大",
      "ai.error.emptyReply": "AI 返回了空回复",
      "ai.error.invalidTool": "AI 工具调用格式无效",
      "ai.error.toolArguments": "AI 工具参数必须是 JSON 对象",
      "ai.error.tabMissing": "该 Tab 不属于本会话或不存在",
      "ai.error.inactive": "AI 会话已失效",
      "ai.error.disabled": "AI 已关闭",
      "ai.error.operation": "AI 操作失败",
      "ai.error.conversationMissing": "AI 会话不存在",
      "ai.error.stopBeforeSwitch": "请先停止当前回复再切换模型",
      "ai.error.stopBeforeRemove": "请先停止该会话",
      "ai.error.setup": "请配置供应商并选择模型",
      "ai.error.busy": "该会话正在处理，请稍后再提交",
      "ai.error.toolLimit": "本轮工具调用较多，已暂停；请检查结果后再继续",
      "ai.error.aborted": "AI 执行已停止；已提交的业务操作不因此回滚",
      "ai.error.run": "AI 执行失败",
      "ai.error.tabExpired": "结果 Tab 已失效",
      "ai.error.feedbackLimit": "反馈太大（最多 64KB）",
      "ai.error.feedbackInvalid": "反馈必须包含 action 字符串和 values 对象",
      "ai.result.frameTitle": "AI 结果：{{title}}",
      "ai.chat.code": "代码",
      "ai.chat.toolCallCount": "{{value1}} 次工具调用",
      "ai.settings.close": "关闭",
      "ai.chat.copy": "复制",
      "ai.chat.image": "图片",
      "ai.chat.waitResult": "等待结果",
      "ai.chat.processDetails": "过程详情",
      "ai.chat.processCount": "{{count}} 条过程记录",
      "ai.chat.messageCount": "{{count}} 条消息",
      "ai.chat.showAgain": "重新展示",
      "ai.result.generated": "AI 生成",
      "ai.chat.copied": "已复制",
      "ai.chat.copyUnsupported": "浏览器不支持剪贴板，请手动选择并复制",
      "ai.chat.resultUnavailable": "结果不可用",
      "ai.chat.arguments": "参数",
      "ai.chat.result": "结果",
      "ai.chat.processing": "正在处理…",
      "ai.chat.modelLoadFailed": "模型列表加载失败",
      "ai.chat.selectModel": "选择模型",
      "ai.chat.configureProvider": "配置 AI 供应商",
      "ai.chat.selectAiModel": "选择 AI 模型",
      "ai.chat.reasoning": "思考深度",
      "ai.chat.reasoningUnavailable": "未取得该模型支持的思考档位，使用模型默认值",
      "ai.chat.defaultReasoning": "默认思考",
      "ai.chat.toolsToggle": "AI 工具开关",
      "ai.chat.tools": "工具",
      "ai.chat.stop": "停止",
      "ai.chat.closeModel": "关闭模型选择",
      "ai.chat.provider": "AI 供应商",
      "ai.chat.model": "AI 模型",
      "ai.chat.modelSearch": "搜索或输入模型名称",
      "ai.chat.loadingModels": "正在加载模型…",
      "ai.chat.modelList": "模型列表",
      "ai.chat.refreshModels": "刷新列表",
      "ai.chat.useModel": "使用此模型",
      "ai.chat.noProvider": "尚未配置 AI 供应商。",
      "ai.chat.providerSettings": "AI 供应商设置",
      "ai.chat.toolSettings": "AI 工具设置",
      "ai.chat.aiTools": "AI 工具",
      "ai.chat.closeTools": "关闭工具设置",
      "ai.chat.available": "可用",
      "ai.chat.offline": "离线",
      "ai.chat.saving": "正在加密保存…",
      "ai.chat.moreSettings": "更多 AI 设置",
      "ai.chat.searchSessions": "查询会话",
      "ai.chat.deleteNamed": "删除会话 {{value1}}",
      "ai.chat.deleteConfirm": "删除该会话及保存的结果 HTML？",
      "ai.chat.start": "开始一个 AI 会话",
      "ai.chat.newSession": "新建会话",
      "ai.chat.messages": "AI 会话消息",
      "ai.chat.greeting": "有什么可以帮你？",
      "ai.chat.latest": "回到最新消息",
      "ai.chat.sessionProviderMissing": "该会话的供应商未配置。",
      "ai.chat.configure": "配置 AI",
      "ai.chat.sendToAi": "发送给 AI",
      "ai.chat.message": "消息…",
      "ai.chat.send": "发送",
      "ai.result.navigated": "页面已导航，交互通道关闭；请点击重新展示",
      "ai.result.notReady": "结果页面尚未就绪，请点击重新展示",
      "ai.result.tooMany": "交互次数过多，请点击重新展示",
      "ai.result.wait": "请等待当前提交完成",
      "ai.result.submitting": "正在提交到所属会话…",
      "ai.result.accepted": "宿主已接收本次提交。",
      "ai.result.submitError": "提交失败",
      "ai.result.submitFailed": "提交失败：{{value1}}",
      "ai.result.channelFailed": "交互通道初始化失败：{{value1}}",
      "ai.result.sandboxHint": "隔离展示；不要输入密码或私钥",
      "ai.result.back": "返回所属会话",
      "ai.result.processingFailed": "AI 处理失败：{{value1}}",
      "ai.result.processing": "所属会话正在处理；已接收不代表处理完成",
      "ai.result.finished": "AI 已结束本轮处理；结果请查看所属会话。",
      "ai.result.privacy": "页面输入在本地处理，明确提交后才发送给 AI 供应商。重新打开会重新执行脚本。",
      "ai.settings.global": "全局开关，适用于当前浏览器的钱包系统。关闭不会删除配置或聊天记录。",
      "ai.settings.toggleFailed": "无法保存 AI 开关，请重新载入后重试。",
      "ai.settings.enable": "开启 AI",
      "ai.settings.https": "供应商必须使用 HTTPS（本机除外）",
      "ai.settings.urlCredentials": "地址不能含凭据、查询参数或片段",
      "ai.settings.required": "请填写名称和密钥",
      "ai.settings.onboarding": "设置 AI（可跳过）",
      "ai.settings.description": "本地加密保存密钥与聊天记录，浏览器直连所选供应商。",
      "ai.settings.saving": "正在加密保存设置…",
      "ai.settings.privacy": "隐私提示：聊天内容、页面提交内容及工具查询的钱包／BitFS 信息可能发送给所选 AI 供应商。请确认其隐私政策。密钥、聊天和结果仅在本地加密保存；浏览器直连供应商，不经过钱包代理。",
      "ai.settings.switchNotice": "切换会话供应商后，下次发送会把整个会话上下文提交给新供应商。",
      "ai.settings.provider": "供应商",
      "ai.settings.providerHelp": "固定供应商只需填写 API Key；定制供应商可配置调用格式和地址。实际可用性取决于跨域、密钥、模型及供应商策略，不支持跨域的服务不会自动代理。",
      "ai.settings.add": "添加",
      "ai.settings.noProviders": "暂无供应商，请点击右上添加。",
      "ai.settings.edit": "编辑",
      "ai.settings.delete": "删除",
      "ai.settings.editProvider": "编辑供应商",
      "ai.settings.addProvider": "添加供应商",
      "ai.settings.providerFields": "固定供应商只需填写 API Key；定制供应商需填写名称、调用格式和地址。",
      "ai.settings.customProvider": "定制供应商",
      "ai.settings.name": "名称",
      "ai.settings.apiFormat": "调用格式",
      "ai.settings.baseUrl": "API 基础地址",
      "ai.settings.saveChanges": "保存修改",
      "ai.settings.systemPrompt": "系统提示词",
      "ai.settings.promptHint": "仅用于下一新会话。已有会话保留原提示词。",
      "ai.settings.savePrompt": "保存提示词",
      "ai.settings.resetPrompt": "恢复默认提示词",
      "ai.settings.tools": "工具开关",
      "ai.settings.toolsHelp": "按工具分别启用；关闭后 AI 不再调用对应工具。tools_refresh 常开，用于刷新工具列表。",
      "ai.settings.available": "可用",
      "ai.settings.offline": "离线",
      "ai.settings.finish": "完成并进入钱包",
      "ai.settings.skip": "跳过，进入钱包",
      "ai.settings.newSession": "＋新建",
    },
  } },
  units: [{ id: "ai.window", runtime: "window-main", scopeKind: "owner-session", provides: [],
    storages: [CENTRAL_STORAGE_DECLARATIONS.aiState],
    dependencies: defineRuntimeUnitDependencies([
      { capability: STORAGE_FILE_CLIENTS_CAPABILITY, reason: "AI 本地加密数据" },
      { capability: VAULT_LOCAL_SECRET_CAPABILITY, reason: "按钱包身份封装密钥与会话" },
      { capability: VAULT_WALLET_STATE_CAPABILITY, reason: "绑定当前身份及运行世代" },
      { capability: PAGE_UI_REGISTRY_CAPABILITY, reason: "设置、会话和首启配置" },
      { capability: PAGE_UI_RENDERER_CAPABILITY, reason: "AI 结果工作区" },
      { capability: BUSINESS_REGISTRY_CAPABILITY, reason: "AI 设置入口" },
      { capability: BREADCRUMB_REGISTRY_CAPABILITY, reason: "AI 设置导航" },
      { capability: I18N_SERVICE_CAPABILITY, reason: "AI 页面语言上下文" },
      { capability: P2PKH_CAPABILITY, optional: true, reason: "钱包只读工具" },
      { capability: MSFILE_SERVICE_CAPABILITY, optional: true, reason: "MSFile 来源查询" },
      { capability: BITFS_WINDOW_CAPABILITY, optional: true, reason: "BitFS 设置与报价查询" },
      { capability: APPLICATION_AI_TOOLS_CAPABILITY, reason: "有效 Connect App 的动态工具" },
    ]),
  }],
} satisfies PluginManifest;

function owned<P extends object>(ctx: PluginContext, Component: ComponentType<P>, props: P) {
  return function Owned(extraProps: Partial<P>) {
    const active = useInstanceActive(ctx.consumer, ctx.scope);
    return active ? createElement(ScopedPluginConsumerProvider, { consumer: ctx.consumer, children: createElement(Component, { ...props, ...extraProps }) }) : null;
  };
}
export const aiSetup: PluginSetup = async ctx => {
  const state = ctx.capability(VAULT_WALLET_STATE_CAPABILITY).bind(ctx.consumer, ctx.scope);
  const identity = bindWalletIdentity(state);
  const assertActive = () => { ctx.scope.assertActive(); identity.assertActive(); };
  const network = () => { assertActive(); return identity.identity.bsvNetwork; };
  const repo = createAiRepository(ctx.capability(STORAGE_FILE_CLIENTS_CAPABILITY).bind(ctx.consumer, ctx.scope, CENTRAL_STORAGE_DECLARATIONS.aiState.purposeId), ctx.capability(VAULT_LOCAL_SECRET_CAPABILITY), assertActive, network);
  const page = ctx.capability(PAGE_UI_RENDERER_CAPABILITY);
  let result: { conversationId: string; view: WorkspaceResultView } | undefined;
  const runtime = new AiRuntime(repo, assertActive, (conversationId, artifact) => {
    assertActive(); runtime.assertEnabled();
    const Result = owned(ctx, Sandbox, { artifact, runtime, conversationId, onSubmit: payload => runtime.feedback(conversationId, artifact.id, payload), onBack: () => { runtime.select(conversationId); } });
    const view = page.openResult({ id: "ai-result", title: artifact.title, render: () => createElement(Result), onClose: () => { result = undefined; } });
    result = { conversationId, view };
  }, conversationId => {
    if (!conversationId || result?.conversationId === conversationId) result?.view.close();
  }, network);
  const unsubscribe = state.subscribe(() => { if (!identity.isActive()) runtime.dispose(); });
  ctx.scope.onRevoke(() => { unsubscribe(); runtime.dispose(); });
  try { await runtime.initialize(); } catch (error) { runtime.dispose(); unsubscribe(); throw error; }
    ctx.extension.registerSettingsReset?.(() => runtime.resetSettings());
  assertActive();
  const p2pkh = () => ctx.optionalCapability(P2PKH_CAPABILITY);
  const msfile = () => ctx.optionalCapability(MSFILE_SERVICE_CAPABILITY);
  const bitfs = () => ctx.optionalCapability(BITFS_WINDOW_CAPABILITY);
  runtime.tools.register({ id: "wallet_available_balance", source: "钱包", description: "查询 UTXO manager 当前可用余额投影（聪）；不主动刷新链。未知不是零。", parameters: object(), available: () => !!p2pkh(), execute: async () => {
    const service = p2pkh(); if (!service) throw new Error("钱包查询不可用");
    const result = await service.getFunds();
    return result.hasResult ? { hasResult: true, availableSatoshis: result.funds.availableSats, fundsVersion: result.funds.version, syncedAt: result.syncedAt } : { hasResult: false, availableSatoshis: null };
  } });
  runtime.tools.register({ id: "wallet_history", source: "钱包", description: "分页查询当前钱包链上交易历史。cursor 为上一页 nextCursor，不主动刷新。", parameters: object({ cursor: string(1000), limit: { type: "integer", minimum: 1, maximum: 100 } }), available: () => !!p2pkh(), execute: async args => {
    const service = p2pkh(); if (!service) throw new Error("钱包查询不可用");
    return service.listHistory({ cursor: args.cursor as string | undefined, limit: args.limit as number | undefined });
  } });
  runtime.tools.register({ id: "wallet_local_transactions", source: "钱包", description: "分页查询当前钱包本地提交，默认只返回尚未链上收敛的记录。结果 unknown 不等于付款失败，不应自动重试。", parameters: object({ cursor: string(1000), limit: { type: "integer", minimum: 1, maximum: 100 }, includeResolved: { type: "boolean" } }), available: () => !!p2pkh(), execute: async args => {
    const service = p2pkh(); if (!service) throw new Error("钱包查询不可用");
    return service.listLocalTransactions({ cursor: args.cursor as string | undefined, limit: args.limit as number | undefined, includeResolved: args.includeResolved as boolean | undefined });
  } });
  runtime.tools.register({ id: "wallet_transaction", source: "钱包", description: "按 txid 查询交易详情，可能请求链上服务；不会签名或转账。", parameters: object({ txid: string(64) }, ["txid"]), available: () => !!p2pkh(), execute: async args => {
    if (!/^[0-9a-f]{64}$/i.test(args.txid as string)) throw new Error("txid 必须是 64 位十六进制");
    const service = p2pkh(); if (!service) throw new Error("钱包查询不可用");
    return await service.getTransactionDetail({ txid: args.txid as string }) ?? { found: false };
  } });
  runtime.tools.register({ id: "bitfs_settings", source: "BitFS", description: "查询 BitFS 当前配置与定价，不修改、不购买。", parameters: object(), available: () => !!bitfs(), execute: async () => {
    const service = bitfs(); if (!service) throw new Error("BitFS 不可用");
    return service.getSettingsSnapshot();
  } });
  runtime.tools.register({ id: "msfile_stat", source: "MSFile", description: "按 Seed hash 查询本地与已配置 MSFile 供应商的文件名、大小、类型及可用性/报价；查询 hash 将发送给供应商，不读取付费内容或购买。", parameters: object({ seedHashHex: string(64) }, ["seedHashHex"]), available: () => !!msfile(), execute: async (args, context) => {
    if (!/^[0-9a-f]{64}$/i.test(args.seedHashHex as string)) throw new Error("Seed hash 必须是 64 位十六进制");
    const service = msfile(); if (!service) throw new Error("MSFile 不可用");
    return service.stat({ seedHashHex: args.seedHashHex as string, signal: context.signal });
  } });
  runtime.tools.register({ id: "bitfs_quotes", source: "BitFS", description: "读取已存在的 BitFS 内容需求和已验证报价；不发布需求，不启动购买。", parameters: object({ seedHashHex: string(64) }, ["seedHashHex"]), available: () => !!bitfs()?.getBitfsDemand, execute: async args => {
    if (!/^[0-9a-f]{64}$/i.test(args.seedHashHex as string)) throw new Error("Seed hash 必须是 64 位十六进制");
    const service = bitfs(); if (!service?.getBitfsDemand) throw new Error("BitFS 报价查询不可用");
    return service.getBitfsDemand(args.seedHashHex as string);
  } });
  runtime.tools.register({ id: "local_time", source: "实验", description: "返回设备当前 UTC 和本地时间及所在时区，不是可信外部授时。", parameters: object(), available: () => true, execute: async () => ({ utc: new Date().toISOString(), local: new Date().toString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) });
  runtime.tools.register({ id: "weather", source: "实验 · Open-Meteo", description: "按经纬度查询当前天气。请求位置将提交 Open-Meteo，不使用浏览器定位。", parameters: object({ latitude: { type: "number", minimum: -90, maximum: 90 }, longitude: { type: "number", minimum: -180, maximum: 180 } }, ["latitude", "longitude"]), available: () => true, execute: async (args, context) => {
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.search = new URLSearchParams({ latitude: String(args.latitude), longitude: String(args.longitude), current: "temperature_2m,weather_code,wind_speed_10m" }).toString();
    return fetchJson(url, context.signal);
  } });
  runtime.tools.register({ id: "market_price", source: "实验 · CoinGecko", description: "查询 BSV、BTC、ETH 的美元参考价（可选 bitcoin-sv/bitcoin/ethereum）；可能限流，不保证实时性。", parameters: object({ coin: string(30) }, ["coin"]), available: () => true, execute: async (args, context) => {
    if (!["bitcoin-sv", "bitcoin", "ethereum"].includes(args.coin as string)) throw new Error("不支持该资产");
    return fetchJson(new URL(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(args.coin as string)}&vs_currencies=usd&include_last_updated_at=true`), context.signal);
  } });
  const appTools = ctx.capability(APPLICATION_AI_TOOLS_CAPABILITY);
  const registrations = new Map<string, { signature: string; remove(): void }>();
  const syncAppTools = () => {
    if (!identity.isActive()) return;
    const current = appTools.list();
    const ids = new Set(current.map(tool => tool.id));
    for (const [id, registered] of registrations) if (!ids.has(id)) { registered.remove(); registrations.delete(id); }
    for (const item of current) {
      const signature = JSON.stringify([item.connectionId, item.definition]);
      if (registrations.get(item.id)?.signature === signature) continue;
      registrations.get(item.id)?.remove();
      const remove = runtime.tools.register({
        id: item.id, source: `App · ${item.applicationName}`,
        description: item.definition.description,
        parameters: item.definition.parameters as unknown as Record<string, unknown>,
        available: () => appTools.list().some(tool => tool.id === item.id && tool.connectionId === item.connectionId),
        execute: async (args, context) => {
          if (!appTools.list().some(tool => tool.id === item.id && tool.connectionId === item.connectionId)) throw new Error("原 App 工具连接已失效，请刷新工具");
          return appTools.invoke(item.id, args, context.signal);
        },
      });
      registrations.set(item.id, { signature, remove });
    }
  };
  const offTools = runtime.tools.subscribe(runtime.changed);
  const offApps = appTools.subscribe(syncAppTools);
  ctx.scope.onRevoke(() => { offApps(); offTools(); registrations.clear(); });
  syncAppTools();
  const ui = ctx.capability(PAGE_UI_REGISTRY_CAPABILITY).bind(ctx.consumer, ctx.scope).view;
  let framesRegistered = false;
  const syncEnabled = () => {
    assertActive();
    const enabled = runtime.settings.enabled;
    if (!enabled) runtime.disable();
    if (enabled === framesRegistered) return;
    framesRegistered = enabled;
    for (const [slot, Component] of [["ai-session-actions", SessionActions], ["ai-session-list", SessionList], ["ai-conversations", Conversations]] as const) {
      if (enabled) {
        const View = owned(ctx, Component, { runtime });
        ui.register({ id: slot, kind: "frame", slot, label: "AI", render: () => createElement(View) });
      } else ui.unregister(slot);
    }
  };
  const offEnabled = runtime.subscribe(syncEnabled);
  ctx.scope.onRevoke(offEnabled);
  syncEnabled();
  const Settings = owned(ctx, AiSettings, { runtime });
  ui.register({ id: "ai.settings", kind: "page", path: "/settings/ai", label: "AI", settingsPlacement: "embedded", render: () => createElement(Settings) });
  const Gate = owned(ctx, AiGate, { runtime, children: undefined as import("react").ReactNode });
  ui.register({ id: "ai.onboarding", kind: "frame", slot: "ai-onboarding", label: "AI", render: location => createElement(Gate, { children: location.children }) });
  ctx.capability(BUSINESS_REGISTRY_CAPABILITY).registerFeature("ai", "settings", { id: "ai.settings", label: "AI", order: 25, icon: "Sparkles", entry: { path: "/settings/ai", routeId: "ai.settings" } });
  ctx.capability(BREADCRUMB_REGISTRY_CAPABILITY).register({ id: "ai.settings", order: 100, match: path => path === "/settings/ai", resolve: () => [{ label: "设置" }, { label: "AI" }] });
  return () => { unsubscribe(); runtime.dispose(); };
};
async function fetchJson(url: URL, signal: AbortSignal) {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" });
  if (!response.ok) throw new Error(`外部 API 请求失败（HTTP ${response.status}）`);
  return response.json();
}
