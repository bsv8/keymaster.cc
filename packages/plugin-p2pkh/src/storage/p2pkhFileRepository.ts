// P2PKH 身份根内的历史元数据。
import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import {
  parseP2pkhHistoryFile,
  p2pkhHistoryPath,
  serializeP2pkhHistoryFile,
  type P2pkhFileNetwork,
  type P2pkhHistoryEntryV1,
} from "./p2pkhFileFormats.js";

const NETWORKS: readonly P2pkhFileNetwork[] = ["main", "test"];

function assertNetwork(network: P2pkhFileNetwork): P2pkhFileNetwork {
  if (!NETWORKS.includes(network)) throw new Error("P2PKH network is invalid");
  return network;
}

export function createP2pkhFileRepository(files: BorrowedModuleFileStore) {
  /** 读取一个网络的历史元数据；文件不存在或损坏返回 undefined。 */
  async function readHistory(networkInput: P2pkhFileNetwork): Promise<P2pkhHistoryEntryV1[] | undefined> {
    const network = assertNetwork(networkInput);
    // 旧布局仅在新文件不存在时读取；不能用旧历史掩盖新文件损坏。
    const object = await files.get(p2pkhHistoryPath(network)) ?? await files.get(`${network}/history.json`);
    if (!object) return undefined;
    return parseP2pkhHistoryFile(object.bytes);
  }

  /** 整文件替换一个网络的历史元数据。 */
  async function writeHistory(networkInput: P2pkhFileNetwork, records: readonly P2pkhHistoryEntryV1[]): Promise<void> {
    const network = assertNetwork(networkInput);
    // 同一提交写入规范路径并移除重复的旧网络目录文件，失败时保留旧真值。
    await files.batch({ operations: [
      { type: "put", path: p2pkhHistoryPath(network), bytes: serializeP2pkhHistoryFile(records) },
      { type: "delete", path: `${network}/history.json` },
    ] });
  }

  return {
    getStore(): BorrowedModuleFileStore { return files; },
    readHistory,
    writeHistory,
  };
}

export type P2pkhFileRepositoryHandle = ReturnType<typeof createP2pkhFileRepository>;
