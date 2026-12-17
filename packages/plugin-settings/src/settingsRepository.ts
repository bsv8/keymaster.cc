import {
  validateSettingsValue,
  type PluginDatabaseConnection,
  type SettingsKey,
  type SettingsValueMap,
} from "@keymaster/contracts";
import { idbRequest } from "@keymaster/runtime/storage";
import { SETTINGS_META_STORE, SETTINGS_OVERRIDES_STORE, SETTINGS_REVISION_KEY } from "./database.js";

const SETTINGS_DOC_VERSION = 1;

export interface SettingsOverridesDocument {
  version: number;
  revision: number;
  user: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
}

interface OverrideRow {
  key: string;
  valueJson: string;
}

interface MetaRow {
  key: string;
  value: number;
}

export interface SettingsRepository {
  read(): Promise<SettingsOverridesDocument | null>;
  write(document: SettingsOverridesDocument): Promise<void>;
}

function conflict(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "storage_conflict";
  throw error;
}

/**
 * 标量覆盖按设置键分行存于本插件库（细则 §三 settings 行）：
 * read 只在服务首次载入时整表装配（键数以声明目录为准），
 * write 在一个事务内只写变更行、删除被清除行并推进全局 revision；
 * 显式 false、零、空串与缺失分别验证，不把整份对象换名重存。
 * 连接由钱包装配统一调度，本仓储不关闭连接。
 */
export function openSettingsRepository(connection: PluginDatabaseConnection): SettingsRepository {
  let observedRevision: number | null = null;

  return {
    async read() {
      const { rows, revision } = await connection.run(
        [SETTINGS_OVERRIDES_STORE, SETTINGS_META_STORE],
        "readonly",
        async (tx) => {
          const [overrideRows, meta] = await Promise.all([
            idbRequest(tx.objectStore(SETTINGS_OVERRIDES_STORE).getAll() as IDBRequest<OverrideRow[]>),
            idbRequest(tx.objectStore(SETTINGS_META_STORE).get(SETTINGS_REVISION_KEY) as IDBRequest<MetaRow | undefined>),
          ]);
          return { rows: overrideRows, revision: meta?.value ?? 0 };
        },
      );
      if (rows.length === 0 && revision === 0) {
        observedRevision = 0;
        return null;
      }
      const user: SettingsOverridesDocument["user"] = {};
      for (const row of rows) {
        const value: unknown = JSON.parse(row.valueJson);
        (user as Record<string, unknown>)[row.key] = validateSettingsValue(row.key as SettingsKey, value);
      }
      observedRevision = revision;
      return { version: SETTINGS_DOC_VERSION, revision, user };
    },

    async write(document) {
      if (document.version !== SETTINGS_DOC_VERSION) throw new Error("Settings overrides document is invalid");
      await connection.run(
        [SETTINGS_OVERRIDES_STORE, SETTINGS_META_STORE],
        "readwrite",
        async (tx) => {
          const overrides = tx.objectStore(SETTINGS_OVERRIDES_STORE);
          const meta = tx.objectStore(SETTINGS_META_STORE);
          const [currentRows, metaRow] = await Promise.all([
            idbRequest(overrides.getAll() as IDBRequest<OverrideRow[]>),
            idbRequest(meta.get(SETTINGS_REVISION_KEY) as IDBRequest<MetaRow | undefined>),
          ]);
          const currentRevision = metaRow?.value ?? 0;
          const expectedCurrent = observedRevision ?? 0;
          if (currentRevision !== expectedCurrent || document.revision !== expectedCurrent + 1) {
            conflict(`Settings revision conflict: expected ${expectedCurrent + 1}, actual ${currentRevision + 1}`);
          }
          const currentByKey = new Map(currentRows.map((row) => [row.key, row.valueJson] as const));
          const nextByKey = new Map(
            Object.entries(document.user).map(([key, value]) => [key, JSON.stringify(value)] as const),
          );
          for (const key of currentByKey.keys()) {
            if (!nextByKey.has(key)) overrides.delete(key);
          }
          for (const [key, valueJson] of nextByKey) {
            if (currentByKey.get(key) !== valueJson) overrides.put({ key, valueJson });
          }
          meta.put({ key: SETTINGS_REVISION_KEY, value: document.revision });
        },
      );
      observedRevision = document.revision;
    },
  };
}
