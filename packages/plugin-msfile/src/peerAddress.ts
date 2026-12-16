// packages/plugin-msfile/src/peerAddress.ts
// BitFS 对端身份校验：从压缩公钥派生 PeerId，并按精确组件序列校验 multiaddr。
// 校验规则：
//   - 公钥必须是 33 字节压缩 secp256k1 公钥的 66 字符小写 hex；
//   - 每个地址按精确组件序列匹配，禁止混合 transport：
//       webrtc-direct : [ip4|ip6 <host>] /udp/<port>/webrtc-direct/certhash/<mh>/p2p/<peer>
//       tls/ws (WSS)  : [dns|dns4|dns6|ip4|ip6 <host>] tcp/<port> tls ws p2p/<peer>
//       loopback ws   : [ip4 127.0.0.1 | ip6 ::1] tcp/<port> ws p2p/<peer>（仅开发策略）
//   - WebRTC Direct 的完整 endpoint、certhash、UDP 端口和 PeerId pin 由
//     bitcoin-libp2p/webrtc-direct 统一校验；Direct 只接受 ip4/ip6；
//   - `/wss` 输入可接受（解析器等价 /tls/ws），输出规范形态。

import { multiaddr } from "@multiformats/multiaddr";
import { hexToBytes, peerIdFromPublicKeyBytes, publicKeyFromPeerId } from "bitcoin-libp2p/identity";
import { parseWebRTCDirectEndpoint, WebRTCDirectError } from "bitcoin-libp2p/webrtc-direct";
import { isValidMsFileSupplierPublicKeyHex } from "@keymaster/contracts";

/** loopback `ws` 只用于本机开发；生产策略默认关闭。 */
export interface PeerAddressPolicy {
  allowLoopbackWs: boolean;
}

export const DEFAULT_ADDRESS_POLICY: PeerAddressPolicy = { allowLoopbackWs: false };

/** 从压缩公钥派生 libp2p PeerId。非曲线内公钥会抛错。 */
export function derivePeerIdFromPublicKeyHex(publicKeyHex: string): string {
  if (!isValidMsFileSupplierPublicKeyHex(publicKeyHex)) {
    throw new Error("public key must be 66 lower-case hex chars starting 02 or 03");
  }
  return peerIdFromPublicKeyBytes(hexToBytes(publicKeyHex)).toString();
}

interface ParsedAddress {
  normalized: string;
  transport: "webrtc-direct" | "tls-ws" | "ws-loopback";
}

type Component = { name: string; value?: string };

const HOST_PROTOS = new Set(["dns", "dns4", "dns6", "ip4", "ip6"]);

function isLoopbackHost(proto: string | undefined, host: string | undefined): boolean {
  if (!host) return false;
  if (proto === "ip4") return host === "127.0.0.1";
  if (proto === "ip6") return host === "::1";
  return false; // dns/dns4/dns6 名称不允许裸 ws
}

function parsePort(value: string | undefined): boolean {
  // 端口限定 1..65535（0 为保留值，不接受）。
  if (value === undefined) return true;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 按精确组件序列校验一个 multiaddr。返回错误消息而不是异常，
 * 便于设置页逐字段展示。K-V 读回与拨号前复用本函数。
 */
export function normalizePeerAddress(
  input: string,
  expectedPeerId: string,
  policy: PeerAddressPolicy
): { ok: true; value: ParsedAddress } | { ok: false; message: string } {
  let addr;
  try {
    addr = multiaddr(input.trim());
  } catch {
    return { ok: false, message: "address is not a valid multiaddr" };
  }
  const components: Component[] = addr.getComponents().flatMap((c): Component[] => c.name === "wss"
    ? [{ name: "tls" }, { name: "ws" }]
    : [{ name: c.name, value: c.value }]);
  // multiaddr v13 保留 /wss 组件，不会自动展开成 /tls/ws。
  // 按解析后的协议组件展开，避免误替换名字恰为 wss 的 DNS 主机。
  if (addr.getComponents().some((c) => c.name === "wss")) {
    addr = multiaddr(components.map((c) => `/${c.name}${c.value === undefined ? "" : `/${c.value}`}`).join(""));
  }

  // 尾部必须是 p2p/<peer-id> 且与公钥派生 PeerId 一致。
  const last = components[components.length - 1];
  if (!last || last.name !== "p2p" || !last.value) {
    return { ok: false, message: "address must end with /p2p/<peer-id>" };
  }
  if (last.value !== expectedPeerId) {
    return { ok: false, message: "address /p2p/<peer-id> does not match the public key" };
  }
  const body = components.slice(0, -1);

  // WebRTC Direct 的 endpoint 规范、certhash、UDP 端口和身份 pin 统一交给
  // SDK；本应用暂不提供受信 DNS resolver，所以 DNS Direct 明确拒绝。
  if (body.some((c) => c.name === "webrtc-direct")) {
    try {
      const endpoint = parseWebRTCDirectEndpoint(addr, { publicKey: publicKeyFromPeerId(expectedPeerId) });
      if (endpoint.hostType !== "ip4" && endpoint.hostType !== "ip6") {
        return { ok: false, message: "WebRTC Direct DNS addresses require a trusted resolver; use ip4/ip6 or configure WSS" };
      }
      return { ok: true, value: { normalized: endpoint.address.toString(), transport: "webrtc-direct" } };
    } catch (error) {
      if (error instanceof WebRTCDirectError) {
        return { ok: false, message: `WebRTC Direct ${error.stage} failed (${error.code})` };
      }
      return { ok: false, message: "WebRTC Direct address validation failed" };
    }
  }

  // tls/ws (WSS): <host> tcp/<port> tls ws —— 精确四段。
  const names = body.map((c) => c.name);
  if (names.includes("tls")) {
    const exact =
      body.length === 4 &&
      HOST_PROTOS.has(body[0]!.name) &&
      body[1]!.name === "tcp" && parsePort(body[1]!.value) &&
      body[2]!.name === "tls" &&
      body[3]!.name === "ws";
    if (!exact) {
      return { ok: false, message: "wss address must be exactly <host>/tcp/<port>/tls/ws/p2p/<peer-id>; mixed transports are not allowed" };
    }
    return { ok: true, value: { normalized: addr.toString(), transport: "tls-ws" } };
  }

  // 裸 ws：<host> tcp/<port> ws，仅 loopback 且开发策略开启。
  if (names.includes("ws")) {
    const exact =
      body.length === 3 &&
      (body[0]!.name === "ip4" || body[0]!.name === "ip6") &&
      body[1]!.name === "tcp" && parsePort(body[1]!.value) &&
      body[2]!.name === "ws";
    if (!exact) {
      return { ok: false, message: "plain ws address must be exactly <host>/tcp/<port>/ws/p2p/<peer-id>" };
    }
    if (!policy.allowLoopbackWs || !isLoopbackHost(body[0]!.name, body[0]!.value)) {
      return { ok: false, message: "plain ws is only allowed for loopback development addresses" };
    }
    return { ok: true, value: { normalized: addr.toString(), transport: "ws-loopback" } };
  }

  return { ok: false, message: "only webrtc-direct, tls/ws (or wss alias) and loopback ws are allowed" };
}

