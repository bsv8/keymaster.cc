// BitFSProtocol TypeScript 角色工作流的 Keymaster 适配层。
// SDK 只负责协议计算与验证；存储、时钟、网络、广播均由上层显式注入。

import type { ActiveKeyCrypto } from "@keymaster/contracts";
import { newChannelPublicKey, type ControlSigner } from "streamseed";
import {
  MultisigPoolEngine,
  WireError,
  type Signer,
  type SigningRequest,
  type PureFunctionFacts,
  wireSignatureDigest,
} from "bitfs-protocol";

/** 由 Coordinator 提供的显式 UTC 秒事实；SDK 不读取系统时钟。 */
export function bitfsWorkflowFacts(nowMs: number, blockHeight?: number): PureFunctionFacts {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError("BitFS 当前时间必须是非负毫秒整数");
  if (blockHeight !== undefined && (!Number.isSafeInteger(blockHeight) || blockHeight < 0)) {
    throw new TypeError("BitFS 当前区块高度必须是非负整数");
  }
  return {
    nowUnixSeconds: BigInt(Math.floor(nowMs / 1_000)),
    ...(blockHeight === undefined ? {} : { blockHeight }),
  };
}

/** SDK 会保留 WireError；在应用签名边界保留钱包的具体失败原因和稳定错误码。 */
export function preserveBitfsSignerErrors(signer: Signer): Signer {
  return {
    publicKey: () => signer.publicKey().slice(),
    async sign(request, signal) {
      try {
        return await signer.sign(request, signal);
      } catch (error) {
        if (error instanceof WireError || (error instanceof DOMException && error.name === "AbortError")) throw error;
        const message = error instanceof Error ? error.message
          : typeof error === "string" ? error
          : error && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message
          : "钱包签名未返回具体失败原因";
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? ` [${error.code}]` : "";
        throw new WireError("signer_unavailable", request.wireKind, "signature", `BitFS 签名失败${code}：${message}`);
      }
    },
  };
}

/** 把当前 Vault 的受限摘要签名能力收敛为 BitFSProtocol Signer。 */
export function createBitfsVaultSigner(cryptoPort: ActiveKeyCrypto): Signer {
  const identity = cryptoPort.getIdentity();
  const publicKey = hexToBytes(identity.publicKeyHex);
  if (publicKey.byteLength !== 33) throw new TypeError("BitFS Signer 需要 33 字节压缩公钥");
  return {
    publicKey: () => publicKey.slice(),
    async sign(request: Readonly<SigningRequest>, signal?: AbortSignal): Promise<Uint8Array> {
      if (signal?.aborted) throw new DOMException("BitFS 签名已取消", "AbortError");
      if (request.digest.byteLength !== 32 || (request.purpose !== "wire_message" && request.purpose !== "transaction")) {
        throw new TypeError("BitFS SDK 提交了不合法的受限签名请求");
      }
      const current = cryptoPort.getIdentity();
      if (current.publicKeyHex.toLowerCase() !== identity.publicKeyHex.toLowerCase()) {
        throw new WireError("unauthorized", request.wireKind, "signer", "签名期间 active Key 已变化");
      }
       try {
         if(request.purpose==="wire_message" && cryptoPort.signBitfsWire) {
           if(!request.documentCBOR)throw new WireError("invalid_evidence",request.wireKind,"document_cbor","硬件签名需要完整认证文档");
           const document=new Uint8Array(request.documentCBOR),digest=wireSignatureDigest(request.wireKind as import("bitfs-protocol").WireKind,document);
           if(!digest.every((byte,index)=>byte===request.digest[index]))throw new WireError("invalid_evidence",request.wireKind,"digest","BitFS 文档与摘要不一致");
           const result=await cryptoPort.signBitfsWire({ kind:request.wireKind, document:document.buffer },signal);
           if(signal?.aborted)throw new DOMException("BitFS 签名已取消","AbortError");
           if(result.format!=="der"||result.publicKeyHex!==identity.publicKeyHex||cryptoPort.getIdentity().publicKeyHex!==identity.publicKeyHex)throw new WireError("unauthorized",request.wireKind,"signer","签名期间 active Key 已变化");
           return new Uint8Array(result.signature);
         }
         const result = await signVaultDigest(cryptoPort, identity, request.digest, signal, () =>
           new WireError("unauthorized", request.wireKind, "signer", "签名期间 active Key 已变化"));
         if (result.format !== "der") throw new TypeError("Vault 返回了错误的签名格式");
         return new Uint8Array(result.signature).slice();
       } catch (error) {
         console.warn("[msfile] BitFS Vault digest signing failed", error instanceof Error ? error.message : String(error));
         throw error;
       }
    },
  };
}

