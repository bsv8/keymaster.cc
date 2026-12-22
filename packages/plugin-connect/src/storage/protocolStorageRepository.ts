import { DomainSettingsError, validateDomainDirectory, type DomainDirectory, type DomainService } from "../domain.js";
import type { AppDirectoryDocument, AppDirectoryRepository } from "../appDirectoryTypes.js";
import { compareAppVersions } from "app-manifest-protocol";
import { sameNetworkIdentity, type AppSourceEntry, type NetworkIdentity, type SqliteDomainClient, type SqliteStep, type SqliteValue, type SettingsService } from "@keymaster/contracts";
import type {
  ApplicationAuthorizationSettings, ApplicationActivityOperationRecord, ApplicationActivitySessionRecord, ApplicationActivitySessionSummary,
  ConnectSessionRecord, ProtocolCommandRecord, ProtocolFeePoolDeliveryRecord,
  ProtocolFeePoolRecord, ProtocolConnectPaymentRecord, ProtocolOriginSettingsRecord, ConnectStorageRepository,
  ApplicationConnectionEvent, ConnectedApplication, LaunchRecord, ProtocolMethod, ConnectMsFileReadRecord,
} from "@keymaster/contracts";

/** 启动记录键：网络 + 钱包公钥 + App 公钥（与授权设置同构的 JSON 数组键）。 */
export function launchRecordKey(network: string, walletPublicKeyHex: string, appPublicKeyHex: string): string {
  return JSON.stringify(["keymaster.launch-record.v1", network, walletPublicKeyHex.toLowerCase(), appPublicKeyHex.toLowerCase()]);
}

export const CONNECT_STORAGE_VERSION = 1;

const DOMAIN = "protocol";

function conflict(): Error { return Object.assign(new Error("Connect document revision conflict"), { code: "storage_conflict" }); }

/** 键序无关的稳定比较（目录行级差异判断用），undefined 字段视为缺失。 */
function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

function parseRecord<T>(json: unknown): T {
  return JSON.parse(String(json)) as T;
}

function optText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function cleanRecord<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) out[key] = v;
  return out as T;
}

/** 由发布头行 + URL/文件子行组装整份发布（子行已按 ord 排序，不跨来源拼接）。 */
function publicationFromParts(
  appPublicKeyHex: string,
  header: Record<string, unknown>,
  urlRows: readonly Record<string, unknown>[],
  fileRows: readonly Record<string, unknown>[],
): AppSourceEntry {
  return cleanRecord({
    appVersion: String(header.app_version),
    appPublicKeyHex,
    name: optText(header.name),
    description: optText(header.description),
    icon: optText(header.icon),
    urls: urlRows.map(row => cleanRecord({
      url: String(row.url),
      origin: String(row.origin),
      display: {
        name: String(row.display_name),
        description: String(row.display_description),
        icon: String(row.display_icon),
      },
      verifiedAt: row.verified_at === null || row.verified_at === undefined ? undefined : Number(row.verified_at),
    })),
    files: fileRows.map(row => cleanRecord({
      indexseedhashhex: String(row.indexseedhashhex),
      display: {
        name: String(row.display_name),
        description: String(row.display_description),
        icon: String(row.display_icon),
      },
      verifiedAt: row.verified_at === null || row.verified_at === undefined ? undefined : Number(row.verified_at),
    })),
  }) as AppSourceEntry;
}

function urlParams(url: AppSourceEntry["urls"][number]): SqliteValue[] {
  return [url.url, url.origin, url.display.name, url.display.description, url.display.icon, url.verifiedAt ?? null];
}

function fileParams(file: AppSourceEntry["files"][number]): SqliteValue[] {
  return [file.indexseedhashhex, file.display.name, file.display.description, file.display.icon, file.verifiedAt ?? null];
}

function networkKeyOf(identity: ProtocolConnectPaymentRecord["networkIdentity"]): string {
  return `${identity.bsvNetwork}:${identity.publicKeyHex.toLowerCase()}`;
}

