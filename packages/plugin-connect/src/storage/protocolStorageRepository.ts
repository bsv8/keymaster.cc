import { DomainSettingsError, validateDomainDirectory, type DomainDirectory, type DomainService } from "../domain.js";
import { compareAppVersions } from "app-manifest-protocol";
import { builtinRecordId, sameNetworkIdentity, usedRecordId, type NetworkIdentity, type SqliteDomainClient, type SqliteValue, type SettingsService } from "@keymaster/contracts";
import type {
  ApplicationAuthorizationSettings, ApplicationActivityOperationRecord, ApplicationActivitySessionRecord, ApplicationActivitySessionSummary,
  ConnectSessionRecord, ProtocolCommandRecord, ProtocolFeePoolDeliveryRecord,
  ProtocolFeePoolRecord, ProtocolConnectPaymentRecord, ProtocolOriginSettingsRecord, ConnectStorageRepository,
  ApplicationConnectionEvent, LaunchRecord, LaunchCommitInput, ProtocolMethod, ConnectMsFileReadRecord,
} from "@keymaster/contracts";
import { authorizationSettingsKey } from "../applicationPermissions.js";

/** App 表行键：v2|网络|钱包公钥|本地标识（内置行可无公钥，公钥不再充当主键）。 */
export function launchRecordKey(network: string, walletPublicKeyHex: string, recordId: string): string {
  return `v2|${network}|${walletPublicKeyHex.toLowerCase()}|${recordId}`;
}

/** 补齐旧行/调用方省略的本地标识与类型（迁移行已带完整字段，此处仅作防御）。 */
function normalizeLaunchRecord(record: LaunchRecord): LaunchRecord {
  const appPublicKeyHex = record.appPublicKeyHex?.toLowerCase();
  const type = record.type ?? (record.builtinId ? "builtin" : "used");
  const id = record.id ?? (type === "builtin" && record.builtinId ? builtinRecordId(record.builtinId) : appPublicKeyHex ? usedRecordId(appPublicKeyHex) : record.id);
  return { ...record, id: id as string, type, appPublicKeyHex };
}

function launchUpsertParams(record: LaunchRecord): SqliteValue[] {
  return [
    launchRecordKey(record.network, record.walletPublicKeyHex, record.id),
    record.id,
    record.type,
    record.builtinId ?? null,
    record.walletPublicKeyHex.toLowerCase(),
    record.appPublicKeyHex?.toLowerCase() ?? null,
    record.network,
    JSON.stringify(record),
  ];
}

function maxLaunchVersion(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return compareAppVersions(a, b) > 0 ? a : b;
}

/** 将一次成功合并进既有行（同版本合并渠道，高版本整份替换）；survivor 缺席为新建行。 */
function mergedLaunchRecord(survivor: LaunchRecord | undefined, input: LaunchCommitInput, alreadyCounted: boolean): LaunchRecord {
  const pubkey = input.appPublicKeyHex.toLowerCase();
  const wallet = input.walletPublicKeyHex.toLowerCase();
  let currentVersion = survivor?.currentVersion;
  let url = survivor?.url;
  let files = survivor?.files;
  if (!currentVersion || compareAppVersions(input.version, currentVersion) > 0) {
    currentVersion = input.version;
    url = undefined;
    files = undefined;
  }
  if (input.channel === "url" && input.url) url = input.url;
  if (input.channel === "files" && input.files) files = input.files;
  return normalizeLaunchRecord({
    ...(survivor ? {
      id: survivor.id, type: survivor.type,
      ...(survivor.builtinId ? { builtinId: survivor.builtinId } : {}),
      ...(survivor.configName ? { configName: survivor.configName } : {}),
      ...(survivor.configUrl ? { configUrl: survivor.configUrl } : {}),
    } : { id: usedRecordId(pubkey), type: "used" as const }),
    appPublicKeyHex: pubkey,
    network: input.network,
    walletPublicKeyHex: wallet,
    currentVersion,
    floorVersion: maxLaunchVersion(survivor?.floorVersion ?? "", input.version),
    lastChannel: input.channel,
    ...(url ? { url } : {}),
    ...(files ? { files } : {}),
    successCount: alreadyCounted ? (survivor?.successCount ?? 0) : ((survivor?.successCount ?? 0) + 1),
    lastSuccessAt: alreadyCounted ? (survivor?.lastSuccessAt ?? Date.now()) : Date.now(),
    ...(input.instanceId ? { lastCommitInstanceId: input.instanceId } : survivor?.lastCommitInstanceId ? { lastCommitInstanceId: survivor.lastCommitInstanceId } : {}),
  });
}

export const CONNECT_STORAGE_VERSION = 1;

const DOMAIN = "protocol";

function conflict(): Error { return Object.assign(new Error("Connect document revision conflict"), { code: "storage_conflict" }); }

/** 键序无关的稳定比较（目录行级差异判断用），undefined 字段视为缺失。 */

function parseRecord<T>(json: unknown): T {
  return JSON.parse(String(json)) as T;
}



/** 由发布头行 + URL/文件子行组装整份发布（子行已按 ord 排序，不跨来源拼接）。 */



function networkKeyOf(identity: ProtocolConnectPaymentRecord["networkIdentity"]): string {
  return `${identity.bsvNetwork}:${identity.publicKeyHex.toLowerCase()}`;
}

