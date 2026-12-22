import type { ProtocolCommandRecord, ProtocolMethod } from "./protocol.js";
import type { NetworkIdentity } from "./networkIdentity.js";

/** 面向用户的应用操作名称，不暴露协议方法标识。 */
export const APPLICATION_OPERATION_LABELS: Record<ProtocolMethod, string> = {
  "connect.login": "连接钱包", "connect.launch": "打开应用", "connect.logout": "断开连接", "apps.launch": "启动沙箱应用",
  "identity.get": "获取身份凭证", "intent.sign": "签名", "cipher.encrypt": "加密内容", "cipher.decrypt": "解密内容",
  "payment.pay": "付款", "payment.status": "查询付款结果",
  "feepool.prepare": "准备服务付款", "feepool.commit": "提交服务付款",
  "application.key": "获取应用密钥公钥", "application.sign_message": "使用应用密钥签署消息", "application.sign_payment": "使用应用密钥签署付款",
  "chain.get_height": "查询区块高度", "chain.list_script_history": "查询脚本交易历史",
  "chain.get_transaction": "查询链上交易", "chain.get_transactions": "批量查询链上交易", "chain.list_script_unspent": "查询脚本未花费输出", "chain.broadcast": "广播交易",
  "channel.publish": "发布消息", "channel.subscription_set": "更新订阅", "msfile.stat": "查看文件", "msfile.seed.read": "读取文件信息", "msfile.block.read": "读取文件内容",
  "bitfs.seller.status": "查询文件售卖状态", "msfile.import": "导入文件", "msfile.content.read": "读取本地文件", "bitfs.purchase": "购买文件",
  "bitfs.purchase.status": "查询文件读取状态",
  "bitfs.purchase.open": "打开文件读取任务",
  "bitfs.purchase.price": "查询或调整下载任务块价",
  "bitfs.purchase.range": "读取文件范围",
  "bitfs.streamseed.follow": "获取直播媒体",
  "bitfs.streamseed.read": "读取直播媒体",
};
export function applicationCommandTerminal(command: ProtocolCommandRecord): boolean {
  return ["approved", "rejected", "failed", "timed_out"].includes(command.phase);
}
export function applicationCommandStatus(command: ProtocolCommandRecord): string {
  if (command.paymentStatus) {
    if (["accepted", "already_known"].includes(command.paymentStatus)) return "节点已接受";
    if (command.paymentStatus === "not_signed") return "未签名";
    if (command.paymentStatus === "failed") return "付款失败";
    return "付款待核实";
  }
  if (command.status === "timed_out" || command.failureReason === "request_timeout" || command.phase === "timed_out") return "已超时";
  return ({ approved: "已完成", rejected: "已拒绝", failed: "失败", executing: "处理中", queued: "排队中", confirming: "等待授权", waiting_unlock_manual: "等待解锁", waiting_unlock_auto: "等待解锁" } as Record<string, string>)[command.phase] ?? "等待处理";
}

/**
 * 应用活动永久记录（会话主表）：每个真实连接一条，ID 由钱包生成，
 * 独立于运行时 bindingId 与 authorizationId。登录失败的会话保留
 * 可信来源与失败原因，不归属于未经验证的 App；
 * 删除 App 不删除历史会话。钱包异常退出后遗留的未结束会话在
 * 下次启动时标记为中断。
 */
export interface ApplicationActivitySessionRecord {
  id: string;
  /** 已验证 App 公钥；身份验证成功后回填，未验证时缺席。 */
  appPublicKeyHex?: string;
  /** 建连时验证的应用名称与版本快照。 */
  appName?: string;
  appVersion?: string;
  /** 钱包身份（登录成功后回填）。 */
  walletPublicKeyHex?: string;
  network?: "main" | "test";
  /** 实际来源（Receiver 校验后的 event.origin）。 */
  origin: string;
  /** 建连成功后的协议绑定 ID；未绑定时缺席。 */
  bindingId?: string;
  startedAt: number;
  endedAt?: number;
  status: "establishing" | "connected" | "ended" | "failed" | "interrupted";
  endReason?: string;
}

/** 会话列表摘要：会话主记录加聚合统计，不含操作报文正文。 */
export interface ApplicationActivitySessionSummary extends ApplicationActivitySessionRecord {
  operationCount: number;
  /** 已完成签名次数（不含普通付款 UTXO 输入签名）。 */
  signCount: number;
  /** 有可靠付款结果证明的实际支出（sat）。 */
  spendSats: string;
  /** 广播结果未知、尚待核实的金额（sat，不计入实际支出）。 */
  pendingSats: string;
}

/**
 * 应用活动永久记录（操作子表）：会话下的一次调用或业务事件。
 * 只保存双向业务报文（封包 message 快照，不含 payloads 正文）、
 * 钱包决定事实与结果。旧扁平记录不回填、不冒充完整记录。
 */
export interface ApplicationActivityOperationRecord {
  id: string;
  /** 所属永久活动会话 ID（必填）。 */
  sessionId: string;
  kind: "call" | "event";
  /** SDK 原始请求 ID（事件无）。 */
  requestId?: string;
  method?: string;
  networkIdentity?: NetworkIdentity;
  receivedAt: number;
  finishedAt?: number;
  requestMessage?: Record<string, unknown>;
  resultMessage?: Record<string, unknown>;
  eventMessage?: Record<string, unknown>;
  outcome?: "succeeded" | "failed" | "rejected" | "canceled" | "unknown";
  /** 同调用钱包侧事实：阶段/决定/自动依据/额度事实/付款状态等（不含业务参数正文）。 */
  facts?: Record<string, unknown>;
}

/** 兼容旧引用的别名：现行语义为操作子表记录。 */
export type ApplicationActivityRecord = ApplicationActivityOperationRecord;

export interface ActivityPage<T> {
  items: T[];
  nextCursor?: string;
}
