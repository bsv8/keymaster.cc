import { runtimeUnit } from "@keymaster/contracts";
import windowContract from "../public/window.js";
import { type PluginManifest } from "@keymaster/contracts";
import { scanResources } from "../resources.js";
import { scanSetup } from "../manifestUi.js";

const scanPlugin = {
  id: windowContract.id,
  name: "Scan",
  description: "本地扫码和受作用域约束的 URI 路由。",
  units: [runtimeUnit(windowContract)],
  i18n: scanResources,
} satisfies PluginManifest;

export default function windowPlugin() {
  return { manifest: scanPlugin, setup: scanSetup };
}
