// 唯一钱包 Key 的仓储。
//
// 结构约束：
//   - 启动库只有一个文件记录 `key.json`（标准 KeyHold 原文），实例归属
//     （公钥、后端、已提交/准备状态）在启动库 meta 区，与 Key 同事务提交；
//   - 没有 list/readAll/delete:一个钱包只有一把当前 Key。退出当前钱包只
//     条件删除 Key 与绑定并保留业务存储；更换身份走退出或重置流程。
//
// 软件 KeyHold 沿用 keyhold SDK。只保留软件钱包，不支持硬件记录。

import { Point } from "@noble/secp256k1";
import { parseDocument, serializeDocument } from "keyhold";

import type { KeyHoldDocumentV1, StorageErrorCode } from "@keymaster/contracts";
import { KEYHOLD_LIMITS, WALLET_KEYHOLD_PATH } from "@keymaster/contracts";
import { StorageRuntimeError, storageErrorCode } from "@keymaster/contracts/storage-internal";
import type { WalletVaultKeyStore } from "@keymaster/contracts/storage-internal";
import {
  serializeVaultFiles,
  parseVaultFiles,
  createKeyHoldDocument,
  decryptKeyHoldDocument,
  parseKeyHoldDocument,
  serializeKeyHoldDocument,
} from "./keyholdDocument.js";

/** 唯一 KeyHold 的固定路径。 */
export const WALLET_KEYHOLD_FILE_PATH = WALLET_KEYHOLD_PATH;

export interface SoftwareWalletKeyFile {
  backend: "software";
  /** 已严格校验的标准 KeyHold 文档。 */
  document: KeyHoldDocumentV1;
  /** 该文件的 revision;改密等条件写依赖它。 */
  revision: number;
}

/** 只保留软件钱包；硬件记录不再支持，读到即判损坏（环境已清空，无需兼容）。 */
export type WalletKeyFile = SoftwareWalletKeyFile;

export interface UnlockedWalletKey {
  document: KeyHoldDocumentV1;
  /** 32 字节私钥;调用方使用后必须清零。 */
  privateKeyBytes: Uint8Array;
  /** 解锁时读取到的 revision。 */
  revision: number;
}

export interface WalletKeyRepository {
  /** 读取唯一软件记录；不存在返回 undefined，不建立解锁会话。 */
  read(): Promise<WalletKeyFile | undefined>;
  /** 使用 Key 密码解锁唯一 Key。 */
  unlock(password: string): Promise<UnlockedWalletKey>;
  /**
   * 创建一把新 Key 并条件写入固定路径。
   *
   * 目标已存在时拒绝覆盖:已有 Key 的钱包只能走退出或重置流程。
   */
  create(input: { label: string; privateKeyBytes: Uint8Array; password: string; iterations?: number }): Promise<WalletKeyFile>;
  /** 导入一份已存在的标准 KeyHold 原始文件;不要求密码,也不重新加密。 */
  import(bytes: Uint8Array): Promise<WalletKeyFile>;
  /** 导出标准 KeyHold 私钥文件；不需要密码。 */
  export(): Promise<Uint8Array>;
  exportRecovery(): Promise<Uint8Array>;
  /** 校验旧密码后改密;仍只覆盖固定路径这一条记录。 */
  changePassword(input: { oldPassword: string; newPassword: string; iterations?: number }): Promise<WalletKeyFile>;
  /** 只修改显示名称,不改密、不换私钥。 */
  rename(label: string): Promise<WalletKeyFile>;
  commitSoftwareMigration(input: { expectedRevision: number; privateKeyBytes: Uint8Array; password: string; iterations?: number }): Promise<WalletKeyFile>;
}

function fail(code: StorageErrorCode, message: string): StorageRuntimeError {
  return new StorageRuntimeError(code, message);
}

function parseFile(bytes: Uint8Array, revision: number): WalletKeyFile {
  if (bytes.byteLength > KEYHOLD_LIMITS.maxSerializedBytes) {
    throw fail("storage_limit_exceeded", "KeyHold file exceeds its size limit");
  }
  try {
    const document = parseKeyHoldDocument(bytes);
    return { backend: "software", document, revision };
  } catch {
    throw fail("storage_wallet_corrupt", "Wallet Key file is invalid or incompatible");
  }
}

/** Trusted Worker validation uses the same parser as normal cold start. */
export function inspectWalletKeyBytes(bytes: Uint8Array): { publicKeyHex: string; backend: "software" } {
  const file = parseFile(bytes, 1);
  return { publicKeyHex: file.document.publicKeyHex, backend: file.backend };
}

