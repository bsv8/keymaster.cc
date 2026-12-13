// P2PKH 身份根内文件仓储：setting.json + history.json。
// 网络已由外层 <network>/<publicKeyHex>/ 隔离，模块内不重复分目录。
//
// 真值规则（2026-09-20 解耦）：
//   - raw tx / UTXO / 花费关系不再落盘，也不再有 tx/height 目录；
//   - 历史文件只保存 WoC history 的 txid/height/fee 元数据；
//   - 完整分页成功后才整文件替换；读取失败按“历史不可用”处理，不清空
//     调用方已持有的数据；
//   - 损坏文件跳过并记录，不影响其它文件。

import type { BorrowedModuleFileStore } from "@keymaster/contracts";
import {
  P2PKH_SETTING_FILE_NAME,
  P2PKH_USER_SETTING_FILE_NAME,
  parseP2pkhHistoryFile,
  parseP2pkhSettingFile,
  parseP2pkhUserSettingFile,
  p2pkhHistoryPath,
  resolveP2pkhSetting,
  serializeP2pkhHistoryFile,
  serializeP2pkhSettingFile,
  serializeP2pkhUserSettingFile,
  type P2pkhFileNetwork,
  type P2pkhHistoryEntryV1,
  type P2pkhResolvedSetting,
  type P2pkhUserSettingOverrides,
} from "./p2pkhFileFormats.js";

const NETWORKS: readonly P2pkhFileNetwork[] = ["main", "test"];

function assertNetwork(network: P2pkhFileNetwork): P2pkhFileNetwork {
  if (!NETWORKS.includes(network)) throw new Error("P2PKH network is invalid");
  return network;
}

/** Repository 只接收 Host 已绑定网络身份的 `p2pkh/` 文件根。硬切换：旧 setting.json 不读取，只用 user-setting.json。 */
export function createP2pkhFileRepository(files: BorrowedModuleFileStore) {
  async function readSetting(): Promise<P2pkhResolvedSetting> {
    // 旧文件不读取、不迁移；损坏按缺失处理，不阻塞钱包。
    return resolveP2pkhSetting();
  }

  async function writeSetting(_setting: P2pkhResolvedSetting): Promise<void> {
    // 旧路径写入已删除；新体系只写 user-setting.json。
    throw new Error("P2PKH legacy setting.json write is removed; use user-setting overrides");
  }

  async function readUserSetting(): Promise<P2pkhUserSettingOverrides> {
    const object = await files.get(P2PKH_USER_SETTING_FILE_NAME);
    if (!object) return {};
    const parsed = parseP2pkhUserSettingFile(object.bytes);
    if (!parsed) throw new Error("P2PKH user-setting.json is corrupt");
    return parsed;
  }

  async function writeUserSetting(overrides: P2pkhUserSettingOverrides): Promise<void> {
    if (!overrides.providerConfigs?.woc?.requestsPerSecond) {
      try { await files.delete(P2PKH_USER_SETTING_FILE_NAME); } catch { /* missing is fine */ }
      return;
    }
    await files.put(P2PKH_USER_SETTING_FILE_NAME, serializeP2pkhUserSettingFile(overrides));
  }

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
    readSetting,
    writeSetting,
    readUserSetting,
    writeUserSetting,
    readHistory,
    writeHistory,
  };
}

export type P2pkhFileRepositoryHandle = ReturnType<typeof createP2pkhFileRepository>;
