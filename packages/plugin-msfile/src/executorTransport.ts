// 将 MSFile 的网络操作送到负责执行的页面。

import type {
  MsFileReadConcurrencySettings,
  MsFileSupplierConfig,
  MsFileSupplierProbeResult,
  MsFileSupplierStat,
  ProtocolSpendPreview,
  ProtocolSpendPrepareInput,
} from "@keymaster/contracts";
import {
  MSFILE_MAX_BLOCK_BYTES,
  MSFILE_MAX_SEED_BYTES,
  SAT_SUBSCRIPTION_RESOURCE_LIMITS,
  normalizeMsFileReadConcurrencySettings,
} from "@keymaster/contracts";
import type {
  MsFileTransport,
  MsFileTransportProbeInput,
  MsFileTransportReadInput,
  MsFileTransportReadOutcome,
  MsFileTransportStatInput,
} from "./msfileTransport.js";
import type {
  WindowP2pExecutorBridge,
  WindowP2pExecutorConcurrencyConfig as WindowP2pBaseConcurrencyConfig,
  WindowP2pExecutorOperation
} from "@keymaster/contracts/window-p2p";

/** MSFile lane 的受限操作；顶层公共 executor 只接受 lane operation。 */
export type MsFileP2pLaneOperation =
  | ({ type: "bitfs-connect-buyer"; appPublicKeyHex: string; seedHashHex: string } & (
    { action: "discover"; manualPurchase?: boolean } | { action: "snapshot"; taskId?: string } |
    { action: "purchase"; sessionId: string; maxFullBlockPriceSatoshis: string; requireNew?: boolean }
  ))
  | { type: "bitfs-connect-range"; appPublicKeyHex: string; seedHashHex: string; taskId: string; offset: number; length: number }
  | { type: "bitfs-connect-price"; appPublicKeyHex: string; seedHashHex: string; taskId: string; maxFullBlockPriceSatoshis: string }
  | { type: "bitfs-arbitration-check"; endpoint: import("./bitfs/arbitrationClient.js").BitfsArbitrationEndpoint }
  | { type: "bitfs-arbitration-exchange"; /** 报价选定的仲裁服务身份与地址。 */ endpoint: import("./bitfs/arbitrationClient.js").BitfsArbitrationEndpoint; /** 已持久化的 exact Kind 8/10。 */ request: Uint8Array }
  | { type: "stat"; /** 供应商配置。 */ supplier: MsFileSupplierConfig; /** Seed 的 64 位 hex 哈希。 */ seedHashHex: string; /** 发起时的供应商配置世代。 */ supplierGeneration: number }
  | { type: "read"; /** 供应商配置。 */ supplier: MsFileSupplierConfig; /** 内容种类：seed 或 block。 */ kind: MsFileTransportReadInput["kind"]; /** 内容的 64 位 hex 哈希。 */ hashHex: string; /** 十进制聪上限。 */ maxPriceSatoshis: string; /** 发起时的供应商配置世代。 */ supplierGeneration: number }
  | { type: "probe"; /** 供应商配置。 */ supplier: MsFileSupplierConfig; /** 发起时的供应商配置世代。 */ supplierGeneration: number }
  | { type: "invalidate"; /** 要失效的供应商公钥；省略表示全部。 */ supplierPublicKeyHex?: string; /** 新的配置世代。 */ generation: number }
  /** BitFS 卖方会话：拨号、身份 pin 并发送已持久化的报价首帧。 */
  | { type: "bitfs-seller-open"; /** 会话编号。 */ sessionId: string; /** 传输方式；SDP 方式使用 ChannelProtocol 信令。 */ transport?: "multiaddr" | "webrtc-sdp"; /** 已验证的候选 multiaddr。 */ addresses: string[]; /** ChannelProtocol Hash 请求 message_id。 */ requestMessageId?: string; /** ChannelProtocol WebRTC session_id。 */ webrtcSessionId?: string; /** 请求者压缩公钥 hex。 */ publicKeyHex: string; /** 由同一公钥派生的 PeerId；SDP 方式不使用。 */ expectedPeerId: string; /** 已持久化的 exact Kind 1 字节。 */ firstFrame: Uint8Array }
  | { type: "bitfs-webrtc-buyer-offer"; seedHashHex: string; /** 买方本地会话编号。 */ sessionId: string; /** ChannelProtocol Hash 请求 message_id。 */ requestMessageId: string; /** ChannelProtocol WebRTC session_id。 */ webrtcSessionId: string; /** offer 发送者压缩公钥 hex。 */ publicKeyHex: string; /** ChannelProtocol 已验签 offer 的 SDP。 */ offerSdp: string }
  | { type: "bitfs-webrtc-signal"; /** 已建立的本地 WebRTC 会话编号。 */ sessionId: string; /** ChannelProtocol Hash 请求 message_id。 */ requestMessageId: string; /** ChannelProtocol WebRTC session_id。 */ webrtcSessionId: string; /** 对端已验签压缩公钥 hex。 */ publicKeyHex: string; /** ChannelProtocol 已验证的 answer/ICE/end signal。 */ signal: Record<string, unknown> }
  /** BitFS 卖方会话：发送一条已持久化的 exact Artifact。 */
  | { type: "bitfs-seller-send"; /** 会话编号。 */ sessionId: string; /** exact Artifact 字节。 */ frame: Uint8Array }
  /** BitFS 卖方会话：关闭连接。 */
  | { type: "bitfs-seller-close"; /** 会话编号。 */ sessionId: string; /** 稳定关闭原因。 */ reason?: string }
  /** StreamSeed 控制流：在同一已认证 WebRTC connection 上发送已持久化控制首帧。 */
  | { type: "streamseed-control-open"; sessionId: string; requestMessageId: string; webrtcSessionId: string; publicKeyHex: string; firstFrame: Uint8Array; nodeSessionId?: string }
  | { type: "streamseed-control-buyer-offer"; streamIdHex: string; sessionId: string; requestMessageId: string; webrtcSessionId: string; publicKeyHex: string; offerSdp: string }
  | { type: "streamseed-control-accept"; sessionId: string; requestMessageId: string; webrtcSessionId: string; publicKeyHex: string; offerSdp: string }
  | { type: "streamseed-control-send"; sessionId: string; frame: Uint8Array }
  | { type: "streamseed-control-close"; sessionId: string; reason?: string }
  | { type: "streamseed-control-fail"; sessionId: string; reason?: string }
  /** StreamSeed 节点文件流：复用控制流所在 connection，另开普通 BitFS stream。 */
  | { type: "streamseed-node-expect"; controlSessionId: string; nodeSessionId: string }
  | { type: "streamseed-node-open"; controlSessionId: string; sessionId: string; firstFrame: Uint8Array }
  | { type: "streamseed-node-send"; sessionId: string; frame: Uint8Array }
  | { type: "streamseed-node-close"; sessionId: string; reason?: string }
  /** Worker 通知买方页面补取已验签通知或 refs/END 缺口。 */
  | { type: "streamseed-node-task"; streamIdHex: string; nodeId: string; nodeSeedHashHex: string; sellerPublicKeyHex: string }
  | { type: "streamseed-follow-stopped"; streamIdHex: string }
  | { type: "streamseed-connect-follow"; streamIdHex: string; enabled: boolean }
  /** BitFS 专款交易：只通过 P2PKH 受控 signer 准备原文，不广播。 */
  | { type: "bitfs-funding-prepare"; /** 已验证的 P2PKH 交易计划。 */ input: ProtocolSpendPrepareInput }
  /** BitFS 专款交易：释放尚未广播的签名预览与输入占用。 */
  | { type: "bitfs-funding-release"; /** 先前返回的受控签名预览。 */ preview: ProtocolSpendPreview }
  /** BitFS 恢复交易：按 P2PKH 持久化提交编号释放明确未派发的输入 claim。 */
  | { type: "bitfs-funding-release-submission"; /** 当前 Key。 */ ownerPublicKeyHex: string; /** 交易网络。 */ network: "main" | "test"; /** canonical txid。 */ txid: string; /** P2PKH 持久化提交编号。 */ submissionId: string };