/** 把同一 Vault 的 32 字节摘要/DER 签名能力适配为 StreamSeed ControlSigner。 */
export function createStreamSeedControlSigner(cryptoPort: ActiveKeyCrypto): ControlSigner {
  const identity = cryptoPort.getIdentity();
  const publicKey = newChannelPublicKey(hexToBytes(identity.publicKeyHex));
  return {
    publicKey: () => newChannelPublicKey(publicKey),
    async signDigest(digest, signal) {
      const result = await signVaultDigest(cryptoPort, identity, digest, signal, () =>
        new Error("StreamSeed 签名期间 active Key 已变化"));
      if (result.format !== "der" || result.publicKeyHex.toLowerCase() !== identity.publicKeyHex.toLowerCase()) {
        throw new Error("StreamSeed Vault 签名身份或格式不匹配");
      }
      return new Uint8Array(result.signature).slice();
    },
  };
}

async function signVaultDigest(
  cryptoPort: ActiveKeyCrypto,
  identity: ReturnType<ActiveKeyCrypto["getIdentity"]>,
  digest: Uint8Array,
  signal: AbortSignal | undefined,
  identityChanged: () => Error,
): Promise<Awaited<ReturnType<ActiveKeyCrypto["signDigest"]>>> {
  if (signal?.aborted) throw new DOMException("Vault 摘要签名已取消", "AbortError");
  if (!(digest instanceof Uint8Array) || digest.byteLength !== 32) throw new TypeError("Vault 摘要签名需要 32 字节摘要");
  if (cryptoPort.getIdentity().publicKeyHex.toLowerCase() !== identity.publicKeyHex.toLowerCase()) throw identityChanged();
  const result = await cryptoPort.signDigest({ digest: new Uint8Array(digest).buffer, format: "der" });
  if (signal?.aborted) throw new DOMException("Vault 摘要签名已取消", "AbortError");
  if (result.format !== "der" || result.publicKeyHex.toLowerCase() !== identity.publicKeyHex.toLowerCase()
    || cryptoPort.getIdentity().publicKeyHex.toLowerCase() !== identity.publicKeyHex.toLowerCase()) throw identityChanged();
  return result;
}

/** 从三方已验证公钥推导规范池脚本；只返回副本，不构造协议状态或持久化 SDK 对象。 */
export function deriveBitfsPoolLockingScript(input: {
  /** 当前买方的压缩公钥。 */
  buyerPublicKeyHex: string;
  /** 报价绑定的卖方压缩公钥。 */
  sellerPublicKeyHex: string;
  /** 报价允许且本次选中的仲裁方压缩公钥。 */
  arbiterPublicKeyHex: string;
}): Uint8Array {
  const engine = new MultisigPoolEngine({
    buyerPublicKey: hexToBytes(input.buyerPublicKeyHex),
    sellerPublicKey: hexToBytes(input.sellerPublicKeyHex),
    arbiterPublicKey: hexToBytes(input.arbiterPublicKeyHex),
  });
  return engine.lockingScript().slice();
}

/** 把 SDK 稳定错误码映射成 MSFile 稳定错误码。 */
export function mapBitfsErrorCode(error: unknown): import("@keymaster/contracts").MsFileErrorCode {
  if (!(error instanceof WireError)) return "msfile_transport_error";
  switch (error.code) {
    case "canceled": return "msfile_media_cancelled";
    case "expired":
    case "not_matured":
    case "state_conflict":
    case "insufficient_balance": return "msfile_transport_error";
    case "signer_unavailable":
    case "unauthorized": return "msfile_unavailable";
    case "malformed_wire":
    case "non_canonical":
    case "unsupported_version":
    case "unsupported_kind":
    case "invalid_signature":
    case "invalid_evidence": return "msfile_protocol_error";
  }
}

function hexToBytes(value: string): Uint8Array {
  if (!/^(02|03)[0-9a-f]{64}$/iu.test(value)) throw new TypeError("Vault 公钥不是压缩 secp256k1 公钥");
  const out = new Uint8Array(value.length / 2);
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return out;
}
