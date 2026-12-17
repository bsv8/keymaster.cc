// 单 Key 钱包的本地格式契约。
//
// 这一层只描述启动库双文件与钱包生命周期类型，不涉及任何远程介质：
// 正式持久介质只有本 Origin 的 IndexedDB；业务数据按插件分库（细则 §一）。

/** 唯一钱包 Key 的固定逻辑路径;这是结构约束,不是可配置项。 */
export const WALLET_KEYHOLD_PATH = "key.json";

/** 冷启动网络与钱包实例信息；与标准 KeyHold 同事务提交。 */
export const WALLET_NETWORK_PATH = "network.json";

/** 冷启动可观察到的钱包状态。 */
export type WalletState =
  /** 还没有钱包 Key;只能创建或导入。 */
  | "uninitialized"
  /** 已初始化,正常启动应处于锁定状态。 */
  | "ready"
  /** 元数据或 KeyHold 损坏/不完整;禁止静默创建空钱包覆盖。 */
  | "corrupt"
  /** 本地格式版本高于当前实现,不能退回创建空钱包。 */
  | "unsupported";

// ============================================================
// 2. 初始化、冷启动与重置
// ============================================================

import type { KeyImportMaterial } from "../keyImport.js";

/** 首次初始化可以选择的唯一 Key 来源。 */
import type { BsvNetwork, NetworkIdentity } from "../networkIdentity.js";
export type WalletFirstKeyDraft =
  | {
      /** 由受信任的 Coordinator 在提交边界内生成随机私钥。 */
      kind: "generate";
      bsvNetwork: BsvNetwork;
      /** Key 的显示标签。 */
      label: string;
      /** 这把 Key 的公开能力，例如 p2pkh。 */
      capabilities: string[];
      /** 这把 Key 自己的密码；这是本系统唯一的持久秘密认证域。 */
      password: string;
    }
  | {
      /** 导入由页面 importer 解析并校验过的私钥材料。 */
      kind: "import";
      bsvNetwork: BsvNetwork;
      /** Key 的显示标签。 */
      label: string;
      /** 只在本次提交调用期间存在的私钥材料。 */
      material: KeyImportMaterial;
      /** importer 识别出的格式标识。 */
      format: string;
      /** 可选的公开导入来源说明。 */
      source?: string;
      /** 这把 Key 的公开能力。 */
      capabilities: string[];
      /** 这把 Key 自己的密码。 */
      password: string;
    };

/**
 * 创建或导入钱包的单一原子提交计划。
 *
 * 页面不能在提交前分步写入：密码和私钥材料只存在于页面内存，Coordinator
 * 在一个 IndexedDB 事务里同时写入 `key.json` 和 `network.json`。只有事务完成后才报告成功。
 */
export interface WalletInitializePlan {
  /** 本次初始化操作 ID；只用于幂等与诊断，不是身份。 */
  transactionId: string;
  /** 唯一钱包 Key 的草稿。 */
  firstKey: WalletFirstKeyDraft;
}

/** 初始化成功后公开的 Key 摘要；不包含私钥。 */
export interface WalletKeySummary extends NetworkIdentity {
  /** 压缩公钥 hex。 */
  publicKeyHex: string;
  /** 显示标签。 */
  label: string;
  /** 展示用地址。 */
  address: string;
  /** 导入或生成格式。 */
  format: string;
  /** 公开能力列表。 */
  capabilities: string[];
  /** 创建时间 ISO 字符串。 */
  createdAt: string;
  /** 可选的公开来源说明。 */
  source?: string;
}

/** 初始化失败的阶段；用于界面提示与工单定位。 */
export type WalletInitializePhase =
  | "validate"
  | "derive-key"
  | "commit"
  | "rollback"
  | "complete";

/** 面向用户的可行动错误；diagnostic 已由统一脱敏器生成。 */
export interface WalletUserFacingError {
  /** 中文短标题。 */
  title: string;
  /** 说明失败阶段与当前数据状态。 */
  summary: string;
  /** 用户可以执行的下一步。 */
  action?: string;
  /** 稳定错误码。 */
  code: string;
  /** 一次失败的公开关联 ID，不是秘密。 */
  incidentId: string;
  /** 脱敏、默认折叠的技术诊断。 */
  diagnostic: string;
  /** 失败发生在哪个阶段。 */
  phase: WalletInitializePhase;
}