/** Worker 与 Window executor 之间版本化同步的完整读取资源预算。 */
export interface WindowP2pExecutorConcurrencyConfig extends MsFileReadConcurrencySettings, WindowP2pBaseConcurrencyConfig {
  /** 配置版本；只接受不小于当前版本的消息。 */
  version: number;
  /** 单个 supplier 的 Read pending 上限：Seed + Block。 */
  supplierPendingReadLimit: number;
  /** MessagePort bridge 的在途 attachment 字节预算。 */
  bridgeMaxInFlightBytes: number;
  /** MessagePort bridge 的 request/response/event 在途 item 预算。 */
  bridgeMaxPendingItems: number;
}

/** 所有派生资源限制从同一份设置计算，避免 Worker/Window 各自维护常量。 */
export function buildWindowP2pConcurrencyConfig(
  settings: MsFileReadConcurrencySettings,
  version: number,
): WindowP2pExecutorConcurrencyConfig {
  const normalized = normalizeMsFileReadConcurrencySettings(settings);
  if (!normalized || !Number.isSafeInteger(version) || version < 0) throw new Error("invalid Window P2P concurrency settings");
  return {
    ...normalized,
    version,
    supplierPendingReadLimit: normalized.globalSeedReadConcurrency + normalized.globalBlockReadConcurrency,
    bridgeMaxInFlightBytes: normalized.globalSeedReadConcurrency * MSFILE_MAX_SEED_BYTES
      + normalized.globalBlockReadConcurrency * MSFILE_MAX_BLOCK_BYTES,
    bridgeMaxPendingItems: SAT_SUBSCRIPTION_RESOURCE_LIMITS.maxBridgePendingItems,
  };
}

/** 将公共 Window P2P bridge 适配为既有 MsFileTransport 契约。 */
export function createWindowP2pMsFileTransport(bridge: WindowP2pExecutorBridge): MsFileTransport {
  const request = <T>(operation: MsFileP2pLaneOperation, signal?: AbortSignal): Promise<T> => bridge.request({ type: "lane", laneId: "msfile", operation }, signal) as Promise<T>;
  return {
    get available() { return bridge.available; },
    async stat(input: MsFileTransportStatInput): Promise<MsFileSupplierStat> {
      return request<MsFileSupplierStat>({ type: "stat", supplier: input.supplier, seedHashHex: input.seedHashHex, supplierGeneration: input.supplierGeneration }, input.signal);
    },
    async read(input: MsFileTransportReadInput): Promise<MsFileTransportReadOutcome> {
      return request<MsFileTransportReadOutcome>({ type: "read", supplier: input.supplier, kind: input.kind, hashHex: input.hashHex, maxPriceSatoshis: input.maxPriceSatoshis.toString(10), supplierGeneration: input.supplierGeneration }, input.signal);
    },
    async probe(input: MsFileTransportProbeInput): Promise<MsFileSupplierProbeResult> {
      return request<MsFileSupplierProbeResult>({ type: "probe", supplier: input.supplier, supplierGeneration: input.supplierGeneration }, input.signal);
    },
    dispose: () => bridge.dispose?.(),
    invalidateSupplier: async (supplierPublicKeyHex, generation) => {
      if (!bridge.available) return;
      await request({ type: "invalidate", supplierPublicKeyHex, generation });
    },
  };
}
