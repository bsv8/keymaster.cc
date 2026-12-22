// packages/contracts/src/vault.ts
// Vault 契约：唯一钱包 Key 的存储 + 内存解密统一入口。
// 关键安全约束：明文私钥只允许在 Worker 内存中短暂存在。
//
// 单 Key 本地存储（docs/存储.md）后的根身份：
//   - 同一 Origin 只有一个钱包 Key，没有 Key 列表、没有选择、没有切换。
//   - KeyHold 固定存放在 `key.json`，解析后不跨出 Worker 边界。
//   - 句柄绑定统一运行代次；建立/终止钱包运行、重置、退出和 Worker 重启
//     都会让旧句柄与迟到结果失效，遮罩、改密不失效。
//   - 钱包已有 Key 时，创建/导入入口不能覆盖它；退出当前钱包（保留业务
//     数据）或重置钱包后才能更换身份。
//   - 短公钥属于 UI 显示格式，由 UI 调 `formatShortPublicKey(publicKeyHex)`
//     现算，不是 KeyRef 字段。
//   - 身份根是 bsvNetwork + publicKeyHex；address 仅为身份网络派生的展示值。

import { defineCapability, type LifecycleScope, type PluginConsumer } from "webloom-framework";
import type { ActiveKeyCrypto } from "./activeKeyCrypto.js";
import type { CoordinatorCommandResult } from "./sessionCoordinator.js";

import type { NetworkIdentity, BsvNetwork } from "./networkIdentity.js";
export type { BsvNetwork, NetworkIdentity } from "./networkIdentity.js";

/** 唯一钱包 Key 的公开元数据。
 *
 * `bsvNetwork + publicKeyHex` 是平台身份根，ready 记录必填。它同时是 `key.json`
 * 里的声明值与公钥派生结果，两者必须一致。
 */
export interface KeyRef extends NetworkIdentity {
  /** 平台公开身份根字段：压缩公钥 hex；ready 记录必填。 */
  publicKeyHex: string;
  /** 人类可读标签。 */
  label: string;
  /** 私钥格式，例如 "generated"、"wif-mainnet"、"bsv8-key-envelope"。 */
  format: string;
  /** 私钥支持的能力列表，例如 ["p2pkh"]。 */
  capabilities: string[];
  /** 创建时间 ISO 字符串。 */
  createdAt: string;
  /** 导入来源，可选。 */
  source?: string;
  /**
   * 兼容字段：派生出来的 BSV 主网地址。**不是身份真值。** 业务插件需要地址
   * 时应从 P2PKH resource 按 `publicKeyHex + network` 派生。
   */
  address?: string;

}

/** Vault 服务的唯一 typed capability 身份。 */
export const VAULT_SERVICE_CAPABILITY = defineCapability<VaultService>({
  kind: "local",
  id: "vault.service",
  version: "1",
});

/** Vault 状态机。
 *
 * - `booting`：Coordinator 还没给出结论。
 * - `uninitialized`：本 Origin 还没有钱包 Key，只能创建或导入。
 * - `locked`：钱包已初始化，正常冷启动停在这里，等待 Key 密码。
 * - `unlocked`：唯一 Key 的解密材料已在 Worker 内存，会话可用。
 *
 * 业务插件只在 `unlocked` 之后才允许读写 key-scoped storage。
 */
export type VaultStatus = "booting" | "uninitialized" | "locked" | "unlocked";

export interface KeyIdentity extends NetworkIdentity {
  /** 已提交的执行后端；新代码只产生软件，硬件仅为旧数据解析保留。 */
  backend?: "software" | "hardware";
  publicKeyHex: string;
  label: string;
  capabilities: string[];
  createdAt: string;
}

