import { defineCapability } from "webloom-framework";
import { type SettingsService, type PlatformRootStore } from "@keymaster/contracts";
import { ACCENT_IDS, THEME_MODES, type Appearance } from "../public/appearance.js";


type Request = { walletGeneration: string } & ({ action: "read" } | { action: "reset" } | { action: "save"; patch: Appearance });

function parseAppearance(value: unknown): Appearance {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid appearance settings");
  const { mode, accent } = value as Appearance;
  if (mode !== undefined && !THEME_MODES.includes(mode)) throw new Error("Invalid theme mode");
  if (accent !== undefined && !ACCENT_IDS.includes(accent)) throw new Error("Invalid accent");
  return { ...(mode === undefined ? {} : { mode }), ...(accent === undefined ? {} : { accent }) };
}

// 只有 Storage Window 持有票据。跨线程只传外观字段，不传文件名和存储句柄。
export const PRIVATE_APPEARANCE = defineCapability<Request, Appearance>({
  kind: "rpc", id: "storage.private.appearance", version: "1",
  request: { parse(value: unknown): Request {
    const request = value as Request;
    const { walletGeneration } = request;
    if (typeof walletGeneration !== "string" || !walletGeneration) throw new Error("Missing wallet generation");
    if (request.action === "read" || request.action === "reset") return { walletGeneration, action: request.action };
    if (request.action === "save") {
      const patch = parseAppearance(request.patch);
      if (patch.mode || patch.accent) return { walletGeneration, action: "save", patch };
    }
    throw new Error("Invalid appearance request");
  } },
  response: { parse: parseAppearance },
});

// 同一 Worker 的所有标签页共用一个队列，单字段更新不能覆盖另一页刚写入的字段。
export function createAppearanceHandler(
  settings: () => SettingsService,
  root: () => PlatformRootStore | undefined,
  run: (kind: "read" | "write", signal: AbortSignal, execute: (signal: AbortSignal) => Promise<Appearance>) => Promise<Appearance>,
) {
  let tail = Promise.resolve();
  return (request: Request, signal: AbortSignal) => {
    const bound = root();
    const result = tail.then(() => run(request.action === "read" ? "read" : "write", signal, async signal => {
      signal.throwIfAborted();
      if (!bound || bound !== root() || bound.walletGeneration !== request.walletGeneration) {
        throw new Error("Appearance storage unavailable");
      }
      const service = settings();
      const mode = "display.appearance.mode";
      const accent = "display.appearance.accent";
      if (request.action === "reset") {
        await service.clear([mode, accent]);
        return {};
      }
      if (request.action === "save") {
        await service.patch({
          ...(request.patch.mode ? { [mode]: request.patch.mode } : {}),
          ...(request.patch.accent ? { [accent]: request.patch.accent } : {}),
        });
      }
      const user = await service.overrides([mode, accent]);
      return parseAppearance({ mode: user[mode], accent: user[accent] });
    }));
    tail = result.then(() => {}, () => {});
    return result;
  };
}