function assertReadKey(key: string): void {
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new Error("Invalid file operation key");
}

/**
 * Connect 自有数据库仓储（共享 SQLite 的 protocol 域）：应用、许可、事件、来源、
 * 费用池、交付、付款、目录、会话、命令、文件读取与域名服务均为行级记录，
 * 写入按行差异替换并在同一事务内完成（目录写含 forgetKey 级联，付款 claim
 * 与 revision 条件写由守卫语句原子完成）。连接由装配统一调度签发受限客户端。
 * 应用打开方式仍走 Settings 服务（由调用方注入）；未注入时该组方法明确失败。
 */
export function openConnectApplicationRepository(
  client: SqliteDomainClient,
  settings?: SettingsService,
  identity?: () => NetworkIdentity | undefined,
): { repository: ConnectStorageRepository; appDirectory: AppDirectoryRepository } {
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
    async listApplications() {
      const rows = await client.query(DOMAIN, "protocol.listApplications");
      return rows.map((row) => parseRecord<ConnectedApplication>(row.record_json));
    },
    async putApplication(application) {
      await client.execute(DOMAIN, "protocol.upsertApplication", [
        application.key,
        JSON.stringify(application),
      ]);
    },
    async getLaunchRecord(key) {
      const rows = await client.query(DOMAIN, "protocol.getLaunchRecord", [key]);
      return rows[0] ? parseRecord<LaunchRecord>(rows[0].record_json) : null;
    },
    async listLaunchRecords(network) {
      const rows = await client.query(DOMAIN, "protocol.listLaunchRecords", [network]);
      return rows.map((row) => parseRecord<LaunchRecord>(row.record_json));
    },
    async upsertLaunchRecord(record) {
      const key = launchRecordKey(record.network, record.walletPublicKeyHex, record.appPublicKeyHex);
      await client.execute(DOMAIN, "protocol.upsertLaunchRecord", [
        key,
        record.appPublicKeyHex.toLowerCase(),
        record.network,
        JSON.stringify(record),
      ]);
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
    async commitSuccessfulLaunch(input) {
      const run = async (): Promise<{ counted: boolean }> => {
        const key = launchRecordKey(input.network, input.walletPublicKeyHex, input.appPublicKeyHex);
        const rows = await client.query(DOMAIN, "protocol.getLaunchRecord", [key]);
        const existing: LaunchRecord | null = rows[0] ? parseRecord<LaunchRecord>(rows[0].record_json) : null;
        if (existing?.floorVersion && compareAppVersions(input.version, existing.floorVersion) < 0) {
          throw Object.assign(new Error("app_version_downgrade: 应用版本低于本地最低版本"), { code: "app_version_downgrade" });
        }
        const alreadyCounted = !!input.instanceId && existing?.lastCommitInstanceId === input.instanceId;
        const floorVersion = existing?.floorVersion && compareAppVersions(existing.floorVersion, input.version) > 0 ? existing.floorVersion : input.version;
        let currentVersion = existing?.currentVersion;
        let url = existing?.removed ? undefined : existing?.url;
        let files = existing?.removed ? undefined : existing?.files;
        if (!currentVersion || compareAppVersions(input.version, currentVersion) > 0) {
          currentVersion = input.version;
          url = undefined;
          files = undefined;
        }
        if (input.channel === "url" && input.url) url = input.url;
        if (input.channel === "files" && input.files) files = input.files;
        const record: LaunchRecord = {
          appPublicKeyHex: input.appPublicKeyHex.toLowerCase(),
          network: input.network,
          walletPublicKeyHex: input.walletPublicKeyHex.toLowerCase(),
          currentVersion,
          floorVersion,
          lastChannel: input.channel,
          ...(url ? { url } : {}),
          ...(files ? { files } : {}),
          successCount: alreadyCounted ? (existing?.successCount ?? 0) : ((existing?.removed ? 0 : (existing?.successCount ?? 0)) + 1),
          lastSuccessAt: alreadyCounted ? (existing?.lastSuccessAt ?? Date.now()) : Date.now(),
          ...(input.instanceId ? { lastCommitInstanceId: input.instanceId } : existing?.lastCommitInstanceId ? { lastCommitInstanceId: existing.lastCommitInstanceId } : {}),
        };
        const steps: { statementId: string; params: SqliteValue[] }[] = [];
        if (input.manifest) {
          steps.push({ statementId: "protocol.upsertLaunchManifest", params: [key, input.appPublicKeyHex.toLowerCase(), input.manifest as unknown as SqliteValue] });
        }
        steps.push({ statementId: "protocol.upsertLaunchRecord", params: [key, input.appPublicKeyHex.toLowerCase(), input.network, JSON.stringify(record)] });
        await client.transact(DOMAIN, steps);
        return { counted: !alreadyCounted };
      };
      return serializeLaunchWrite(run);
    },
    async recordLaunchPending(input) {
      return serializeLaunchWrite(async () => {
        const key = launchRecordKey(input.network, input.walletPublicKeyHex, input.appPublicKeyHex);
        const rows = await client.query(DOMAIN, "protocol.getLaunchRecord", [key]);
        const existing: LaunchRecord | null = rows[0] ? parseRecord<LaunchRecord>(rows[0].record_json) : null;
        const record: LaunchRecord = {
          appPublicKeyHex: input.appPublicKeyHex.toLowerCase(),
          network: input.network,
          walletPublicKeyHex: input.walletPublicKeyHex.toLowerCase(),
          ...(existing?.currentVersion ? { currentVersion: existing.currentVersion } : {}),
          floorVersion: existing?.floorVersion ?? "",
          ...(existing?.lastChannel ? { lastChannel: existing.lastChannel } : {}),
          ...(existing?.removed ? { removed: true } : {}),
          ...(existing?.removed ? {} : existing?.url ? { url: existing.url } : {}),
          ...(existing?.removed ? {} : existing?.files ? { files: existing.files } : {}),
          successCount: existing?.successCount ?? 0,
          lastSuccessAt: existing?.lastSuccessAt ?? 0,
          ...(existing?.lastCommitInstanceId ? { lastCommitInstanceId: existing.lastCommitInstanceId } : {}),
          pending: { manifestSeedHashHex: input.pending.manifestSeedHashHex, version: input.pending.version, channel: input.pending.channel, at: input.pending.at },
        };
        await client.execute(DOMAIN, "protocol.upsertLaunchRecord", [key, input.appPublicKeyHex.toLowerCase(), input.network, JSON.stringify(record)]);
        return record;
      });
    },
    async removeLaunchCardRecord(input) {
      return serializeLaunchWrite(async () => {
        const key = launchRecordKey(input.network, input.walletPublicKeyHex, input.appPublicKeyHex);
        const rows = await client.query(DOMAIN, "protocol.getLaunchRecord", [key]);
        if (!rows[0]) return null;
        const existing: LaunchRecord = parseRecord<LaunchRecord>(rows[0].record_json);
        const record: LaunchRecord = {
          appPublicKeyHex: input.appPublicKeyHex.toLowerCase(),
          network: input.network,
          walletPublicKeyHex: input.walletPublicKeyHex.toLowerCase(),
          floorVersion: existing.floorVersion,
          successCount: 0,
          lastSuccessAt: 0,
          removed: true,
        };
        await client.transact(DOMAIN, [
          { statementId: "protocol.upsertLaunchRecord", params: [key, input.appPublicKeyHex.toLowerCase(), input.network, JSON.stringify(record)] },
          { statementId: "protocol.deleteLaunchManifest", params: [key] },
        ]);
        return record;
      });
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
        status.clientRequestId,
        status.seedHashHex,
        JSON.stringify(status),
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

  const appDirectory: AppDirectoryRepository = {
    async read() {
      const [metaResult, appsResult, appUrlsResult, appFilesResult, sourcesResult, pubUrlsResult, pubFilesResult, deletedResult, favoritesResult] = await client.transact(DOMAIN, [
        { statementId: "protocol.readDirectoryMeta" },
        { statementId: "protocol.listDirectoryApps" },
        { statementId: "protocol.listDirectoryAppUrls" },
        { statementId: "protocol.listDirectoryAppFiles" },
        { statementId: "protocol.listDirectorySources" },
        { statementId: "protocol.listPublicationUrls" },
        { statementId: "protocol.listPublicationFiles" },
        { statementId: "protocol.listDirectoryDeleted" },
        { statementId: "protocol.listDirectoryFavorites" },
      ]);
      const meta = metaResult?.rows[0];
      if (!meta) return null;
      const revision = Number(meta.revision);
      if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid directory revision");
      const favorites = (favoritesResult?.rows ?? []).map((row) => String(row.app_public_key_hex));
      const favoriteSet = new Set(favorites);
      const groupBy = (rows: readonly Record<string, unknown>[] | undefined, keyOf: (row: Record<string, unknown>) => string) => {
        const grouped = new Map<string, Record<string, unknown>[]>();
        for (const row of rows ?? []) {
          const key = keyOf(row);
          (grouped.get(key) ?? grouped.set(key, []).get(key)!).push(row);
        }
        return grouped;
      };
      const appUrls = groupBy(appUrlsResult?.rows, (row) => String(row.app_public_key_hex));
      const appFiles = groupBy(appFilesResult?.rows, (row) => String(row.app_public_key_hex));
      const pubUrls = groupBy(pubUrlsResult?.rows, (row) => `${String(row.app_public_key_hex)}\u0000${String(row.source_id)}`);
      const pubFiles = groupBy(pubFilesResult?.rows, (row) => `${String(row.app_public_key_hex)}\u0000${String(row.source_id)}`);
      const apps: AppDirectoryDocument["apps"] = {};
      for (const row of appsResult?.rows ?? []) {
        const key = String(row.app_public_key_hex);
        const publication = publicationFromParts(key, row, appUrls.get(key) ?? [], appFiles.get(key) ?? []);
        const selectedUrl = optText(row.selected_url);
        const selectedFile = optText(row.selected_indexseedhashhex);
        apps[key] = {
          ...publication,
          favorite: favoriteSet.has(key),
          ...((selectedUrl !== undefined || selectedFile !== undefined)
            ? { selected: cleanRecord({ url: selectedUrl, indexseedhashhex: selectedFile }) }
            : {}),
          ...(optText(row.source_id) !== undefined ? { sourceId: optText(row.source_id) } : {}),
        } as AppDirectoryDocument["apps"][string];
      }
      const sources: AppDirectoryDocument["sources"] = {};
      for (const row of sourcesResult?.rows ?? []) {
        const appKey = String(row.app_public_key_hex);
        const sourceId = String(row.source_id);
        (sources[appKey] ??= {})[sourceId] = {
          sourceId,
          publication: publicationFromParts(appKey, row, pubUrls.get(`${appKey}\u0000${sourceId}`) ?? [], pubFiles.get(`${appKey}\u0000${sourceId}`) ?? []),
          sequence: Number(row.sequence),
        };
      }
      return {
        revision,
        document: {
          version: 1,
          apps,
          sources,
          favorites,
          deletedKeys: (deletedResult?.rows ?? []).map((row) => String(row.app_public_key_hex)),
          sequence: Number(meta.sequence ?? 0),
        },
      };
    },
    async write(doc, { ifRevision, forgetKey }) {
      const [metaResult, appsResult, appUrlsResult, appFilesResult, sourcesResult, pubUrlsResult, pubFilesResult, deletedResult, favoritesResult] = await client.transact(DOMAIN, [
        { statementId: "protocol.readDirectoryMeta" },
        { statementId: "protocol.listDirectoryApps" },
        { statementId: "protocol.listDirectoryAppUrls" },
        { statementId: "protocol.listDirectoryAppFiles" },
        { statementId: "protocol.listDirectorySources" },
        { statementId: "protocol.listPublicationUrls" },
        { statementId: "protocol.listPublicationFiles" },
        { statementId: "protocol.listDirectoryDeleted" },
        { statementId: "protocol.listDirectoryFavorites" },
      ]);
      const meta = metaResult?.rows[0];
      const currentRevision = meta ? Number(meta.revision) : undefined;
      if (currentRevision !== ifRevision) throw conflict();
      if (forgetKey && (!doc.deletedKeys.includes(forgetKey) || doc.apps[forgetKey])) throw new Error("Invalid application deletion");
      const revision = (currentRevision ?? 0) + 1;

      const steps: SqliteStep[] = [{
        statementId: "protocol.casDirectoryMeta",
        params: [revision, doc.sequence, ifRevision ?? 0],
        expectChanges: 1,
      }];

      const groupBy = (rows: readonly Record<string, unknown>[] | undefined, keyOf: (row: Record<string, unknown>) => string) => {
        const grouped = new Map<string, Record<string, unknown>[]>();
        for (const row of rows ?? []) {
          const key = keyOf(row);
          (grouped.get(key) ?? grouped.set(key, []).get(key)!).push(row);
        }
        return grouped;
      };
      const appUrls = groupBy(appUrlsResult?.rows, (row) => String(row.app_public_key_hex));
      const appFiles = groupBy(appFilesResult?.rows, (row) => String(row.app_public_key_hex));
      const pubUrls = groupBy(pubUrlsResult?.rows, (row) => `${String(row.app_public_key_hex)}\u0000${String(row.source_id)}`);
      const pubFiles = groupBy(pubFilesResult?.rows, (row) => `${String(row.app_public_key_hex)}\u0000${String(row.source_id)}`);

      const favoriteSet = new Set(doc.favorites);
      const currentApps = new Map<string, AppDirectoryDocument["apps"][string]>();
      for (const row of appsResult?.rows ?? []) {
        const key = String(row.app_public_key_hex);
        const publication = publicationFromParts(key, row, appUrls.get(key) ?? [], appFiles.get(key) ?? []);
        const selectedUrl = optText(row.selected_url);
        const selectedFile = optText(row.selected_indexseedhashhex);
        currentApps.set(key, {
          ...publication,
          favorite: favoriteSet.has(key),
          ...((selectedUrl !== undefined || selectedFile !== undefined)
            ? { selected: cleanRecord({ url: selectedUrl, indexseedhashhex: selectedFile }) }
            : {}),
          ...(optText(row.source_id) !== undefined ? { sourceId: optText(row.source_id) } : {}),
        } as AppDirectoryDocument["apps"][string]);
      }
      for (const [key, app] of Object.entries(doc.apps)) {
        const entry = { ...app, favorite: favoriteSet.has(key) };
        const existing = currentApps.get(key);
        if (!existing || stable(existing) !== stable(entry)) {
          steps.push({
            statementId: "protocol.upsertDirectoryApp",
            params: [
              key, entry.appVersion, entry.name ?? null, entry.description ?? null, entry.icon ?? null,
              entry.sourceId ?? null, entry.selected?.url ?? null, entry.selected?.indexseedhashhex ?? null,
            ],
          });
          steps.push({ statementId: "protocol.deleteDirectoryAppUrls", params: [key] });
          (entry.urls ?? []).forEach((url, ord) => {
            steps.push({ statementId: "protocol.insertDirectoryAppUrl", params: [key, ord, ...urlParams(url)] });
          });
          steps.push({ statementId: "protocol.deleteDirectoryAppFiles", params: [key] });
          (entry.files ?? []).forEach((file, ord) => {
            steps.push({ statementId: "protocol.insertDirectoryAppFile", params: [key, ord, ...fileParams(file)] });
          });
        }
      }
      for (const key of currentApps.keys()) {
        if (!(key in doc.apps)) steps.push({ statementId: "protocol.deleteDirectoryApp", params: [key] });
      }

      const sourceKey = (app: string, sourceId: string) => `${app}\u0000${sourceId}`;
      const currentSources = new Map<string, { publication: AppSourceEntry; sequence: number }>();
      for (const row of sourcesResult?.rows ?? []) {
        const appKey = String(row.app_public_key_hex);
        const sourceId = String(row.source_id);
        currentSources.set(sourceKey(appKey, sourceId), {
          publication: publicationFromParts(appKey, row, pubUrls.get(sourceKey(appKey, sourceId)) ?? [], pubFiles.get(sourceKey(appKey, sourceId)) ?? []),
          sequence: Number(row.sequence),
        });
      }
      const nextSourceKeys = new Set<string>();
      for (const [appKey, perSource] of Object.entries(doc.sources)) {
        for (const [sourceId, accepted] of Object.entries(perSource ?? {})) {
          const key = sourceKey(appKey, sourceId);
          nextSourceKeys.add(key);
          const existing = currentSources.get(key);
          const value = { publication: accepted.publication, sequence: accepted.sequence };
          if (!existing || stable(existing) !== stable(value)) {
            const publication = accepted.publication;
            steps.push({
              statementId: "protocol.upsertDirectorySource",
              params: [appKey, sourceId, publication.appVersion, publication.name ?? null, publication.description ?? null, publication.icon ?? null, accepted.sequence],
            });
            steps.push({ statementId: "protocol.deletePublicationUrls", params: [appKey, sourceId] });
            (publication.urls ?? []).forEach((url, ord) => {
              steps.push({ statementId: "protocol.insertPublicationUrl", params: [appKey, sourceId, ord, ...urlParams(url)] });
            });
            steps.push({ statementId: "protocol.deletePublicationFiles", params: [appKey, sourceId] });
            (publication.files ?? []).forEach((file, ord) => {
              steps.push({ statementId: "protocol.insertPublicationFile", params: [appKey, sourceId, ord, ...fileParams(file)] });
            });
          }
        }
      }
      for (const key of currentSources.keys()) {
        if (!nextSourceKeys.has(key)) {
          const sep = key.indexOf("\u0000");
          steps.push({ statementId: "protocol.deleteDirectorySource", params: [key.slice(0, sep), key.slice(sep + 1)] });
        }
      }

      const currentDeleted = new Set((deletedResult?.rows ?? []).map((row) => String(row.app_public_key_hex)));
      for (const key of doc.deletedKeys) {
        if (!currentDeleted.has(key)) steps.push({ statementId: "protocol.insertDirectoryDeleted", params: [key] });
      }
      for (const key of currentDeleted) {
        if (!doc.deletedKeys.includes(key)) steps.push({ statementId: "protocol.deleteDirectoryDeleted", params: [key] });
      }

      const currentFavorites = new Set((favoritesResult?.rows ?? []).map((row) => String(row.app_public_key_hex)));
      for (const key of favoriteSet) {
        if (!currentFavorites.has(key)) steps.push({ statementId: "protocol.insertDirectoryFavorite", params: [key] });
      }
      for (const key of currentFavorites) {
        if (!favoriteSet.has(key)) steps.push({ statementId: "protocol.deleteDirectoryFavorite", params: [key] });
      }

      if (forgetKey) {
        steps.push({ statementId: "protocol.deleteApplication", params: [forgetKey] });
        steps.push({ statementId: "protocol.deleteApplicationSettingsByApp", params: [forgetKey] });
      }

      await client.transact(DOMAIN, steps).catch((error: unknown) => {
        if ((error as { code?: string })?.code === "storage_conflict") throw conflict();
        throw error;
      });
      return revision;
    },
  };

  return { repository, appDirectory };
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