export interface VaultLifecycleSnapshot {
  /** 页面遮罩；不撤销已解密钱包、业务实例或运行权限。 */
  screenMasked?: boolean;
  /** Worker 权威：已完成遮罩的累计毫秒及当前遮罩起点（epoch ms）。 */
  screenMaskTotalMs?: number;
  screenMaskStartedAtMs?: number;
  /** 已解锁 Key 的公开元数据；与公钥同一提交点，锁定时省略。 */
  activeKeyIdentity?: KeyIdentity;
  status: VaultStatus;
  /** 唯一钱包 Key 的公钥；未初始化或锁定时省略。 */
  activePublicKeyHex?: string;
  /**
   * 统一运行代次：建立/终止钱包运行、Worker 重启、重置、退出或身份替换时
   * 变化；遮罩与解除、改密、改名不变化。句柄绑定此值做运行隔离，持久
   * 业务归属只看网络与公钥（`activeKeyIdentity`），不以此分割数据。
   */
  runGeneration: string;
  /** 生命周期快照修订号，页面用它丢弃乱序事件。 */
  vaultLifecycleRevision: number;
  /**
   * 激活完成信号计数（Worker 侧）：Coordinator 在 session.state 发布且
   * SQLite 装配窗口关闭后递增并再发布一次。装配期初始化据此区分
   * 「已adopt 未激活」与「正式激活」，把需写入的启动恢复推迟到激活后。
   * 不是新的代次：不参与身份比较，只作单调完成信号。
   */
  activationSignal?: number;
}

/**
 * Versioned ciphertext envelope for plugin-owned local secrets.
 * The fields are intentionally opaque to consumers; plaintext never belongs
 * in the public Vault or protocol contracts.
 */
export interface VaultSealedSecret {
  /** 当前使用唯一 Key 私钥按用途 HKDF 派生的 v3 envelope。 */
  version: 3;
  /** 密文密钥来源版本；消费者不得自行替换为密码派生密钥。 */
  keySource: "active-key-hkdf-v1";
  saltHex: string;
  nonceHex: string;
  ciphertextHex: string;
}

/** 使用唯一 Key 私钥的按用途派生密钥封装插件本地秘密。 */
export interface VaultLocalSecretService {
  seal(scope: string, plaintext: Uint8Array): Promise<VaultSealedSecret>;
  open(scope: string, sealed: VaultSealedSecret): Promise<Uint8Array>;
}

/** Vault 服务：由 plugin-vault 实现并以 "vault.service" capability 暴露。
 *
 * 这是单 Key 产品的唯一钱包入口：没有 Key 列表、没有 `getKey`、没有
 * `deleteKey`、没有备份导入导出、没有 active 切换。替换身份只能走
 * Vault 内部重置 UI 之后的重新创建或导入。
 */
export interface VaultService {
  /** 当前状态，包含本窗口发起锁定后的立即禁用状态。 */
  status(): VaultStatus;
  /** 订阅同一状态源；壳层不等待异步 resource 投影才撤下业务页。 */
  subscribeStatus(listener: () => void): () => void;

  /**
   * 唯一钱包 Key 的公开信息；未初始化或尚未解密时返回 undefined。
   *
   * 不存在 `listKeys` / `getKey`：系统里只有一把 Key，调用方按
   * 只读钱包状态能力 或本方法取公开信息即可。
   */
  getCurrentKey(): Promise<KeyRef | undefined>;

  /** 本 Origin 是否已有钱包 Key（无论锁定与否）。 */
  hasVault(): Promise<boolean>;

  /** 用 Key 密码解锁唯一 Key。 */
  unlock(password: string): Promise<CoordinatorCommandResult>;
  /** 锁定，丢弃内存中的明文并撤销所有授权。 */
  lock(): Promise<CoordinatorCommandResult>;
  /**
   * 校验 Key 密码，不改变 Vault 状态。
   *
   * 需要密码的流程（appView 会话、改密确认）统一走这里；业务插件不复制
   * 一套密码校验逻辑。未初始化状态必须 fail closed。
   */
  verifyPassword(password: string): Promise<void>;

  /** 硬切换 001：宿主 teardown 时调用。幂等：可重复调用；可容忍部分资源已清。 */
  dispose?(): void;

  /**
   * 返回受控 active key capability。调用方不能拿到 raw private key。
   */
  createActiveKeyCrypto(): Promise<ActiveKeyCrypto>;
  /**
   * 为独立 appView session 创建专属 worker capability。
   * appView 不能复用 Keymaster 当前 session capability。
   */
  createAppViewSession(input: {
    sessionId: string;
  }): Promise<ActiveKeyCrypto>;
  /** 销毁单个 appView session。 */
  disposeAppViewSession(sessionId: string, reason?: string): void;
  /** 销毁全部 appView session。 */
  disposeAllAppViewSessions(reason?: string): void;
}


