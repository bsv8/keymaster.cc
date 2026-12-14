import { validateSettingsValue, type BorrowedModuleFileStore, type SettingsKey, type SettingsValueMap } from "@keymaster/contracts";

const OVERRIDES_FILE = "overrides.json";
const SETTINGS_DOC_VERSION = 1;

export interface SettingsOverridesDocument {
  version: number;
  revision: number;
  user: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
}

function isDocument(value: unknown): value is SettingsOverridesDocument {
  if (!value || typeof value !== "object") return false;
  const doc = value as Record<string, unknown>;
  if (doc.version !== SETTINGS_DOC_VERSION) return false;
  if (!Number.isSafeInteger(doc.revision) || (doc.revision as number) < 0) return false;
  if (!doc.user || typeof doc.user !== "object" || Array.isArray(doc.user)) return false;
  if ("version" in (doc.user as object) || "revision" in (doc.user as object)) return false;
  return true;
}

export interface SettingsRepository {
  read(): Promise<SettingsOverridesDocument | null>;
  write(document: SettingsOverridesDocument): Promise<void>;
}

/** 服务串行提交完整快照。存储层只读写一次，冲突和 I/O 错误交给调用方。 */
export function openSettingsRepository(store: BorrowedModuleFileStore): SettingsRepository {
  let fileRevision: string | undefined;
  return {
    async read() {
      const file = await store.get(OVERRIDES_FILE);
      if (!file) return null;
      const document: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
      if (!isDocument(document)) throw new Error("Settings overrides document is invalid");
      for (const [key, value] of Object.entries(document.user)) validateSettingsValue(key as SettingsKey, value);
      fileRevision = file.revision;
      return document;
    },
    async write(document) {
      const stored = await store.put(OVERRIDES_FILE, new TextEncoder().encode(JSON.stringify(document)), {
        contentType: "application/json",
        ...(fileRevision === undefined ? { ifNoneMatch: true as const } : { ifRevision: fileRevision }),
      });
      fileRevision = stored.revision;
    },
  };
}
