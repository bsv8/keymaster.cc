import { usePluginI18n } from "@keymaster/runtime";
import { useConnectApps } from "./AppContext.js";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { LaunchRecordView } from "@keymaster/contracts";
import { reportLaunchExternal, reportLaunchFailure } from "./messageFeedback.js";
import { seedOfBytes } from "app-manifest-protocol";

/**
 * 启动器与详情共用视图：卡片只来自钱包本地已验证成功使用记录
 * （同公钥一张、最高成功版本），不联网同步市场目录、不采购。
 */
export function useAppsModel() {
  const { t: translate } = usePluginI18n();
  const { connect, host, message } = useConnectApps();
  const store = useMemo(() => {
    let current = host.snapshot();
    return { snapshot: () => current, subscribe: (listener: () => void) => {
      const update = () => { current = host.snapshot(); listener(); };
      const off = host.subscribe(update); update(); return off;
    } };
  }, [host]);
  const applications = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [busyKey, setBusyKey] = useState<string>();
  const launching = useRef(new Set<string>());

  const entries: LaunchRecordView[] = applications.launchRecords ?? [];

  async function run(key: string, start: () => Promise<unknown>) {
    if (launching.current.has(key)) return;
    launching.current.add(key);
    setBusyKey(key);
    try {
      const result = await start() as { reused?: boolean; reusedExternal?: boolean } | undefined;
      if (result) reportLaunchExternal(message, result as never, translate);
    } catch (error) {
      reportLaunchFailure(message, translate, error);
    } finally {
      launching.current.delete(key);
      setBusyKey(undefined);
    }
  }

  async function openUrl(url: string, expectedAppPublicKeyHex?: string) {
    let parsed: URL;
    try {
      parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("invalid");
    } catch {
      message.show(translate("connect.launcher.invalidUrl"), translate("connect.launcher.invalidUrl"));
      return;
    }
    await run(expectedAppPublicKeyHex?.toLowerCase() ?? `url:${parsed.href}`, () =>
      connect.launchAppView({ appOrigin: parsed.origin, appUrl: parsed.href, ...(expectedAppPublicKeyHex ? { expectedAppPublicKeyHex } : {}) }),
    );
  }

  async function openFiles(manifestSeedHashHex: string, appPublicKeyHex?: string) {
    await run(appPublicKeyHex?.toLowerCase() ?? `files:${manifestSeedHashHex.toLowerCase()}`, () =>
      connect.launchAppView({ appOrigin: "", appUrl: "", manifestSeedHashHex, ...(appPublicKeyHex ? { expectedAppPublicKeyHex: appPublicKeyHex } : {}) }),
    );
  }

  /** 打开卡片默认渠道（同版本默认 = 上次成功渠道）。 */
  async function openManifestBytes(bytes: Uint8Array) {
    await run(`files:${seedOfBytes(bytes).seedHashHex}`, () =>
      connect.launchAppView({ appOrigin: "", appUrl: "", manifestBytes: bytes }),
    );
  }

  async function openRecord(record: LaunchRecordView) {
    if (record.channel === "files" && record.manifestSeedHashHex) {
      await openFiles(record.manifestSeedHashHex, record.appPublicKeyHex);
    } else if (record.url) {
      await openUrl(record.url, record.appPublicKeyHex);
    }
  }

  async function removeCard(key: string) {
    try {
      await host.removeLaunchCard?.(key);
      message.show(translate("connect.launcher.removed"), translate("connect.launcher.removed"));
    } catch {
      message.show(translate("connect.market.saveFailed"), translate("connect.market.saveFailed"));
    }
  }

  return { host, message, applications, entries, busyKey, openUrl, openFiles, openManifestBytes, openRecord, removeCard };
}