function assertReadKey(key: string): void {
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new Error("Invalid file operation key");
}

/**
 * Connect 自有数据库仓储（共享 SQLite 的 protocol 域）：App 表、许可、事件、来源、
 * 费用池、交付、付款、会话、命令、文件读取与域名服务均为行级记录，
 * 写入按行差异替换并在同一事务内完成（付款 claim 与 revision 条件写由
 * 守卫语句原子完成）。连接由装配统一调度签发受限客户端。
 * 应用打开方式仍走 Settings 服务（由调用方注入）；未注入时该组方法明确失败。
 */
export function openConnectApplicationRepository(
  client: SqliteDomainClient,
  settings?: SettingsService,
  identity?: () => NetworkIdentity | undefined,
): { repository: ConnectStorageRepository } {
  // 历史类记录（事件/命令/活动/交付）按当前运行网络盖章与过滤：写入优先取
  // 记录自带网络（活动会话/操作、交付资产），缺席时取装配注入的当前身份；
  // 无身份时列表返回空、写入拒绝，绝不落到任一网络名下。
  const stampNetwork = (preferred?: "main" | "test"): "main" | "test" => {
    if (preferred === "main" || preferred === "test") return preferred;
    const current = identity?.();
    if (!current) throw new Error("Connect storage identity is unavailable");
    return current.bsvNetwork;
  };
  const listNetwork = (): "main" | "test" | undefined => identity?.()?.bsvNetwork;
  const loadFeePoolDelivery = async (id: string): Promise<ProtocolFeePoolDeliveryRecord | null> => {
    const rows = await client.query(DOMAIN, "protocol.getFeePoolDelivery", [id]);
    return rows[0] ? parseRecord<ProtocolFeePoolDeliveryRecord>(rows[0].record_json) : null;
  };
  const loadConnectPayment = async (key: string): Promise<ProtocolConnectPaymentRecord | null> => {
    const rows = await client.query(DOMAIN, "protocol.getPayment", [key]);
    return rows[0] ? parseRecord<ProtocolConnectPaymentRecord>(rows[0].record_json) : null;
  };
  const loadConnectRead = async (key: string): Promise<ConnectMsFileReadRecord | undefined> => {
    const rows = await client.query(DOMAIN, "protocol.getConnectRead", [key]);
    return rows[0] ? parseRecord<ConnectMsFileReadRecord>(rows[0].record_json) : undefined;
  };
  let launchCommitTail: Promise<void> = Promise.resolve();
  // 启动记录全部写入（候选/成功提交/移除）共用同一串行仲裁，事务内读最新记录合并。
  const serializeLaunchWrite = <T,>(run: () => Promise<T>): Promise<T> => {
    const op = launchCommitTail.then(run, run);
    launchCommitTail = op.then(() => undefined, () => undefined);
    return op;
  };
  const repository: ConnectStorageRepository = {
    async getApplicationOpenMode() {
      if (!settings) throw new Error("Application open mode settings unavailable");
      return settings.get("connect.applicationOpenMode");
    },
    async setApplicationOpenMode(mode) {
      if (!settings) throw new Error("Application open mode settings unavailable");
      await settings.set("connect.applicationOpenMode", mode);
    },
    async resetApplicationOpenMode() {
      if (!settings) throw new Error("Application open mode settings unavailable");
      await settings.clear(["connect.applicationOpenMode"]);
    },
    async listApplicationEvents() {
      const network = listNetwork();
      if (!network) return [];
      const rows = await client.query(DOMAIN, "protocol.listEvents", [network]);
      return rows.map((row) => parseRecord<ApplicationConnectionEvent>(row.record_json));
    },
    async putApplicationEvent(event) {
      await client.execute(DOMAIN, "protocol.insertEvent", [
        event.id,
        event.applicationKey,
        event.at,
        event.kind ?? null,
        event.method ?? null,
        JSON.stringify(event),
        stampNetwork(),
      ]);
    },
    async getLaunchRecord(key) {
      const rows = await client.query(DOMAIN, "protocol.getLaunchRecord", [key]);
      return rows[0] ? normalizeLaunchRecord(parseRecord<LaunchRecord>(rows[0].record_json)) : null;
    },
    async getLaunchRecordByPubkey(network, walletPublicKeyHex, appPublicKeyHex) {
      const rows = await client.query(DOMAIN, "protocol.getLaunchRecordByPubkey", [network, walletPublicKeyHex.toLowerCase(), appPublicKeyHex.toLowerCase()]);
      return rows[0] ? normalizeLaunchRecord(parseRecord<LaunchRecord>(rows[0].record_json)) : null;
    },
    async getLaunchRecordById(network, walletPublicKeyHex, recordId) {
      const rows = await client.query(DOMAIN, "protocol.getLaunchRecordById", [network, walletPublicKeyHex.toLowerCase(), recordId]);
      return rows[0] ? normalizeLaunchRecord(parseRecord<LaunchRecord>(rows[0].record_json)) : null;
    },
    async listLaunchRecords(network, walletPublicKeyHex) {
      const rows = await client.query(DOMAIN, "protocol.listLaunchRecords", [network, walletPublicKeyHex.toLowerCase()]);
      return rows.map((row) => normalizeLaunchRecord(parseRecord<LaunchRecord>(row.record_json)));
    },
    async upsertLaunchRecord(record) {
      await client.execute(DOMAIN, "protocol.upsertLaunchRecord", launchUpsertParams(normalizeLaunchRecord(record)));
    },
    async ensureBuiltinLaunchRecords(network, walletPublicKeyHex, entries) {
      return serializeLaunchWrite(async () => {
        const wallet = walletPublicKeyHex.toLowerCase();
        const rows = await client.query(DOMAIN, "protocol.listLaunchRecords", [network, wallet]);
        const byBuiltin = new Map<string, LaunchRecord>();
        for (const row of rows) {
          const record = normalizeLaunchRecord(parseRecord<LaunchRecord>(row.record_json));
          if (record.type === "builtin" && record.builtinId) byBuiltin.set(record.builtinId, record);
        }
        for (const entry of entries) {
          const existing = byBuiltin.get(entry.id);
          if (!existing) {
            const record: LaunchRecord = {
              id: builtinRecordId(entry.id), type: "builtin", builtinId: entry.id,
              configName: entry.name, configUrl: entry.url,
              network, walletPublicKeyHex: wallet, floorVersion: "", successCount: 0, lastSuccessAt: 0,
            };
            await client.execute(DOMAIN, "protocol.upsertLaunchRecord", launchUpsertParams(record));
          } else if (existing.configName !== entry.name || existing.configUrl !== entry.url) {
            await client.execute(DOMAIN, "protocol.upsertLaunchRecord", launchUpsertParams({ ...existing, configName: entry.name, configUrl: entry.url }));
          }
        }
      });
    },
    async commitSuccessfulLaunch(input) {
      const run = async (): Promise<{ counted: boolean }> => {
        const pubkey = input.appPublicKeyHex.toLowerCase();
        const wallet = input.walletPublicKeyHex.toLowerCase();
        const rows = (await client.query(DOMAIN, "protocol.listLaunchRecords", [input.network, wallet]))
          .map((row) => normalizeLaunchRecord(parseRecord<LaunchRecord>(row.record_json)));
        const byPub = rows.find((record) => record.appPublicKeyHex === pubkey);
        const byBuiltin = input.builtinId ? rows.find((record) => record.type === "builtin" && record.builtinId === input.builtinId) : undefined;
        // 绑定状态机在串行区末检：已绑定其他公钥的内置行拒绝覆盖（不自动换绑、不混用资料）。
        if (byBuiltin?.appPublicKeyHex && byBuiltin.appPublicKeyHex.toLowerCase() !== pubkey) {
          throw Object.assign(new Error("builtin_pubkey_conflict: 内置应用已绑定其他公钥"), { code: "builtin_pubkey_conflict" });
        }
        const floorMax = [byPub?.floorVersion, byBuiltin?.floorVersion].reduce<string>(
          (best, value) => (value && (!best || compareAppVersions(value, best) > 0) ? value : best), "",
        );
        if (floorMax && compareAppVersions(input.version, floorMax) < 0) {
          throw Object.assign(new Error("app_version_downgrade: 应用版本低于本地最低版本"), { code: "app_version_downgrade" });
        }
        const survivor = byPub ?? byBuiltin;
        const alreadyCounted = !!input.instanceId && (survivor?.lastCommitInstanceId === input.instanceId || byBuiltin?.lastCommitInstanceId === input.instanceId);
        const merging = !!(byPub && byBuiltin && byPub.id !== byBuiltin.id);
        let record = mergedLaunchRecord(merging ? byBuiltin : survivor, input, alreadyCounted);
        let manifestKey: string | undefined;
        let mergedAwayKey: string | undefined;
        if (merging) {
          const pubRow = byPub!;
          if (pubRow.currentVersion && record.currentVersion && compareAppVersions(pubRow.currentVersion, record.currentVersion) > 0) {
            record = { ...record, currentVersion: pubRow.currentVersion, url: pubRow.url, files: pubRow.files, lastChannel: pubRow.lastChannel ?? record.lastChannel };
            if (pubRow.files) manifestKey = launchRecordKey(pubRow.network, pubRow.walletPublicKeyHex, pubRow.id);
          } else if (pubRow.currentVersion && pubRow.currentVersion === record.currentVersion) {
            if (!record.url && pubRow.url) record = { ...record, url: pubRow.url };
            if (!record.files && pubRow.files) {
              record = { ...record, files: pubRow.files };
              manifestKey = launchRecordKey(pubRow.network, pubRow.walletPublicKeyHex, pubRow.id);
            }
          }
          record = { ...record, floorVersion: maxLaunchVersion(record.floorVersion, pubRow.floorVersion) };
          const total = pubRow.successCount + (byBuiltin?.successCount ?? 0);
          record = { ...record, successCount: alreadyCounted ? total : total + 1 };
          mergedAwayKey = launchRecordKey(pubRow.network, pubRow.walletPublicKeyHex, pubRow.id);
        } else if (survivor?.files && record.files === survivor.files) {
          manifestKey = launchRecordKey(survivor.network, survivor.walletPublicKeyHex, survivor.id);
        }
        const key = launchRecordKey(record.network, record.walletPublicKeyHex, record.id);
        const steps: { statementId: string; params: SqliteValue[] }[] = [];
        // 合并时先删被吸收行（公钥唯一索引），再写存续行；应用单原文已在事务外读出。
        if (mergedAwayKey) {
          steps.push({ statementId: "protocol.deleteLaunchManifest", params: [mergedAwayKey] });
          steps.push({ statementId: "protocol.deleteLaunchRecord", params: [mergedAwayKey] });
        }
        if (input.manifest) {
          steps.push({ statementId: "protocol.upsertLaunchManifest", params: [key, pubkey, input.manifest as unknown as SqliteValue] });
        } else if (manifestKey && manifestKey !== key) {
          const blob = await client.query(DOMAIN, "protocol.getLaunchManifest", [manifestKey]);
          const value = blob[0]?.manifest as Uint8Array | ArrayBuffer | null | undefined;
          if (value) steps.push({ statementId: "protocol.upsertLaunchManifest", params: [key, pubkey, (value instanceof Uint8Array ? value : new Uint8Array(value)) as unknown as SqliteValue] });
        }
        steps.push({ statementId: "protocol.upsertLaunchRecord", params: launchUpsertParams(record) });
        await client.transact(DOMAIN, steps);
        return { counted: !alreadyCounted };
      };
      return serializeLaunchWrite(run);
    },
    async recordLaunchPending(input) {
      return serializeLaunchWrite(async () => {
        const pubkey = input.appPublicKeyHex.toLowerCase();
        const wallet = input.walletPublicKeyHex.toLowerCase();
        const rows = (await client.query(DOMAIN, "protocol.listLaunchRecords", [input.network, wallet]))
          .map((row) => normalizeLaunchRecord(parseRecord<LaunchRecord>(row.record_json)));
        const existing = rows.find((record) => record.appPublicKeyHex === pubkey);
        const record: LaunchRecord = existing ? {
          ...existing,
          pending: { manifestSeedHashHex: input.pending.manifestSeedHashHex, version: input.pending.version, channel: input.pending.channel, at: input.pending.at },
        } : {
          id: usedRecordId(pubkey), type: "used", appPublicKeyHex: pubkey,
          network: input.network, walletPublicKeyHex: wallet,
          floorVersion: "", successCount: 0, lastSuccessAt: 0,
          pending: { manifestSeedHashHex: input.pending.manifestSeedHashHex, version: input.pending.version, channel: input.pending.channel, at: input.pending.at },
        };
        await client.execute(DOMAIN, "protocol.upsertLaunchRecord", launchUpsertParams(record));
        return record;
      });
    },
    async deleteLaunchRecordRow(network, walletPublicKeyHex, recordId) {
      return serializeLaunchWrite(async () => {
        const wallet = walletPublicKeyHex.toLowerCase();
        const rows = await client.query(DOMAIN, "protocol.getLaunchRecordById", [network, wallet, recordId]);
        if (!rows[0]) return false;
        const key = launchRecordKey(network, wallet, recordId);
        await client.transact(DOMAIN, [
          { statementId: "protocol.deleteLaunchManifest", params: [key] },
          { statementId: "protocol.deleteLaunchRecord", params: [key] },
        ]);
        return true;
      });
    },
    async getLaunchManifest(key) {
      const rows = await client.query(DOMAIN, "protocol.getLaunchManifest", [key]);
      if (!rows[0]) return null;
      const value = rows[0].manifest as Uint8Array | ArrayBuffer | null;
      if (!value) return null;
      return value instanceof Uint8Array ? value : new Uint8Array(value);
    },
    async putLaunchManifest(key, appPublicKeyHex, manifest) {
      await client.execute(DOMAIN, "protocol.upsertLaunchManifest", [key, appPublicKeyHex.toLowerCase(), manifest as unknown as SqliteValue]);
    },
    async deleteLaunchManifest(key) {
      await client.execute(DOMAIN, "protocol.deleteLaunchManifest", [key]);
    },
    async deleteAppData(network, walletPublicKeyHex, appPublicKeyHex) {
      const pubkey = appPublicKeyHex.toLowerCase();
      const wallet = walletPublicKeyHex.toLowerCase();
      await client.transact(DOMAIN, [
        { statementId: "protocol.deletePaymentsByApp", params: [pubkey, `${network}:${wallet}`] },
        { statementId: "protocol.deleteActivityOperationsByApp", params: [pubkey, network] },
        { statementId: "protocol.deleteActivitySessionsByApp", params: [pubkey, network] },
        { statementId: "protocol.deleteEventsByApp", params: [pubkey, network] },
        { statementId: "protocol.deleteCommandsByApp", params: [pubkey, network] },
        { statementId: "protocol.deleteConnectReadsByApp", params: [pubkey, network] },
        { statementId: "protocol.deleteSessionsByApp", params: [pubkey, wallet, network] },
        { statementId: "protocol.deleteApplicationSettingsByKey", params: [authorizationSettingsKey(network, walletPublicKeyHex, appPublicKeyHex)] },
      ]);
    },
    async getApplicationAuthorizationSettings(key) {
      const rows = await client.query(DOMAIN, "protocol.getApplicationSettings", [key]);
      return rows[0] ? parseRecord<ApplicationAuthorizationSettings>(rows[0].record_json) : null;
    },
    async putApplicationAuthorizationSettings(settings, expectedRevision) {
      const stored: ApplicationAuthorizationSettings = { ...settings, revision: expectedRevision + 1 };
      try {
        if (expectedRevision === 0) {
          await client.transact(DOMAIN, [{
            statementId: "protocol.insertApplicationSettings",
            params: [stored.key, stored.appPublicKeyHex, JSON.stringify(stored), stored.key],
            expectChanges: 1,
          }]);
        } else {
          await client.transact(DOMAIN, [{
            statementId: "protocol.updateApplicationSettingsIfRevision",
            params: [JSON.stringify(stored), stored.key, expectedRevision],
            expectChanges: 1,
          }]);
        }
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflict();
        throw error;
      }
    },
    async recordApplicationPaymentBudgetSpend(input) {
      const stored: ApplicationAuthorizationSettings = { ...input.settings, revision: input.expectedSettingsRevision + 1 };
      try {
        await client.transact(DOMAIN, [
          {
            statementId: "protocol.updateApplicationSettingsIfRevision",
            params: [JSON.stringify(stored), stored.key, input.expectedSettingsRevision],
            expectChanges: 1,
          },
          {
            statementId: "protocol.updatePaymentIfRevision",
            params: [input.paymentRecord.status, JSON.stringify(input.paymentRecord), input.paymentRecord.key, input.expectedPaymentRevision],
            expectChanges: 1,
          },
        ]);
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflict();
        throw error;
      }
    },
    async listCommands() {
      const network = listNetwork();
      if (!network) return [];
      const rows = await client.query(DOMAIN, "protocol.listCommands", [network]);
      return rows.map((row) => parseRecord<ProtocolCommandRecord>(row.record_json));
    },
    async putCommand(record) {
      await client.execute(DOMAIN, "protocol.upsertCommand", [
        record.id,
        record.origin,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record),
        stampNetwork(),
        record.applicationKey?.toLowerCase() ?? null,
      ]);
    },
    async getCommand(id) {
      const rows = await client.query(DOMAIN, "protocol.getCommand", [id]);
      return rows[0] ? parseRecord<ProtocolCommandRecord>(rows[0].record_json) : null;
    },
    async listCommandsByOrigin(origin) {
      const network = listNetwork();
      if (!network) return [];
      const rows = await client.query(DOMAIN, "protocol.listCommandsByOrigin", [network, origin]);
      return rows.map((row) => parseRecord<ProtocolCommandRecord>(row.record_json));
    },
    async putActivitySession(record: ApplicationActivitySessionRecord) {
      await client.execute(DOMAIN, "protocol.upsertActivitySession", [
        record.id,
        record.appPublicKeyHex ?? null,
        record.origin,
        record.bindingId ?? null,
        record.startedAt,
        record.endedAt ?? null,
        record.status,
        JSON.stringify(record),
        stampNetwork(record.network),
      ]);
    },
    async getActivitySession(id: string) {
      const rows = await client.query(DOMAIN, "protocol.getActivitySession", [id]);
      return rows[0] ? parseRecord<ApplicationActivitySessionRecord>(rows[0].record_json) : null;
    },
    async getActivitySessionByBinding(bindingId: string) {
      const rows = await client.query(DOMAIN, "protocol.getActivitySessionByBinding", [bindingId]);
      return rows[0] ? parseRecord<ApplicationActivitySessionRecord>(rows[0].record_json) : null;
    },
    async listOpenActivitySessionIds() {
      const network = listNetwork();
      if (!network) return [];
      const rows = await client.query(DOMAIN, "protocol.listOpenActivitySessions", [network]);
      return rows.map((row) => String(parseRecord<ApplicationActivitySessionRecord>(row.record_json).id));
    },
    async interruptOpenActivitySessions(at: number, ids?: readonly string[]) {
      const network = listNetwork();
      if (!network) return 0;
      // 固定遗留集合模式：仅处理集合内会话，且逐条复核仍开放、属当前网络；
      // 无集合的旧调用回退扫描当前网络开放会话（同一复核口径）。
      const records: { record: ApplicationActivitySessionRecord; columnNetwork?: string }[] = [];
      if (ids) {
        for (const id of ids) {
          const rows = await client.query(DOMAIN, "protocol.getActivitySession", [id]);
          if (rows[0]) records.push({
            record: parseRecord<ApplicationActivitySessionRecord>(rows[0].record_json),
            columnNetwork: typeof rows[0].network === "string" ? rows[0].network : undefined,
          });
        }
      } else {
        const rows = await client.query(DOMAIN, "protocol.listOpenActivitySessions", [network]);
        records.push(...rows.map((row) => ({ record: parseRecord<ApplicationActivitySessionRecord>(row.record_json) })));
      }
      let interrupted = 0;
      for (const { record, columnNetwork } of records) {
        // 网络核对以存储列为准（记录内嵌字段可能缺失）；旧扫描模式已由 SQL 过滤。
        if (columnNetwork !== undefined && columnNetwork !== network) continue;
        if (record.network !== undefined && record.network !== network) continue;
        if (record.status !== "connected" && record.status !== "establishing") continue;
        const next: ApplicationActivitySessionRecord = { ...record, status: "interrupted", endedAt: at, endReason: "interrupted" };
        await client.execute(DOMAIN, "protocol.upsertActivitySession", [
          next.id, next.appPublicKeyHex ?? null, next.origin, next.bindingId ?? null,
          next.startedAt, next.endedAt ?? null, next.status, JSON.stringify(next), network,
        ]);
        interrupted += 1;
      }
      return interrupted;
    },
    async putActivityOperation(record: ApplicationActivityOperationRecord) {
      const facts = record.facts ?? {};
      const amountOf = (key: string): number => {
        const raw = facts[key];
        return typeof raw === "string" && /^[0-9]+$/.test(raw) ? Number(BigInt(raw)) : 0;
      };
      const spend = amountOf("paymentTotalSats");
      const pending = amountOf("paymentPendingSats");
      // 已完成签名计数：成功的结果才计数；MAP 附签与 loginProof 均为业务签名，
      // 普通付款的 UTXO 输入签名不计。
      const loginProof = (record.resultMessage?.result as { loginProof?: unknown } | undefined)?.loginProof;
      const signatureCount = record.outcome === "succeeded" && (
        record.method === "intent.sign" ||
        record.method === "identity.get" ||
        record.method === "application.sign_message" ||
        record.method === "application.sign_payment" ||
        (record.method === "payment.pay" && facts.mapPublication === true) ||
        ((record.method === "connect.login" || record.method === "connect.launch") && loginProof !== undefined)
      ) ? 1 : 0;
      const { requestMessage, resultMessage, eventMessage, ...summary } = record;
      await client.execute(DOMAIN, "protocol.upsertActivityOperation", [
        record.id,
        record.sessionId,
        record.requestId ?? null,
        record.method ?? null,
        record.kind,
        record.receivedAt,
        record.finishedAt ?? null,
        spend,
        pending,
        signatureCount,
        JSON.stringify(summary),
        requestMessage ? JSON.stringify(requestMessage) : null,
        resultMessage ? JSON.stringify(resultMessage) : null,
        eventMessage ? JSON.stringify(eventMessage) : null,
        stampNetwork(record.networkIdentity?.bsvNetwork),
      ]);
    },
    async getActivityOperation(id: string) {
      const rows = await client.query(DOMAIN, "protocol.getActivityOperation", [id]);
      const row = rows[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      // 跨网络隔离：当前身份存在时，他网操作不得被读作当前网络的活动依据。
      const currentNetwork = listNetwork();
      if (currentNetwork && typeof row.network === "string" && row.network !== currentNetwork) return null;
      const record = parseRecord<ApplicationActivityOperationRecord>(row.summary_json);
      const parseMessage = (key: string): Record<string, unknown> | undefined => {
        const raw = row[key];
        return typeof raw === "string" && raw !== "" ? JSON.parse(raw) as Record<string, unknown> : undefined;
      };
      return {
        ...record,
        ...(parseMessage("request_message") ? { requestMessage: parseMessage("request_message") } : {}),
        ...(parseMessage("result_message") ? { resultMessage: parseMessage("result_message") } : {}),
        ...(parseMessage("event_message") ? { eventMessage: parseMessage("event_message") } : {}),
      };
    },
    async listActivitySessions(appPublicKeyHex: string, cursor: string | undefined, limit: number) {
      const pageSize = Math.max(1, Math.min(limit || 20, 50));
      const [cursorAtRaw, cursorId] = cursor ? cursor.split("\n", 2) : [undefined, undefined];
      const cursorAt = cursorAtRaw !== undefined && /^[0-9]+$/.test(cursorAtRaw) ? Number(cursorAtRaw) : null;
      const network = listNetwork();
      if (!network) return { items: [] };
      const rows = await client.query(DOMAIN, "protocol.listActivitySessionsByApp", [
        network, appPublicKeyHex, cursorAt, cursorAt, cursorAt, cursorId ?? null, pageSize + 1,
      ]);
      const sessions = rows.map((row) => parseRecord<ApplicationActivitySessionRecord>(row.record_json));
      const items: ApplicationActivitySessionSummary[] = [];
      for (const session of sessions.slice(0, pageSize)) {
        const stats = await client.query(DOMAIN, "protocol.activityOperationStats", [session.id]);
        const row = stats[0] ?? {};
        items.push({
          ...session,
          operationCount: Number(row.n ?? 0),
          signCount: Number(row.signs ?? 0),
          spendSats: String(BigInt(Math.trunc(Number(row.spend ?? 0)))),
          pendingSats: String(BigInt(Math.trunc(Number(row.pending ?? 0)))),
        });
      }
      const last = sessions[pageSize - 1];
      const nextCursor = sessions.length > pageSize && last ? `${last.startedAt}\n${last.id}` : undefined;
      return { items, ...(nextCursor ? { nextCursor } : {}) };
    },
    async listActivityLinkedPayments() {
      const current = identity?.();
      if (!current) return [];
      const rows = await client.query(DOMAIN, "protocol.listActivityLinkedPayments", [networkKeyOf(current)]);
      return rows
        .map((row) => parseRecord<ProtocolConnectPaymentRecord>(row.record_json))
        // 双保险：查询已按 network_key 过滤，这里再核对记录自带网络身份。
        .filter((record) => record.networkIdentity?.bsvNetwork === current.bsvNetwork
          && record.networkIdentity.publicKeyHex.toLowerCase() === current.publicKeyHex.toLowerCase());
    },
    async listActivityOperations(sessionId: string, cursor: string | undefined, limit: number) {
      const pageSize = Math.max(1, Math.min(limit || 20, 100));
      const [cursorAtRaw, cursorId] = cursor ? cursor.split("\n", 2) : [undefined, undefined];
      const cursorAt = cursorAtRaw !== undefined && /^[0-9]+$/.test(cursorAtRaw) ? Number(cursorAtRaw) : null;
      const rows = await client.query(DOMAIN, "protocol.listActivityOperationsBySession", [
        sessionId, cursorAt, cursorAt, cursorAt, cursorId ?? null, pageSize + 1,
      ]);
      // 第二层只 SELECT 摘要列（summary_json），完整请求/响应报文在展开单条操作时按需读取。
      const all = rows.map((row) => parseRecord<ApplicationActivityOperationRecord>(row.summary_json));
      const items = all.slice(0, pageSize);
      const last = items[items.length - 1];
      const nextCursor = all.length > pageSize && last ? `${last.receivedAt}\n${last.id}` : undefined;
      return { items, ...(nextCursor ? { nextCursor } : {}) };
    },
    async getOrigin(origin) {
      const rows = await client.query(DOMAIN, "protocol.getOrigin", [origin]);
      return rows[0] ? parseRecord<ProtocolOriginSettingsRecord>(rows[0].record_json) : null;
    },
    async putOrigin(record) {
      await client.execute(DOMAIN, "protocol.upsertOrigin", [record.origin, JSON.stringify(record)]);
    },
    async listOrigins() {
      const rows = await client.query(DOMAIN, "protocol.listOrigins");
      return rows.map((row) => parseRecord<ProtocolOriginSettingsRecord>(row.record_json));
    },
    async getFeePool(key) {
      const rows = await client.query(DOMAIN, "protocol.getFeePool", [key]);
      return rows[0] ? parseRecord<ProtocolFeePoolRecord>(rows[0].record_json) : null;
    },
    async putFeePool(record) {
      await client.execute(DOMAIN, "protocol.upsertFeePool", [record.poolKey, record.origin, JSON.stringify(record)]);
    },
    async deleteFeePool(key) {
      await client.execute(DOMAIN, "protocol.deleteFeePool", [key]);
    },
    async listFeePoolsByOrigin(origin) {
      const rows = await client.query(DOMAIN, "protocol.listFeePoolsByOrigin", [origin]);
      return rows.map((row) => parseRecord<ProtocolFeePoolRecord>(row.record_json));
    },
    async putFeePoolDelivery(record) {
      await client.execute(DOMAIN, "protocol.upsertFeePoolDelivery", [record.id, record.origin, JSON.stringify(record), stampNetwork(record.assetId === "bsv-testnet" ? "test" : record.assetId === "bsv-mainnet" ? "main" : undefined)]);
    },
    getFeePoolDelivery: loadFeePoolDelivery,
    async listFeePoolDeliveriesByOrigin(origin) {
      const network = listNetwork();
      if (!network) return [];
      const rows = await client.query(DOMAIN, "protocol.listFeePoolDeliveriesByOrigin", [network, origin]);
      return rows.map((row) => parseRecord<ProtocolFeePoolDeliveryRecord>(row.record_json));
    },
    async settleFeePoolDelivery(id, settledTxid, settledAt) {
      const existing = await loadFeePoolDelivery(id);
      if (!existing) throw new Error(`Protocol fee pool delivery not found: ${id}`);
      await client.execute(DOMAIN, "protocol.updateFeePoolDelivery", [
        JSON.stringify({ ...existing, settledTxid, settledAt }),
        id,
      ]);
    },
    getConnectPayment: loadConnectPayment,
    async getConnectPaymentEntry(key) {
      const rows = await client.query(DOMAIN, "protocol.getPayment", [key]);
      return rows[0]
        ? { record: parseRecord<ProtocolConnectPaymentRecord>(rows[0].record_json), revision: Number(rows[0].revision) }
        : null;
    },
    async claimConnectPayment(record, options = {}) {
      const networkKey = networkKeyOf(record.networkIdentity);
      const maxPending = options.maxPending ?? null;
      const results = await client.transact(DOMAIN, [{
        statementId: "protocol.insertPaymentClaim",
        params: [
          record.key,
          record.appPublicKeyHex,
          record.clientRequestId,
          record.origin,
          networkKey,
          record.status,
          JSON.stringify(record),
          record.key,
          maxPending,
          record.appPublicKeyHex,
          networkKey,
          maxPending,
        ],
      }]);
      if ((results[0]?.changes ?? 0) > 0) return { created: true, record };
      const existing = await loadConnectPayment(record.key);
      if (existing) return { created: false, record: existing };
      throw new Error("payment-pending-limit");
    },
    async putConnectPayment(record) {
      await client.execute(DOMAIN, "protocol.upsertPayment", [
        record.key,
        record.appPublicKeyHex,
        record.clientRequestId,
        record.origin,
        networkKeyOf(record.networkIdentity),
        record.status,
        JSON.stringify(record),
      ]);
    },
    async putConnectPaymentIfRevision(record, revision) {
      try {
        await client.transact(DOMAIN, [{
          statementId: "protocol.updatePaymentIfRevision",
          params: [record.status, JSON.stringify(record), record.key, revision],
          expectChanges: 1,
        }]);
      } catch (error) {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflict();
        throw error;
      }
    },
    async listConnectPaymentsByOrigin(origin) {
      const current = identity?.();
      if (!current) return [];
      const rows = await client.query(DOMAIN, "protocol.listPaymentsByOrigin", [origin, networkKeyOf(current), networkKeyOf(current)]);
      return rows.map((row) => parseRecord<ProtocolConnectPaymentRecord>(row.record_json));
    },
    async claimConnectRead(key, status) {
      assertReadKey(key);
      const existingRows = await client.query(DOMAIN, "protocol.getConnectRead", [key]);
      if (existingRows[0]) return parseRecord<ConnectMsFileReadRecord>(existingRows[0].record_json);
      const inserted = await client.execute(DOMAIN, "protocol.insertConnectRead", [
        key,
        status.origin ?? "",
        status.clientRequestId,
        status.seedHashHex,
        JSON.stringify(status),
        status.appPublicKeyHex?.toLowerCase() ?? null,
        status.network ?? null,
      ]);
      if (inserted.changes === 0) return loadConnectRead(key);
      return undefined;
    },
    async getConnectRead(key) {
      assertReadKey(key);
      const rows = await client.query(DOMAIN, "protocol.getConnectRead", [key]);
      return rows[0] ? parseRecord<ConnectMsFileReadRecord>(rows[0].record_json) : undefined;
    },
    async putConnectRead(key, status) {
      assertReadKey(key);
      const results = await client.transact(DOMAIN, [{
        statementId: "protocol.updateConnectRead",
        params: [JSON.stringify(status), key, status.clientRequestId, status.seedHashHex],
        expectChanges: 1,
      }]).catch((error: unknown) => {
        if ((error as { code?: string })?.code === "storage_conflict") throw new Error("Unknown file operation");
        throw error;
      });
      void results;
    },
    async putConnectSession(record) {
      if (!record.appPublicKeyHex || !record.authorizationId) throw new Error("Verified App identity required");
      await client.execute(DOMAIN, "protocol.upsertSession", [
        record.sessionId,
        record.origin,
        JSON.stringify(record.networkIdentity),
        record.ownerPublicKeyHex,
        record.authorizationId,
        record.revokedAt ?? null,
        JSON.stringify(record),
        record.appPublicKeyHex?.toLowerCase() ?? null,
        record.networkIdentity.bsvNetwork,
      ]);
    },
    async getConnectSession(identity, origin, authorizationId) {
      const rows = await client.query(DOMAIN, "protocol.listSessionsByOrigin", [origin]);
      const matches = rows
        .map((row) => parseRecord<ConnectSessionRecord>(row.record_json))
        .filter(record => record.networkIdentity && sameNetworkIdentity(record.networkIdentity, identity) && record.ownerPublicKeyHex.toLowerCase() === identity.publicKeyHex.toLowerCase() && record.origin === origin && (!authorizationId || record.authorizationId === authorizationId));
      return matches.length === 1 ? matches[0]! : null;
    },
    listConnectSessions: async () => {
      const rows = await client.query(DOMAIN, "protocol.listSessions");
      return rows.map((row) => parseRecord<ConnectSessionRecord>(row.record_json));
    },
    listConnectSessionsByOrigin: async (origin: string) => {
      const rows = await client.query(DOMAIN, "protocol.listSessionsByOrigin", [origin]);
      return rows.map((row) => parseRecord<ConnectSessionRecord>(row.record_json));
    },
  };

  return { repository };
}

