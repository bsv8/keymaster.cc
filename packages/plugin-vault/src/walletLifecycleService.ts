// 单 Key 钱包生命周期服务。
//
// 这是「创建/导入、解锁、锁定、退出、改密、改名、导出 KeyHold、重置」的唯一实现，
// 由 Coordinator Worker 持有。页面只能通过受限命令驱动它，拿不到私钥、
// 也不决定写入授权。
//
// 三个关键约束在这里落地：
//   - 初始化是**一次**条件提交：标准 KeyHold 与启动库实例绑定同事务落盘，
//     事务完成才算成功；取消或失败不留半成品；
//   - 每个句柄绑定统一运行代次（由 Coordinator 在建立会话时签发）：建立/
//     终止钱包运行、重置、退出与 Worker 重启都会换代，旧句柄和迟到结果在
//     这里被拒绝；遮罩、改密、改名不换代；
//   - 退出只条件删除当前 Key 与绑定，业务数据按网络与公钥保留；重置先
//     撤销授权，再按清理意图逐库删除，失败不报告完成、旧授权不自动恢复。
//   - 运行网络不来自草稿或文件，由装配注入的本次运行值决定。

import type {
  StorageErrorCode,
  WalletColdStartSnapshot,
  WalletInitializePhase,
  WalletInitializePlan,
  WalletInitializeResult,
  WalletKeySummary,
  WalletLifecycleEvent,
  WalletLifecycleService,
  WalletUnlockResult,
  WalletUserFacingError,
} from "@keymaster/contracts";
import { KEYHOLD_LIMITS } from "@keymaster/contracts";
import * as secp256k1 from "@noble/secp256k1";
import type { WalletVaultLifecycleStore } from "@keymaster/contracts/storage-internal";
import type { WalletKeyRepository } from "./walletKeyRepository.js";
import { createKeyHoldDocument, serializeKeyHoldDocument, serializeVaultFiles, parseKeyHoldDocument } from "./keyholdDocument.js";
import { StorageRuntimeError, storageErrorCode } from "@keymaster/contracts/storage-internal";

export interface WalletLifecycleDeps {
  /** 正式本地介质。 */
  store: WalletVaultLifecycleStore;
  /** 固定路径的单 Key 仓储；只用于解锁、退出、改密、改名和导出。 */
  keys: WalletKeyRepository;
  /** 本次运行网络（装配边界统一解析；dev 固定测试网）。 */
  network: () => import("@keymaster/contracts").BsvNetwork;
  /** 生成公开地址（用于 Key 摘要展示）。 */
  deriveAddress: (publicKeyHex: string, bsvNetwork: import("@keymaster/contracts").BsvNetwork) => string | undefined;
  /**
   * 撤销运行期授权。
   *
   * 重置与退出必须先撤销会话、grant 与任务权限，再动数据；否则迟到的写入
   * 可能在清空之后落到新钱包里。
   */
  revokeGrants: (reason: "lock" | "reset" | "exit") => void;
  /**
   * 授予全新运行期绑定并返回该运行的统一运行代次。代次由 Coordinator
   * 集中签发：每次建立钱包运行都换代（即使同一把 Key、同一 Worker），
   * Vault 不自行生成世代。
   */
  establishSession: (input: { publicKeyHex: string }) => string;
  /**
   * Coordinator Worker 内部回调：在私钥被清零之前接管一份副本。
   *
   * 单 Key 模型下 Worker 仍要用明文私钥完成 Vault 本地秘密封装与 P2PKH、
   * Channel、Peer Record 签名，而私钥不能穿过页面 RPC，也不能交给插件。
   * 生命周期服务因此在 `initialize` / `unlock` 的提交成功之后、清零之前把
   * 副本交给 Worker 自己注入的回调；该回调不进入 Contracts，也不参与 RPC。
   * 交接的是**独占副本**：本服务紧接着就清零自己的缓冲区，若把同一块内存
   * 交出去，Worker 侧的会话私钥会一起变成全零。未注入时行为与纯存储语义
   * 一致，私钥随即被清零。
   */
  adoptUnlockedKey?: (input: {
    identity: import("@keymaster/contracts").KeyIdentity;
    privateKeyBytes: Uint8Array;
    publicKeyHex: string;
    runGeneration: string;
  }) => void;
  /** 广播生命周期事件给各 Tab。 */
  publish: (event: WalletLifecycleEvent) => void;
  /** 当前时钟；可注入以便测试。 */
  now?: () => number;
  /** 当前运行代次（Coordinator 权威值）。 */
  runGeneration: () => string;
  /** 当前运行代次快照；锁定状态下仍由 Coordinator 持有（无钱包运行时为启动占位值）。 */
  currentRunGeneration: () => string;
  /** 删除一个已撤销 App 的独立目录；只作用于该目录。 */
}

