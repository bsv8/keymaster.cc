import windowContract from "../public/window.js";
import workerContract from "../public/worker.js";
import { DISPLAY_SETTINGS, THEME_MODES, ACCENT_IDS, type Appearance, runtimeUnit, type PluginContext, type PluginManifest, type PluginSetup } from "@keymaster/contracts";
import { SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS } from "../settingsWorkerContract.js";

const definition = {
  id: "settings",
  name: "Settings",
  description: "统一设置读写唯一入口：普通覆盖集中存储，特殊作用域保持隔离。",
  units: [runtimeUnit(windowContract), runtimeUnit(workerContract, [SETTINGS_PRIVATE_COMMAND, SETTINGS_PRIVATE_EVENTS])],
  async setup(ctx: PluginContext) {
    const command = () => ctx.privateCapability(SETTINGS_PRIVATE_COMMAND);
    const mode = "display.appearance.mode";
    const accent = "display.appearance.accent";
    const advanced = "display.advanced.visible";
    ctx.provide(DISPLAY_SETTINGS, {
      async read() {
        const { snapshot } = await command().call({ type: "snapshot" }, { signal: ctx.scope.signal });
        const saved = { mode: snapshot.user[mode], accent: snapshot.user[accent] } as Appearance;
        if (saved.mode !== undefined && !THEME_MODES.includes(saved.mode)) throw new Error("Invalid theme mode");
        if (saved.accent !== undefined && !ACCENT_IDS.includes(saved.accent)) throw new Error("Invalid accent");
        return saved;
      },
      async patch(changes: Appearance) {
        const fields: Record<string, string> = {};
        if (changes.mode !== undefined) {
          if (!THEME_MODES.includes(changes.mode)) throw new Error("Invalid theme mode");
          fields[mode] = changes.mode;
        }
        if (changes.accent !== undefined) {
          if (!ACCENT_IDS.includes(changes.accent)) throw new Error("Invalid accent");
          fields[accent] = changes.accent;
        }
        if (!Object.keys(fields).length) throw new Error("Invalid display settings");
        await command().call({ type: "patch", changes: fields }, { signal: ctx.scope.signal });
      },
      async readAdvanced() {
        const { value } = await command().call({ type: "get", key: advanced }, { signal: ctx.scope.signal });
        if (typeof value !== "boolean") throw new Error("Invalid advanced settings visibility");
        return value;
      },
      async patchAdvanced(visible: boolean) {
        if (typeof visible !== "boolean") throw new Error("Invalid advanced settings visibility");
        await command().call({ type: "patch", changes: { [advanced]: visible } }, { signal: ctx.scope.signal });
      },
    });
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