export function openConnectStorageRepository(client: SqliteDomainClient, settings?: SettingsService, identity?: () => NetworkIdentity | undefined): ConnectStorageRepository {
  return openConnectApplicationRepository(client, settings, identity).repository;
}

/**
 * 第三方域名服务目录：自定义服务按成员分行存于本插件数据库；内置 BSV8 服务
 * 不落盘，仍由查询路径按当前网络合成，校验时由 validateDomainDirectory
 * 预置内置后缀与 ID，删除内置服务是无操作。
 */
export function openDomainDirectory(client: SqliteDomainClient): DomainDirectory {
  async function listRows(): Promise<DomainService[]> {
    const rows = await client.query(DOMAIN, "protocol.listDomainServices");
    return rows.map((row) => parseRecord<DomainService>(row.record_json));
  }
  return {
    list: () => listRows(),
    async save(service, editing) {
      const rows = await listRows();
      if (rows.some(item => item.id === service.id) !== editing) {
        throw new DomainSettingsError("域名服务设置已变更，请刷新后重试");
      }
      const next = rows.filter(item => item.id !== service.id);
      next.push(service);
      validateDomainDirectory(next);
      await client.execute(DOMAIN, "protocol.upsertDomainService", [service.id, JSON.stringify(service)]);
    },
    async remove(id) {
      await client.execute(DOMAIN, "protocol.deleteDomainService", [id]);
    },
  };
}
