import { decodeConnectEnvelope } from "@keymaster/contracts";
import { applicationKeyTweak } from "@keymaster/contracts/signing";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { deriveP2pkhAddress, deriveAppCipherSiteKeyHKDF } from "@keymaster/contracts";
import type { CoordinatorCryptoOperation, CoordinatorCryptoResult, EcdsaSignatureFormat } from "@keymaster/contracts";
import { parsePrivateKey, parsePublicKey, publicKeyFromPrivate, inboxChannel, parseMessageID } from "bsv8-channel-protocol";
import { sign as signPublic } from "bsv8-channel-protocol/public-message";
import { sign as signHash } from "bsv8-channel-protocol/hash-request";
import { signPrivateMessage, sealSigned, open, privateMessageMaxLifetimeMs, type UnsignedPrivateMessage, type SignedPrivateMessage } from "bsv8-channel-protocol/inbox";
import { bytesToHex, hexToBytes, signEcdsaDigest, verifySessionKeyPair } from "./sessionCryptoCore.js";
import { sha256 } from "@noble/hashes/sha2.js";

export interface WorkerKeyIdentity { unlocked: boolean; publicKeyHex?: string; runGeneration: string }
export interface PrivateMessageSigningInput {
  recipientPublicKeyHex: string;
  protocol: UnsignedPrivateMessage["protocol"];
  body: UnsignedPrivateMessage["body"];
  messageId: string;
  nowMs: number;
}

function signPrivate(input: PrivateMessageSigningInput, privateKey: Uint8Array): SignedPrivateMessage {
  const recipient = parsePublicKey(input.recipientPublicKeyHex);
  return signPrivateMessage({
    channel: inboxChannel(recipient), from_public_key: publicKeyFromPrivate(privateKey),
    message_id: parseMessageID(input.messageId), issued_at_ms: input.nowMs,
    expires_at_ms: input.nowMs + privateMessageMaxLifetimeMs(input.protocol),
    protocol: input.protocol, body: input.body,
  } as UnsignedPrivateMessage, privateKey);
}

/** 签名前验证信封域/版本/用途/主体与内容承诺；不满足任一约束拒绝签名。 */
export function assertConnectEnvelope(envelope: Uint8Array, kind: "identity" | "intent", publicKeyHex: string, content?: Uint8Array, appSessionId?: string): void {
  const decoded = decodeConnectEnvelope(envelope);
  if (!decoded) throw new Error("Invalid Connect envelope");
  const purposeMatches = kind === "intent"
    ? decoded.purpose === "intent"
    : decoded.purpose === "identity" || decoded.purpose === "login-proof";
  if (!purposeMatches || decoded.walletPublicKeyHex.toLowerCase() !== publicKeyHex.toLowerCase()) {
    throw new Error("Connect envelope purpose or subject mismatch");
  }
  if (appSessionId !== undefined && !appSessionId) throw new Error("Connect envelope session binding missing");
  if (decoded.purpose === "intent" && content) {
    const hash = decoded.fields[1];
    if (!(hash instanceof Uint8Array)) throw new Error("Connect envelope content commitment missing");
    const expected = sha256(content);
    if (hash.length !== expected.length || hash.some((byte, index) => byte !== expected[index])) {
      throw new Error("Connect envelope content commitment mismatch");
    }
  }
}

