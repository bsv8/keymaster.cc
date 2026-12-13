import { defineCapability } from "webloom-framework";
import { CENTRAL_STORAGE_DECLARATIONS, type PlatformRootStore } from "@keymaster/contracts";
import { ACCENT_IDS, THEME_MODES, type Appearance } from "../public/appearance.js";

const path = "user-setting.json";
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
      const target = await bound.openModuleFileStore({ declaration: CENTRAL_STORAGE_DECLARATIONS.pageFiles });
      try {
        if (request.action === "reset") {
          await target.delete(path, { signal });
          return {};
        }
        const file = await target.get(path, { signal });
        const current = file ? parseAppearance(JSON.parse(new TextDecoder().decode(file.bytes))) : {};
        if (request.action === "read") return current;
        const next = { ...current, ...request.patch };
        await target.put(path, new TextEncoder().encode(JSON.stringify(next)), {
          signal, contentType: "application/json", ...(file ? { ifRevision: file.revision } : { ifNoneMatch: true }),
        });
        return next;
      } finally {
        target.close();
      }
    }));
    tail = result.then(() => {}, () => {});
    return result;
  };
}
