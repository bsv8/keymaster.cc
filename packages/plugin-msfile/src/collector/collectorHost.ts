// Worker 侧采集宿主：按 owner 持有采集服务实例，随会话世代自停。
// 控制面在锁定时被顶层门禁拦截；定时器每次触发前复核存活，失效即自停。

import type { ActiveKeyCrypto, PluginDatabaseConnection } from "@keymaster/contracts";
import { CollectorService } from "./collectorService.js";

export interface CollectorHostDeps {
  volume: import("@keymaster/contracts").MsFileVolume;
  /** msfile 插件库连接（采集状态与端点同库）。 */
  database: PluginDatabaseConnection | (() => Promise<PluginDatabaseConnection> | PluginDatabaseConnection);
  /** owner 的 Vault 签名能力。 */
  crypto: () => Promise<ActiveKeyCrypto>;
  /** 会话存活判定（epoch 一致且已解锁）。 */
  isAlive: () => boolean;
  /** dev 诊断开关。 */
  settings: import("@keymaster/contracts").SettingsService;
  defaultEnabled: boolean;
  defaultEndpoint: string;
  diagnostics: boolean;
}

const instances = new Map<string, { epoch: string; service: CollectorService }>();

/** 取当前 owner 的采集服务；世代变化时重建（旧实例自停）。 */
export function collectorForOwner(owner: string, epoch: string, deps: CollectorHostDeps): CollectorService {
  const current = instances.get(owner);
  if (current && current.epoch === epoch) return current.service;
  current?.service.stop();
  const service = new CollectorService({
    volume: deps.volume,
    settings: deps.settings,
    defaultEnabled: deps.defaultEnabled,
    defaultEndpoint: deps.defaultEndpoint,
    database: deps.database,
    crypto: deps.crypto,
    isAlive: deps.isAlive,
    diagnostics: deps.diagnostics,
  });
  service.start();
  instances.set(owner, { epoch, service });
  return service;
}

/** 旧实例迟到的清理不能停止新世代的服务。 */
export function stopCollectorForOwner(owner: string, expected?: CollectorService): void {
  const current = instances.get(owner);
  if (current && (!expected || expected === current.service)) {
    current.service.stop();
    instances.delete(owner);
  }
}
