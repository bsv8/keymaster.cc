// 标准 KeyHold 文档读写：`key.json` 原样保存官方 KeyHold 文档，不再套
// 网络外壳。网络由本次运行决定，实例绑定（公钥、后端）由启动库 meta 保存。
import { exportPrivateKey, parseDocument, recommendedParameters, serializeDocument, unlockDocument } from "keyhold";
import { KEYHOLD_LIMITS, validateKeyHoldDocument, type KeyHoldDocumentV1 } from "@keymaster/contracts";

/** 严格解析标准 KeyHold 文档（大小上限、字段集合与公钥格式全校验）。 */
export function parseKeyHoldDocument(input: string | Uint8Array): KeyHoldDocumentV1 {
  const raw = typeof input === "string" ? input : new TextDecoder("utf-8", { fatal: true }).decode(input);
  if (raw.startsWith("\ufeff")) throw new TypeError("KeyHold BOM is not allowed");
  if (new TextEncoder().encode(raw).byteLength > KEYHOLD_LIMITS.maxSerializedBytes) throw new TypeError("KeyHold file exceeds its size limit");
  return validateKeyHoldDocument(parseDocument(raw));
}

export function serializeKeyHoldDocument(document: KeyHoldDocumentV1): string {
  return serializeDocument(document);
}

/** 标准导出就是文档本身：不携带本地实例元数据，也不携带网络。 */
export function exportPortableKeyHoldDocument(document: KeyHoldDocumentV1): string {
  return serializeDocument(document);
}

export async function decryptKeyHoldDocument(document: KeyHoldDocumentV1, password: string): Promise<{ label: string; publicKeyHex: string; privateKey: Uint8Array }> {
  const result = await unlockDocument(document, password);
  if (result.publicKeyHex !== document.publicKeyHex) {
    result.privateKey.fill(0);
    throw new TypeError("Wallet key identity mismatch");
  }
  return { label: document.label, publicKeyHex: result.publicKeyHex, privateKey: result.privateKey };
}

export async function createKeyHoldDocument(
  input: { label: string; privateKey: Uint8Array },
  password: string,
  options?: { iterations?: number },
): Promise<KeyHoldDocumentV1> {
  const recommended = recommendedParameters();
  const parameters = options?.iterations === undefined ? recommended : { ...recommended, keyDerivation: { ...recommended.keyDerivation, iterations: options.iterations } };
  const keyHold = parseDocument(await exportPrivateKey({ privateKey: input.privateKey, password, label: input.label, parameters }));
  return validateKeyHoldDocument(keyHold);
}

export function serializeVaultFiles(document: KeyHoldDocumentV1): import("@keymaster/contracts/storage-internal").WalletVaultFiles {
  return { key: new TextEncoder().encode(serializeKeyHoldDocument(document)) };
}

export function parseVaultFiles(key: Uint8Array): KeyHoldDocumentV1 {
  if (key.byteLength > KEYHOLD_LIMITS.maxSerializedBytes) throw new TypeError("Wallet bootstrap file exceeds its limit");
  return parseKeyHoldDocument(key);
}