/** 初始化高层事务结果；失败也作为业务结果返回。 */
export type WalletInitializeResult =
  | {
      /** 提交已完成：Key、meta 与初始系统数据都在同一事务内落盘。 */
      ok: true;
      /** 已提交的唯一 Key 公开摘要。 */
      key: WalletKeySummary;
      /** 本次初始化确立的钱包身份世代。 */
      walletGeneration: string;
    }
  | {
      /** 提交失败；页面不得继续进入业务界面。 */
      ok: false;
      /** 可行动错误。 */
      error: WalletUserFacingError;
    };

/**
 * 冷启动快照。
 *
 * Worker 启动时只读 `meta` 与固定 KeyHold，然后进入 locked；不列举 Key 目录、
 * 不恢复 selected Key，也不建立任何远程连接。
 */
export interface WalletColdStartSnapshot {
  state: WalletState;
  /** state 为 ready 时的元数据。 */
  /** Stable network/public-key binding; no persisted wallet generation. */
  walletGeneration?: string;
  /** ready 状态下的唯一 Key 公开信息；不解密。 */
  key?: {
    bsvNetwork: BsvNetwork;
    publicKeyHex: string;
    label: string;
    /** 软件旧快照可缺省；硬件明确声明，密码不能用来认证该后端。 */
    backend?: "software" | "hardware";
  };
  /** 仅用于界面提示的脱敏原因。 */
  reason?: string;
}

/** 解锁结果；明文私钥只在 Worker 内存中短暂存在。 */
export interface WalletUnlockResult extends NetworkIdentity {
  /** 解锁后确立的会话世代。 */
  sessionEpoch: string;
  /** 当前钱包身份世代。 */
  walletGeneration: string;
  /** 唯一 Key 的压缩公钥。 */
  publicKeyHex: string;
}

/**
 * 面向 Coordinator 与页面的钱包生命周期服务。
 *
 * 这是单 Key 产品的唯一入口：没有桶、没有 Key 列表、没有切换。
 */
export interface WalletLifecycleService {
  /** 冷启动只读 meta 与固定 KeyHold。 */
  coldStart(): Promise<WalletColdStartSnapshot>;
  /** 创建或导入唯一 Key；同一事务提交 Key、meta 与初始系统数据。 */
  initialize(plan: WalletInitializePlan): Promise<WalletInitializeResult>;
  /** 用 Key 密码解锁唯一 Key。 */
  unlock(password: string): Promise<WalletUnlockResult>;
  /**
   * 只校验 Key 密码，不改变任何状态。
   *
   * 认证语义与 `unlock` 完全一致（都由 `key.json` 的 KeyHold 文档验证），
   * 但不解锁、不换会话世代、不建立会话、不授予任何授权：解出的私钥立刻
   * 清零。需要密码确认的流程（appView 会话、改密确认）统一走这里，业务
   * 插件不自己复制一套密码校验逻辑。未初始化状态必须 fail closed。
   */
  verifyPassword(password: string): Promise<void>;
  /** 锁定：撤销会话、grant 与任务授权。 */
  lock(): Promise<void>;
  /** 修改 Key 密码；使用 revision 条件写防止陈旧覆盖。 */
  changePassword(input: { oldPassword: string; newPassword: string }): Promise<void>;
  /** 只修改显示名称。 */
  rename(label: string): Promise<void>;
  /** 原样导出加密 KeyHold；不是完整钱包备份。 */
  exportKeyHold(recovery?: true): Promise<Uint8Array>;
  /**
   * 重置钱包：撤销授权后原子清空新格式全部数据。
   *
   * 失败时不得报告完成，旧授权也不得因失败自动恢复。
   */
  resetWallet(input: { confirmationLabel: string; recovery?: "keep-wallet" | "all" }): Promise<{ walletGeneration: string; clearedAt: string }>;
  /** 订阅跨 Tab 生命周期事件。 */
  subscribe(listener: (event: WalletLifecycleEvent) => void): () => void;
}

/** 跨 Tab 发布的生命周期事件。 */
export type WalletLifecycleEvent =
  | { type: "initialized"; walletGeneration: string }
  | { type: "unlocked"; sessionEpoch: string; walletGeneration: string }
  | { type: "locked" }
  | { type: "password-changed" }
  | { type: "renamed"; label: string }
  | { type: "reset"; walletGeneration: string };