/** Worker-only key owner. Public operations never return key bytes or a key object. */
export function createWorkerKeySession(identity: () => WorkerKeyIdentity) {
  let privateKeyBytes: Uint8Array | undefined;
  let generation = 0;
  const assert = (expected?: { publicKeyHex?: string; runGeneration?: string; generation?: number }) => {
    const current = identity();
    if (!privateKeyBytes || !current.unlocked || !current.publicKeyHex
      || expected?.publicKeyHex !== undefined && expected.publicKeyHex !== current.publicKeyHex
      || expected?.runGeneration !== undefined && expected.runGeneration !== current.runGeneration
      || expected?.generation !== undefined && expected.generation !== generation) throw new Error("Vault is locked or active key changed");
    verifySessionKeyPair({ publicKeyHex: current.publicKeyHex, privateKeyBytes });
    return { ...current, generation };
  };
  const key = () => { assert(); return parsePrivateKey(privateKeyBytes!); };
  const session = {
    replace(next: Uint8Array | undefined) {
      if (privateKeyBytes && privateKeyBytes !== next) privateKeyBytes.fill(0);
      privateKeyBytes = next; generation++;
    },
    clear() { session.replace(undefined); },
    hasKey: () => privateKeyBytes !== undefined,
    assert(publicKeyHex?: string, runGeneration?: string) { assert({ publicKeyHex, runGeneration }); },
    async signDigest(digest: Uint8Array, format: EcdsaSignatureFormat, publicKeyHex?: string) {
      const captured = assert({ publicKeyHex });
      const signature = await signEcdsaDigest({ privateKeyBytes: privateKeyBytes!, digest, format });
      assert(captured); return signature;
    },
    async signApplicationDigests(purpose: string, digests: ArrayBuffer[], format: "der" | "compact", publicKeyHex: string): Promise<ArrayBuffer[]> {
      const captured = assert({ publicKeyHex });
      const tweak = applicationKeyTweak(purpose, publicKeyHex);
      let scalar = 0n;
      for (const byte of privateKeyBytes!) scalar = scalar * 256n + BigInt(byte);
      scalar = (scalar + tweak) % secp256k1.Point.Fn.ORDER;
      if (!scalar) throw new Error("Application key derivation failed");
      const temporaryKey = new Uint8Array(32);
      for (let i = temporaryKey.length - 1; i >= 0; i--) {
        temporaryKey[i] = Number(scalar & 255n);
        scalar >>= 8n;
      }
      try {
        const signatures: ArrayBuffer[] = [];
        for (const digest of digests) {
          assert(captured);
          const signature = await signEcdsaDigest({ privateKeyBytes: temporaryKey, digest: new Uint8Array(digest), format });
          assert(captured);
          signatures.push(Uint8Array.from(signature).buffer);
        }
        return signatures;
      } finally {
        temporaryKey.fill(0);
      }
    },
    async deriveCipherSiteKey(origin: string, network: "main" | "test", appPublicKeyHex?: string): Promise<Uint8Array> {
      const captured = assert();
      if (appPublicKeyHex !== undefined && !/^(02|03)[0-9a-f]{64}$/.test(appPublicKeyHex)) throw new Error("Invalid app public key");
      if (!appPublicKeyHex) throw new Error("Verified App public key is required");
      const siteKey = deriveAppCipherSiteKeyHKDF(privateKeyBytes!, captured.publicKeyHex!, network, appPublicKeyHex);
      assert(captured);
      return siteKey;
    },
    async execute(operation: CoordinatorCryptoOperation): Promise<CoordinatorCryptoResult> {
      const current = assert();
      if (operation.type === "deriveP2pkhAddress") return { type: operation.type, address: deriveP2pkhAddress(current.publicKeyHex!, operation.network) };
      if (operation.type === "deriveCipherSiteKey") {
        const siteKey = await session.deriveCipherSiteKey(operation.origin, operation.network, operation.appPublicKeyHex);
        assert(current);
        return { type: operation.type, siteKeyHex: bytesToHex(siteKey) };
      }
      if (operation.type === "signDigest") {
        const signature = await session.signDigest(hexToBytes(operation.digestHex), operation.format, current.publicKeyHex);
        assert(current); return { type: operation.type, signatureHex: bytesToHex(signature), format: operation.format };
      }
      if (operation.type === "signConnectEnvelope") {
        if (operation.envelope.length === 0) throw new Error("Connect envelope is empty");
        assertConnectEnvelope(operation.envelope, operation.kind, current.publicKeyHex!, operation.content, operation.appSessionId);
        const signature = await session.signDigest(sha256(operation.envelope), "compact", current.publicKeyHex);
        assert(current); return { type: operation.type, signatureHex: bytesToHex(signature), format: "compact" as const };
      }
      throw new Error("Unsupported coordinator crypto operation");
    },
    signPublic(input: Omit<Parameters<typeof signPublic>[0], "from_public_key">) {
      const privateKey = key(); return signPublic({ ...input, from_public_key: publicKeyFromPrivate(privateKey) }, privateKey);
    },
    signHash(input: Omit<Parameters<typeof signHash>[0], "from_public_key">) {
      const privateKey = key(); return signHash({ ...input, from_public_key: publicKeyFromPrivate(privateKey) }, privateKey);
    },
    signPrivate(input: PrivateMessageSigningInput) { return signPrivate(input, key()); },
    async seal(signed: SignedPrivateMessage) {
      const captured = assert();
      if (signed.from_public_key !== captured.publicKeyHex) throw new Error("Channel owner key mismatch");
      const result = await sealSigned(signed, key()); assert(captured); return result;
    },
    async open(channel: Parameters<typeof open>[0], envelope: Parameters<typeof open>[1]) {
      const captured = assert(); const result = await open(channel, envelope, key()); assert(captured); return result;
    },
    async deriveLocalSecretKey(scope: string): Promise<CryptoKey> {
      const captured = assert();
      const baseKey = await crypto.subtle.importKey("raw", privateKeyBytes! as BufferSource, "HKDF", false, ["deriveBits"]);
      assert(captured);
      const rawBits = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256",
        salt: new TextEncoder().encode("keymaster.vault.local-secret.v3"),
        info: new TextEncoder().encode(`${captured.publicKeyHex!.toLowerCase()}\0${scope}`),
      }, baseKey, 256));
      try {
        assert(captured);
        const result = await crypto.subtle.importKey("raw", rawBits as BufferSource, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        assert(captured); return result;
      } finally { rawBits.fill(0); }
    },
  };
  return Object.freeze(session);
}

/** Deterministic protocol fixtures use the same signing implementation as the Worker owner. */
export function signPrivateMessageForFixture(input: PrivateMessageSigningInput & { privateKeyHex: string }): SignedPrivateMessage {
  const bytes = hexToBytes(input.privateKeyHex);
  try { return signPrivate(input, parsePrivateKey(bytes)); } finally { bytes.fill(0); }
}