/** 只读已提交的钱包状态，不授予签名或存储权限。 */
export interface VaultWalletState {
  snapshot(): Readonly<VaultLifecycleSnapshot>;
  /** 同步交付基线；之后交付变化。退订幂等且撤权后仍可调用。 */
  subscribe(handler: (snapshot: Readonly<VaultLifecycleSnapshot>) => void): () => void;
}
export interface VaultWalletStateAccess {
  bind(consumer: PluginConsumer, scope: LifecycleScope): VaultWalletState;
}
export const VAULT_WALLET_STATE_CAPABILITY = defineCapability<VaultWalletStateAccess>({ kind: "local", id: "vault.wallet-state", version: "1" });

/** 身份读取不是授权；操作还必须使用 Vault/Storage 发放的句柄。 */
export function requireUnlockedWalletIdentity(snapshot: Readonly<VaultLifecycleSnapshot>): KeyIdentity {
  if (snapshot.status !== "unlocked" || !snapshot.activePublicKeyHex) throw new Error("Active key is unavailable");
  const identity = snapshot.activeKeyIdentity;
  if (!identity) throw new Error("Network identity is unavailable");
  return { ...identity, publicKeyHex: identity.publicKeyHex.toLowerCase(), capabilities: [...identity.capabilities] };
}
/**
 * 从权威 wallet-state 为当前业务实例捕获身份；这不是新的身份权威或授权。
 * 业务 API 不接收 owner/network 选择参数，异步操作前后调用 assertActive。
 */
export function bindWalletIdentity(state: VaultWalletState, signal?: AbortSignal) {
  const initial = state.snapshot();
  const issued = { ...initial, activeKeyIdentity: initial.activeKeyIdentity ? { ...initial.activeKeyIdentity } : undefined };
  const identity = requireUnlockedWalletIdentity(issued);
  if (!issued.runGeneration) throw new Error("Wallet run generation is unavailable");
  Object.freeze(identity.capabilities);
  Object.freeze(identity);
  function isActive(): boolean {
    try {
      if (signal?.aborted) return false;
      const current = state.snapshot();
      const active = current.activeKeyIdentity;
      return current.status === "unlocked" && !!active && sameWalletSession(issued, current)
        && active.publicKeyHex.toLowerCase() === identity.publicKeyHex;
    } catch { return false; }
  }
  function assertActive(): void {
    if (!isActive()) throw new Error("Wallet identity session is no longer active");
  }
  assertActive();
  return Object.freeze({ identity, isActive, assertActive });
}

/**
 * 同一运行内是否仍是同一会话：状态、网络、公钥与运行代次全等。同一公钥
 * 退出后重导或再次冷启动解锁是新运行（代次不同），即使身份相同也判不同；
 * 持久数据仍按网络与公钥续用，与此判定无关。
 */
export function sameWalletSession(a: Readonly<VaultLifecycleSnapshot>, b: Readonly<VaultLifecycleSnapshot>): boolean {
  return a.status === b.status && a.activeKeyIdentity?.bsvNetwork === b.activeKeyIdentity?.bsvNetwork && a.activePublicKeyHex === b.activePublicKeyHex
    && a.runGeneration === b.runGeneration;
}

/** Worker 钱包控制端口：不暴露仓库、私钥或硬件连接对象。 */
export interface VaultWorkerWalletControl {
  coldStart(): Promise<import("./index.js").WalletColdStartSnapshot>;
  persistence(): Promise<{ persisted: boolean }>;
  execute(control: import("./sessionCoordinator.js").WalletCoordinatorControl): Promise<unknown>;
}

export interface VaultWorkerWalletControlAccess {
  bind(consumer: PluginConsumer, scope: LifecycleScope): VaultWorkerWalletControl;
}
export const VAULT_WORKER_WALLET_CONTROL_CAPABILITY = defineCapability<VaultWorkerWalletControlAccess>({ kind: "local", id: "vault.worker-wallet-control", version: "1" });
