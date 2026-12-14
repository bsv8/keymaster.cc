import windowContract from "../public/window.js";
import workerContract from "../public/worker.js";
import { runtimeUnit, type PluginContext, type PluginManifest, type PluginSetup } from "@keymaster/contracts";
import { SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS } from "../settingsWorkerContract.js";

const definition = {
  id: "settings",
  name: "Settings",
  description: "统一设置读写唯一入口：普通覆盖集中存储，特殊作用域保持隔离。",
  units: [runtimeUnit(windowContract), runtimeUnit(workerContract, [SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS])],
  async setup(ctx: PluginContext) {
    ctx.extension.registerSettingsReset?.(async () => {
      ctx.scope.assertActive();
      // 私有 RPC 直连 Worker（与 Market/Connect 同模式）；授权见 settingsPrivateCapabilities。
      const rpc = ctx.privateCapability(SETTINGS_PRIVATE_COMMAND);
      await rpc.call({ type: "resetAll" }, { signal: ctx.scope.signal, timeoutMs: 120_000 });
    });

    return () => undefined;
  },
} satisfies PluginManifest & { setup: PluginSetup };

const { setup: settingsSetup, ...settingsPlugin } = definition;

export default function windowPlugin() {
  return { manifest: settingsPlugin, setup: settingsSetup };
}