async function rethrowStorage(caught: unknown, message: string): Promise<never> {
  if (caught instanceof StorageRuntimeError) throw caught;
  const code = storageErrorCode(caught);
  throw fail(code ?? "storage_provider_error", message);
}

/** 创建绑定新钱包引擎的单 Key 仓储。 */
export function createWalletKeyRepository(store: WalletVaultKeyStore): WalletKeyRepository {
  async function read(): Promise<WalletKeyFile | undefined> {
    let record;
    try {
      record = await store.readBootstrapFiles();
    } catch (caught) {
      return rethrowStorage(caught, "KeyHold file could not be read");
    }
    // 只有准备记录、还没有已提交 Key：未初始化（准备记录不能单独表示已初始化）。
    if (!record.key && record.instance?.state !== "committed") return undefined;
    if (!record.key || !record.instance) throw fail("storage_wallet_corrupt", "Wallet bootstrap Key and instance binding are incomplete");
    try {
      const document = parseVaultFiles(record.key.bytes);
      // 实例绑定必须证明这把 Key 与启动库归属一致；公钥或后端不符判损坏，
      // 不能把另一把 Key 的文件静默当作当前钱包。
      if (record.instance.state !== "committed" || record.instance.backend !== "software"
        || record.instance.publicKeyHex.toLowerCase() !== document.publicKeyHex.toLowerCase()) {
        throw fail("storage_wallet_corrupt", "Wallet instance binding does not match the Key file");
      }
      return { backend: "software", document, revision: record.key.revision };
    } catch (caught) {
      if (caught instanceof StorageRuntimeError) throw caught;
      throw fail("storage_wallet_corrupt", "Wallet bootstrap files are invalid");
    }
  }

  async function writeFresh(bytes: Uint8Array, document: KeyHoldDocumentV1): Promise<WalletKeyFile> {
    if (bytes.byteLength > KEYHOLD_LIMITS.maxSerializedBytes) throw fail("storage_limit_exceeded", "KeyHold import exceeds its size limit");
    try {
      // 条件创建在装配的单事务内同时写 Key 与 committed 实例绑定。
      const written = await store.writeKey(serializeVaultFiles(document), {
        ifNoneMatch: true,
      });
      return { backend: "software", document, revision: written.revision };
    } catch (caught) {
      return rethrowStorage(caught, "KeyHold file could not be written");
    }
  }

  async function unlock(password: string): Promise<UnlockedWalletKey> {
    const file = await read();
    if (!file) throw fail("storage_not_found", "KeyHold file does not exist");
    try {
      const plain = await decryptKeyHoldDocument(file.document, password);
      return { document: file.document, privateKeyBytes: plain.privateKey, revision: file.revision };
    } catch {
      // 密码错误与密文损坏在这里不可区分,统一按认证失败处理。
      throw fail("storage_identity_required", "KeyHold password or authentication is invalid");
    }
  }

  async function create(input: {
    label: string;
    privateKeyBytes: Uint8Array;
    password: string;
    iterations?: number;
  }): Promise<WalletKeyFile> {
    let document: KeyHoldDocumentV1;
    try {
      document = await createKeyHoldDocument(
        { label: input.label, privateKey: input.privateKeyBytes },
        input.password,
        input.iterations === undefined ? undefined : { iterations: input.iterations },
      );
    } catch {
      throw fail("storage_wallet_corrupt", "KeyHold file could not be created");
    }
    return writeFresh(new TextEncoder().encode(serializeKeyHoldDocument(document)), document);
  }

  async function importFile(bytes: Uint8Array): Promise<WalletKeyFile> {
    if (!(bytes instanceof Uint8Array)) throw fail("storage_wallet_corrupt", "KeyHold import must be bytes");
    // 先看原始大小:JSON 解析后可能很小,但导入 bytes 仍可被大量空白填充。
    if (bytes.byteLength > KEYHOLD_LIMITS.maxSerializedBytes) {
      throw fail("storage_limit_exceeded", "KeyHold import exceeds its size limit");
    }
    let document: KeyHoldDocumentV1;
    try {
      document = parseKeyHoldDocument(bytes);
    } catch {
      throw fail("storage_wallet_corrupt", "KeyHold import is invalid");
    }
    return writeFresh(new TextEncoder().encode(serializeKeyHoldDocument(document)), document);
  }

  async function exportFile(): Promise<Uint8Array> {
    const file = await read();
    if (!file) throw fail("storage_not_found", "KeyHold file does not exist");
    return new TextEncoder().encode(serializeKeyHoldDocument(file.document));
  }

  async function exportRecovery(): Promise<Uint8Array> {
    const { key } = await store.readBootstrapFiles();
    if (!key) throw fail("storage_not_found", "KeyHold file does not exist");
    if (key.bytes.byteLength > KEYHOLD_LIMITS.maxSerializedBytes) {
      throw fail("storage_limit_exceeded", "KeyHold file exceeds its size limit");
    }
    try {
      const document = parseDocument(new TextDecoder("utf-8", { fatal: true }).decode(key.bytes));
      return new TextEncoder().encode(serializeDocument(document));
    } catch {
      throw fail("storage_wallet_corrupt", "Wallet Key file is invalid or incompatible");
    }
  }

  /**
   * 改密:先解锁再重新加密,最后以 revision 条件写覆盖同一条记录。
   *
   * 使用 ifRevision 而不是无条件覆盖:并发的改密或重置会让其中一方失败,
   * 不会出现用陈旧密码派生出的文件悄悄覆盖新结果。实例绑定（公钥与后端）
   * 不变，装配条件写时复核公钥一致。
   */
  async function changePassword(input: { oldPassword: string; newPassword: string; iterations?: number }): Promise<WalletKeyFile> {
    const unlocked = await unlock(input.oldPassword);
    try {
      const nextDocument: KeyHoldDocumentV1 = await createKeyHoldDocument(
        { label: unlocked.document.label, privateKey: unlocked.privateKeyBytes },
        input.newPassword,
        input.iterations === undefined ? undefined : { iterations: input.iterations },
      );
      if (nextDocument.publicKeyHex !== unlocked.document.publicKeyHex) {
        throw fail("storage_wallet_corrupt", "KeyHold public key changed");
      }
      try {
        const written = await store.writeKey(serializeVaultFiles(nextDocument), {
          ifRevision: unlocked.revision,
        });
        return { backend: "software", document: nextDocument, revision: written.revision };
      } catch (caught) {
        return rethrowStorage(caught, "KeyHold password change could not be written");
      }
    } finally {
      unlocked.privateKeyBytes.fill(0);
    }
  }

  async function rename(label: string): Promise<WalletKeyFile> {
    const file = await read();
    if (!file) throw fail("storage_not_found", "KeyHold file does not exist");
    let nextDocument: KeyHoldDocumentV1;
    try {
      nextDocument = parseKeyHoldDocument(serializeKeyHoldDocument({ ...file.document, label }));
    } catch { throw fail("storage_wallet_corrupt", "Wallet Key label is invalid"); }
    try {
      // 改名不要求密码,但也不能覆盖别人的并发更新。
      const written = await store.writeKey(serializeVaultFiles(nextDocument), {
        ifRevision: file.revision,
      });
      return { backend: "software", document: nextDocument, revision: written.revision };
    } catch (caught) {
      return rethrowStorage(caught, "KeyHold label could not be written");
    }
  }

  async function migrationSource(revision: number): Promise<WalletKeyFile> {
    if (!Number.isSafeInteger(revision) || revision < 1) throw fail("storage_conflict", "Invalid migration revision");
    const file = await read();
    if (!file || file.revision !== revision) throw fail("storage_conflict", "Migration source changed");
    return file;
  }
  async function commitSoftwareMigration(input: {expectedRevision:number;privateKeyBytes:Uint8Array;password:string;iterations?:number}): Promise<WalletKeyFile> {
    // 独占工作副本，任何校验、加密或 CAS 失败都清零；调用者仍须清理自己的导出缓冲。
    const privateKey = new Uint8Array(input.privateKeyBytes);
    try {
      const source = await migrationSource(input.expectedRevision);
      let publicKeyHex: string;
      try { publicKeyHex = Point.fromPrivateKey(privateKey).toHex(true); }
      catch { throw fail("storage_identity_required","Exported migration Key is invalid"); }
      if (publicKeyHex !== source.document.publicKeyHex) throw fail("storage_identity_required","Exported migration Key does not match the current identity");
      const document: KeyHoldDocumentV1 = await createKeyHoldDocument({label:source.document.label,privateKey},input.password,
        input.iterations===undefined?undefined:{iterations:input.iterations});
      try {
        const result = await store.writeKey(serializeVaultFiles(document),{ifRevision:source.revision});
        return { backend: "software", document, revision: result.revision };
      } catch (caught) { return rethrowStorage(caught,"Software migration commit failed"); }
    } finally { privateKey.fill(0); }
  }
  return { read, unlock, create, import: importFile, export: exportFile, exportRecovery, changePassword, rename, commitSoftwareMigration };
}