function privateKeyFromHex(hex: string): Uint8Array {
  const normalized = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(normalized)) {
    throw new StorageRuntimeError("storage_identity_required", "Imported private key material is invalid");
  }
  return Uint8Array.from(normalized.match(/.{2}/gu)!, (pair) => Number.parseInt(pair, 16));
}

function errorCode(error: unknown): StorageErrorCode {
  return storageErrorCode(error) ?? "storage_provider_error";
}

/** 生成面向用户的失败结果；诊断信息脱敏后折叠展示。 */
function userFacingError(input: {
  phase: WalletInitializePhase;
  code: StorageErrorCode;
  summary: string;
  action?: string;
  diagnostic: string;
}): WalletUserFacingError {
  const titles: Record<WalletInitializePhase, string> = {
    validate: "输入无法识别",
    "derive-key": "无法派生钱包 Key",
    commit: "无法保存钱包",
    rollback: "钱包未完成初始化",
    complete: "初始化已完成",
  };
  return {
    title: titles[input.phase],
    summary: input.summary,
    ...(input.action === undefined ? {} : { action: input.action }),
    code: input.code,
    incidentId: crypto.randomUUID(),
    diagnostic: input.diagnostic,
    phase: input.phase,
  };
}

/** 构造绑定新钱包引擎的生命周期服务。 */
export function createWalletLifecycleService(deps: WalletLifecycleDeps): WalletLifecycleService & {
  /** 校验某个 grant 的运行代次是否仍然是当前的。 */
  isGrantLive(input: { runGeneration: string }): boolean;
} {
  const now = deps.now ?? (() => Date.now());
  const listeners = new Set<(event: WalletLifecycleEvent) => void>();

  const emit = (event: WalletLifecycleEvent): void => {
    for (const listener of [...listeners]) listener(event);
    deps.publish(event);
  };

  async function coldStart(): Promise<WalletColdStartSnapshot> {
    try {
      const file = await deps.keys.read();
      if (!file) return { state: "uninitialized" };
      return { state: "ready", key: {
        publicKeyHex: file.document.publicKeyHex,
        label: file.document.label, backend: file.backend,
      } };
    } catch {
      return { state: "corrupt", reason: "Wallet Key is unreadable" };
    }
  }

  function summarize(input: {
    bsvNetwork: import("@keymaster/contracts").BsvNetwork;
    publicKeyHex: string;
    label: string;
    format: string;
    capabilities: string[];
    createdAt: string;
    source?: string;
  }): WalletKeySummary {
    return {
      bsvNetwork: input.bsvNetwork,
      publicKeyHex: input.publicKeyHex,
      label: input.label,
      address: deps.deriveAddress(input.publicKeyHex, input.bsvNetwork) ?? input.publicKeyHex,
      format: input.format,
      capabilities: input.capabilities,
      createdAt: input.createdAt,
      ...(input.source === undefined ? {} : { source: input.source }),
    };
  }

  /**
   * 创建或导入唯一 Key。
   *
   * 最终 Key 字节在装配的单事务中条件提交（Key 与实例绑定）。失败或取消时
   * 整批 abort，IndexedDB 里不会留下可被当作完整钱包使用的半成品。
   */
  async function initialize(plan: WalletInitializePlan): Promise<WalletInitializeResult> {
    let draft: WalletInitializePlan["firstKey"];
    try {
      draft = plan.firstKey;
      if (!draft || (draft.kind !== "generate" && draft.kind !== "import")) {
        throw new StorageRuntimeError("storage_identity_required", "Wallet draft is invalid");
      }
      if (typeof draft.password !== "string" || draft.password.length === 0) {
        throw new StorageRuntimeError("storage_identity_required", "Key password is required");
      }
      if (typeof draft.label !== "string" || draft.label.length === 0) {
        throw new StorageRuntimeError("storage_identity_required", "Key label is required");
      }
    } catch (caught) {
      return {
        ok: false,
        error: userFacingError({
          phase: "validate",
          code: errorCode(caught),
          summary: "未提供可用的钱包 Key 草稿。",
          action: "重新选择创建或导入，并设置 Key 密码。",
          diagnostic: caught instanceof Error ? caught.message : String(caught),
        }),
      };
    }

    // 已有 Key 的钱包不允许覆盖：只能走退出或重置流程（退出后回到未初始化）。
    const existing = await coldStart();
    if (existing.state !== "uninitialized") {
      return {
        ok: false,
        error: userFacingError({
          phase: "validate",
          code: "storage_conflict",
          summary: "当前钱包已存在唯一 Key。",
          action: "如需更换身份，请先退出当前钱包或重置钱包。",
          diagnostic: "wallet meta already exists",
        }),
      };
    }

    const bsvNetwork = deps.network();
    let privateKeyBytes: Uint8Array;
    let format: string;
    let source: string | undefined;
    try {
      if (draft.kind === "generate") {
        privateKeyBytes = secp256k1.utils.randomPrivateKey();
        format = "generated";
      } else {
        privateKeyBytes = privateKeyFromHex(draft.material.hex);
        format = draft.format;
        source = draft.source;
      }
    } catch (caught) {
      return {
        ok: false,
        error: userFacingError({
          phase: "validate",
          code: errorCode(caught),
          summary: "私钥材料无法识别。",
          action: "检查私钥或 KeyHold 文件后重新导入。",
          diagnostic: caught instanceof Error ? caught.message : String(caught),
        }),
      };
    }

    const createdAt = new Date(now()).toISOString();
    let keyHoldBytes: Uint8Array;
    let publicKeyHex: string;
    let documentLabel: string;
    try {
      const document = await createKeyHoldDocument(
        { label: draft.label, privateKey: privateKeyBytes },
        draft.password,
      );
      // 身份一致性校验：派生出的公钥必须与文档声明一致，否则拒绝提交。
      const derived = secp256k1.Point.fromPrivateKey(privateKeyBytes).toHex(true);
      if (derived !== document.publicKeyHex) {
        throw new StorageRuntimeError("storage_wallet_corrupt", "Derived public key does not match the key hold document");
      }
      publicKeyHex = document.publicKeyHex;
      documentLabel = document.label;
      const serialized = serializeKeyHoldDocument(document);
      if (new TextEncoder().encode(serialized).byteLength > KEYHOLD_LIMITS.maxSerializedBytes) {
        throw new StorageRuntimeError("storage_limit_exceeded", "Key hold exceeds its size limit");
      }
      keyHoldBytes = new TextEncoder().encode(serialized);
    } catch (caught) {
      privateKeyBytes.fill(0);
      return {
        ok: false,
        error: userFacingError({
          phase: "derive-key",
          code: errorCode(caught),
          summary: "无法用该密码加密钱包 Key。",
          action: "更换一个更强的 Key 密码后重试。",
          diagnostic: caught instanceof Error ? caught.message : String(caught),
        }),
      };
    }


    try {
      // 唯一的提交边界：标准 Key 与实例绑定在同一事务内条件创建。条件创建
      // 保证并发初始化只有一个成功，另一方得到 conflict 而不是覆盖。同公钥
      // 退出后重导时业务库按公钥续用，装配层不得删除既有业务存储。
      await deps.store.initializeKey(serializeVaultFiles(parseKeyHoldDocument(keyHoldBytes)));
    } catch (caught) {
      privateKeyBytes.fill(0);
      const code = errorCode(caught);
      return {
        ok: false,
        error: userFacingError({
          phase: "commit",
          code,
          summary: code === "storage_conflict"
            ? "钱包已被其它标签页初始化。"
            : "保存钱包时本地存储失败。",
          ...(code === "storage_limit_exceeded"
            ? { action: "释放浏览器存储空间后重试。" }
            : code === "storage_conflict"
              ? { action: "刷新页面后查看当前钱包状态。" }
              : {}),
          diagnostic: caught instanceof Error ? caught.message : String(caught),
        }),
      };
    }

    // 初始化直接进入已解锁：用户刚设的密码在本会话内有效。运行代次由
    // Coordinator 在建立会话时集中签发并换代。
    const runGeneration = deps.establishSession({ publicKeyHex });
    // 提交已经成功；此时才把私钥副本交给 Worker，随后本方法立即清零。
    // 交接必须是独占副本：Worker 会一直持有它到锁定、退出或换 Key。
    deps.adoptUnlockedKey?.({
      identity: { bsvNetwork, publicKeyHex, label: documentLabel, capabilities: [...draft.capabilities], createdAt },
      privateKeyBytes: new Uint8Array(privateKeyBytes),
      publicKeyHex,
      runGeneration,
    });
    privateKeyBytes.fill(0);
    emit({ type: "initialized" });
    emit({ type: "unlocked", runGeneration });

    return {
      ok: true,
      key: summarize({
      bsvNetwork,
        publicKeyHex,
        label: documentLabel,
        format,
        capabilities: draft.capabilities,
        createdAt,
        ...(source === undefined ? {} : { source }),
      }),
    };
  }

  /** 用 Key 密码解锁唯一 Key。 */
  async function unlock(password: string): Promise<WalletUnlockResult> {
    const requestedRunGeneration = deps.currentRunGeneration();
    const snapshot = await coldStart();
    if (snapshot.state === "unsupported") {
      throw new StorageRuntimeError("storage_wallet_unsupported", "Local wallet schema is newer than this build");
    }
    if (snapshot.state === "corrupt") {
      throw new StorageRuntimeError("storage_wallet_corrupt", "Wallet data is incomplete or damaged");
    }
    if (snapshot.state === "uninitialized") {
      throw new StorageRuntimeError("storage_not_found", "No wallet has been created yet");
    }
    const unlocked = await deps.keys.unlock(password);
    try {
      // 密码解密可能与退出/重置交错；已撤销的解锁请求不得重新建立会话：
      // 运行代次已被 Coordinator 在封闭入口时轮换。
      if (deps.currentRunGeneration() !== requestedRunGeneration) throw new StorageRuntimeError("storage_unavailable", "Wallet unlock was revoked by a session transition");
      const bsvNetwork = deps.network();
      const runGeneration = deps.establishSession({ publicKeyHex: unlocked.document.publicKeyHex });
      // 认证通过后才把私钥副本交给 Worker；本方法随即清零，不向外泄漏。
      // 交接的是独占副本：下面的 finally 只清零本服务的缓冲区。
      deps.adoptUnlockedKey?.({
        identity: { bsvNetwork, publicKeyHex: unlocked.document.publicKeyHex, label: unlocked.document.label, capabilities: ["p2pkh"], createdAt: new Date(now()).toISOString() },
        privateKeyBytes: new Uint8Array(unlocked.privateKeyBytes),
        publicKeyHex: unlocked.document.publicKeyHex,
        runGeneration,
      });
      emit({ type: "unlocked", runGeneration });
      return {
        bsvNetwork,
        runGeneration,
        publicKeyHex: unlocked.document.publicKeyHex,
      };
    } finally {
      unlocked.privateKeyBytes.fill(0);
    }
  }

  /** 锁定：先撤销授权，再清空内存中的运行态。 */
  async function lock(): Promise<void> {
    deps.revokeGrants("lock");
    emit({ type: "locked" });
  }

  /**
   * 退出当前钱包：调用方（Coordinator）已在同一生命周期锁内复核身份与运行
   * 代次、封闭入口、撤销授权并排空写入；这里只做条件删除——Key revision 或
   * 公钥与读取时不一致就拒绝，绝不删除后来导入的 Key。不写清理意图，
   * 不删除任何业务存储；同身份重新导入后按网络与公钥续用。
   */
  async function exitWallet(): Promise<void> {
    const file = await deps.keys.read();
    if (!file) {
      throw new StorageRuntimeError("storage_not_found", "There is no current wallet to exit");
    }
    await deps.store.exitWallet({ publicKeyHex: file.document.publicKeyHex, revision: file.revision });
    emit({ type: "exited" });
  }

  /**
   * 只校验 Key 密码，不改变任何状态。
   *
   * 校验路径与 `unlock` 完全一致（同一个 `key.json`、同一套 KeyHold 解密），
   * 但刻意不做三件事：不换运行代次、不建立会话、不授予任何 grant。解出的
   * 私钥在方法返回前立刻清零，因此本方法没有「密码验证会顺带解锁」的副作用。
   * 未初始化、损坏或 schema 过新都在这里 fail closed，而不是当成密码错误。
   */
  async function verifyPassword(password: string): Promise<void> {
    const snapshot = await coldStart();
    if (snapshot.state === "unsupported") {
      throw new StorageRuntimeError("storage_wallet_unsupported", "Local wallet schema is newer than this build");
    }
    if (snapshot.state === "corrupt") {
      throw new StorageRuntimeError("storage_wallet_corrupt", "Wallet data is incomplete or damaged");
    }
    if (snapshot.state === "uninitialized") {
      throw new StorageRuntimeError("storage_not_found", "No wallet has been created yet");
    }
    const verified = await deps.keys.unlock(password);
    // 密码已通过认证，但明文私钥不进入任何状态：本方法结束即丢弃。
    verified.privateKeyBytes.fill(0);
  }

  async function changePassword(input: { oldPassword: string; newPassword: string }): Promise<void> {
    if (typeof input.newPassword !== "string" || input.newPassword.length === 0) {
      throw new StorageRuntimeError("storage_identity_required", "New key password is required");
    }
    await deps.keys.changePassword({ oldPassword: input.oldPassword, newPassword: input.newPassword });
    emit({ type: "password-changed" });
  }

  async function rename(label: string): Promise<void> {
    await deps.keys.rename(label);
    emit({ type: "renamed", label });
  }

  async function exportKeyHold(recovery?: true): Promise<Uint8Array> {
    if (recovery === true) {
      if ((await coldStart()).state !== "corrupt") {
        throw new StorageRuntimeError("storage_wallet_corrupt", "Wallet recovery is only available for corrupt storage");
      }
      return deps.keys.exportRecovery();
    }
    return await deps.keys.export();
  }

  /**
   * 重置钱包：撤销授权后按启动库中持久化的清理意图逐库删除（细则 §二）。
   *
   * 顺序：先撤销（迟到的写入在任何数据层检查之前就已经被拒）→ 持久化清理
   * 意图（失败不得开始删库）→ 关闭连接并逐库删除确认 → 启动库最后删除
   * （delete-all）或保留 Key 与绑定并全量重建业务存储（keep-wallet）。
   * 中断后冷启动先恢复未完成的清理意图，完成前不开放旧钱包。
   */
  async function resetWallet(input: { confirmationLabel: string; recovery?: "keep-wallet" | "all" }): Promise<{ clearedAt: string }> {
    const snapshot = await coldStart();
    if (snapshot.state === "uninitialized") {
      throw new StorageRuntimeError("storage_not_found", "There is no wallet to reset");
    }
    const expected = snapshot.key?.label;
    const confirmed = input.recovery === undefined
      ? typeof input.confirmationLabel === "string" && input.confirmationLabel.length > 0
        && (expected === undefined || input.confirmationLabel === expected)
      : snapshot.state === "corrupt" && (input.recovery === "keep-wallet" || input.recovery === "all")
        && input.confirmationLabel === input.recovery;
    if (!confirmed) {
      throw new StorageRuntimeError("storage_identity_required", "Reset confirmation does not match the current key label");
    }
    // 先撤销会话、grant 与任务权限。
    deps.revokeGrants("reset");
    const cleared = await deps.store.resetWallet({ keepWallet: input.recovery === "keep-wallet" });
    emit({ type: "reset" });
    return cleared;
  }

  return {
    coldStart,
    initialize,

    unlock,
    verifyPassword,
    lock,
    exitWallet,
    changePassword,
    rename,
    exportKeyHold,
    resetWallet,
    subscribe(listener: (event: WalletLifecycleEvent) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /**
     * grant 运行代次校验：代次与当前不符（运行终止、退出、重置、身份替换
     * 或 Worker 重启后已换代）即判失效。持久身份不在此比较——同公钥两网
     * 或重导续用由存储层按网络与公钥处理，不靠代次分割数据。
     */
    isGrantLive(input: { runGeneration: string }): boolean {
      return Boolean(input.runGeneration) && input.runGeneration === deps.runGeneration();
    },
  };
}
