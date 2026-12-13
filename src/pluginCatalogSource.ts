import type { PluginManifest, PluginSetup } from "@keymaster/contracts";
import { createPlugins } from "../generated/window.js";

/** 发行清单和 Window 实现共用生成器固定的插件集合。 */
export const WEB_PLUGIN_IMPLEMENTATIONS: readonly { manifest: PluginManifest; setup: PluginSetup }[] = createPlugins();
export const WEB_PLUGIN_CATALOG_SOURCE = WEB_PLUGIN_IMPLEMENTATIONS.map(entry => entry.manifest);
