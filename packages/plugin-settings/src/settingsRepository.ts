import {
  validateSettingsValue,
  type BsvNetwork,
  type SqliteDomainClient,
  type SqliteStep,
  type SettingsKey,
  type SettingsValueMap,
} from "@keymaster/contracts";

const SETTINGS_DOC_VERSION = 1;
const DOMAIN = "settings";

export interface SettingsOverridesDocument {
  version: number;
  revision: number;
  user: Partial<{ [K in SettingsKey]: SettingsValueMap[K] }>;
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
 * Settings 覆盖仓储（SQLite 域）：read 在一个读事务内取全部分行与 revision；
 * write 先读快照算差分，再以 CAS 条件写 revision 守门、只写变更行、删除被清除行，
 * 全部步骤同事务提交。显式 false、零、空串与缺失分别验证。
 * 连接由装配按公钥签发受限客户端，本仓储不关闭连接。
 *
 * 网络作用域：`display.*` 是浏览器级外观/语言，全网共用、原键存储；其余链
 * 相关键以 `<network>:<key>` 前缀行存储。read 只暴露当前网络与 display 行，
 * write 只删除/更新当前作用域的行，另一网络的覆盖原样保留（切回继续可用），
 * 单独的 key 不会跨网覆盖。revision 为库内全局单调值，两网共用。
 */
export function openSettingsRepository(client: SqliteDomainClient, network: () => BsvNetwork): SettingsRepository {
  const storageKey = (key: string): string => key.startsWith("display.") ? key : `${network()}:${key}`;
  const logicalKey = (storedKey: string): string | undefined => {
    if (storedKey.startsWith("display.")) return storedKey;
    const prefix = `${network()}:`;
    return storedKey.startsWith(prefix) ? storedKey.slice(prefix.length) : undefined;
  };
  const inCurrentScope = (storedKey: string): boolean => logicalKey(storedKey) !== undefined;
  let observedRevision: number | null = null;

  async function readSnapshot(): Promise<{ rows: { key: string; valueJson: string }[]; revision: number }> {
    const [all, meta] = await client.transact(DOMAIN, [
      { statementId: "settings.readAll" },
      { statementId: "settings.readRevision" },
    ]);
    const rows = (all?.rows ?? []).map((row) => ({
      key: String(row.key),
      valueJson: String(row.value_json),
    }));
    const rawRevision = meta?.rows[0]?.value;
    const revision = typeof rawRevision === "bigint" ? Number(rawRevision) : (rawRevision as number | undefined) ?? 0;
    return { rows, revision };
  }

  return {
    async read() {
      const { rows, revision } = await readSnapshot();
      if (rows.length === 0 && revision === 0) {
        observedRevision = 0;
        return null;
      }
      const user: SettingsOverridesDocument["user"] = {};
      for (const row of rows) {
        const logical = logicalKey(row.key);
        if (logical === undefined) continue;
        const value: unknown = JSON.parse(row.valueJson);
        (user as Record<string, unknown>)[logical] = validateSettingsValue(logical as SettingsKey, value);
      }
      observedRevision = revision;
      return { version: SETTINGS_DOC_VERSION, revision, user };
    },

    async write(document) {
      if (document.version !== SETTINGS_DOC_VERSION) throw new Error("Settings overrides document is invalid");
      const expectedCurrent = observedRevision ?? 0;
      if (document.revision !== expectedCurrent + 1) {
        conflict(`Settings revision conflict: expected ${expectedCurrent + 1}, actual ${expectedCurrent + 1}`);
      }
      const { rows, revision: currentRevision } = await readSnapshot();
      if (currentRevision !== expectedCurrent) {
        conflict(`Settings revision conflict: expected ${expectedCurrent + 1}, actual ${currentRevision + 1}`);
      }
      const currentByKey = new Map(rows.map((row) => [row.key, row.valueJson] as const));
      const nextByKey = new Map(
        Object.entries(document.user).map(([key, value]) => [storageKey(key), JSON.stringify(value)] as const),
      );
      const steps: SqliteStep[] = [
        {
          statementId: "settings.casRevision",
          params: [document.revision, expectedCurrent],
          expectChanges: 1,
        },
      ];
      for (const key of currentByKey.keys()) {
        // 只删除当前作用域（当前网络或 display）的行；另一网络的覆盖保留。
        if (inCurrentScope(key) && !nextByKey.has(key)) steps.push({ statementId: "settings.deleteRow", params: [key] });
      }
      for (const [key, valueJson] of nextByKey) {
        if (currentByKey.get(key) !== valueJson) {
          steps.push({ statementId: "settings.upsertRow", params: [key, valueJson] });
        }
      }
      try {
        await client.transact(DOMAIN, steps);
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") {
          throw conflict(`Settings revision conflict: expected ${expectedCurrent + 1}`);
        }
        throw error;
      }
      observedRevision = document.revision;
    },
  };
}
