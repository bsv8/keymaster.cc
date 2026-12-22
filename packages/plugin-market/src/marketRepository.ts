import {
  getMarketDefaults,
  MANUAL_SOURCE_ID,
  type AppDisplay,
  type AppSourceChange,
  type AppSourceChangeResult,
  type AppSourceEntry,
  type BsvNetwork,
  type SqliteDomainClient,
  type SqliteValue,
  type SqliteStep,
} from "@keymaster/contracts";
import type { MarketConfig, MarketJournal, MarketPendingItem, MarketRepository, MarketStateDocument, MarketSyncRecord } from "./marketTypes.js";
import { marketContentKey } from "./marketValidate.js";

const DOMAIN = "apps";


function conflict(): Error {
  return Object.assign(new Error("Market document revision conflict"), { code: "storage_conflict" });
}

function clean<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) if (v !== undefined) out[key] = v;
  return out as T;
}

function builtinMarkets(network: BsvNetwork): MarketConfig[] {
  return getMarketDefaults(network).defaultMarkets.map(m => ({ id: m.id, name: m.name, directoryUrl: m.directoryUrl, builtIn: m.builtIn }));
}

function pendingParams(item: MarketPendingItem, network: BsvNetwork): SqliteValue[] {
  return [
    item.pendingId,
    item.revision,
    item.kind,
    item.url ?? null,
    item.validation,
    item.validationError ?? null,
    item.verifiedPublication?.appPublicKeyHex ?? null,
    item.verifiedAt ?? null,
    item.syncStatus,
    item.syncError ?? null,
    item.createdAt,
    item.updatedAt,
    network,
  ];
}

function pendingItemFromRow(row: Record<string, unknown>, verifiedPublication?: AppSourceEntry): MarketPendingItem {
  return clean({
    pendingId: String(row.pending_id),
    revision: Number(row.revision),
    kind: String(row.kind),
    url: row.url === null || row.url === undefined ? undefined : String(row.url),
    validation: String(row.validation),
    validationError: row.validation_error === null || row.validation_error === undefined ? undefined : String(row.validation_error),
    verifiedPublication,
    verifiedAt: row.verified_at === null || row.verified_at === undefined ? undefined : Number(row.verified_at),
    syncStatus: String(row.sync_status),
    syncError: row.sync_error === null || row.sync_error === undefined ? undefined : String(row.sync_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }) as MarketPendingItem;
}

function displayFromRow(row: Record<string, unknown>): AppDisplay {
  return {
    name: String(row.display_name),
    description: String(row.display_description),
    icon: String(row.display_icon),
  };
}

function optText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/** 由发布头行 + URL/文件子行组装整份发布（子行已按 ord 排序）。 */
function publicationFromParts(
  appPublicKeyHex: string,
  header: Record<string, unknown>,
  urlRows: readonly Record<string, unknown>[],
  fileRows: readonly Record<string, unknown>[],
): AppSourceEntry {
  return clean({
    appVersion: String(header.app_version),
    appPublicKeyHex,
    name: optText(header.name),
    description: optText(header.description),
    icon: optText(header.icon),
    urls: urlRows.map(row => clean({
      url: String(row.url),
      origin: String(row.origin),
      display: displayFromRow(row),
      verifiedAt: row.verified_at === null || row.verified_at === undefined ? undefined : Number(row.verified_at),
    })),
    files: fileRows.map(row => clean({
      indexseedhashhex: String(row.indexseedhashhex),
      display: displayFromRow(row),
      verifiedAt: row.verified_at === null || row.verified_at === undefined ? undefined : Number(row.verified_at),
    })),
  }) as AppSourceEntry;
}

function urlInsertParams(key: SqliteValue, ord: number, url: AppSourceEntry["urls"][number]): SqliteValue[] {
  return [key, ord, url.url, url.origin, url.display.name, url.display.description, url.display.icon, url.verifiedAt ?? null];
}

function fileInsertParams(key: SqliteValue, ord: number, file: AppSourceEntry["files"][number]): SqliteValue[] {
  return [key, ord, file.indexseedhashhex, file.display.name, file.display.description, file.display.icon, file.verifiedAt ?? null];
}

function syncRecordFromRow(row: Record<string, unknown> | undefined, rejectedRows: readonly Record<string, unknown>[] = []): MarketSyncRecord {
  if (!row) return { lastSuccessAt: null, lastError: null, lastRejected: [] };
  return {
    lastSuccessAt: row.last_success_at === null || row.last_success_at === undefined ? null : Number(row.last_success_at),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    lastRejected: rejectedRows.map(r => clean({
      sourceId: String(r.source_id),
      appPublicKeyHex: String(r.app_public_key_hex),
      status: String(r.status),
      reason: optText(r.reason),
    })),
  };
}

/** 同步行全量步骤：主行 upsert + 拒绝明细整表替换（同一事务）。 */
function syncSteps(marketId: string, record: MarketSyncRecord, network: BsvNetwork): SqliteStep[] {
  const steps: SqliteStep[] = [
    { statementId: "apps.upsertSync", params: [network, marketId, record.lastSuccessAt ?? null, record.lastError ?? null] },
    { statementId: "apps.deleteSyncRejected", params: [network, marketId] },
  ];
  (record.lastRejected ?? []).forEach((entry, ord) => {
    steps.push({
      statementId: "apps.insertSyncRejected",
      params: [network, marketId, ord, entry.sourceId, entry.appPublicKeyHex, entry.status, entry.reason ?? null],
    });
  });
  return steps;
}

/** 待验证项全量步骤：主行 + 已验证发布头/URL/文件子行（同一事务整替）。 */
function pendingSteps(item: MarketPendingItem, network: BsvNetwork): SqliteStep[] {
  const steps: SqliteStep[] = [
    { statementId: "apps.upsertPending", params: pendingParams(item, network) },
    { statementId: "apps.deletePendingPublication", params: [item.pendingId] },
  ];
  const publication = item.verifiedPublication;
  if (publication) {
    steps.push({
      statementId: "apps.upsertPendingPublication",
      params: [item.pendingId, publication.appVersion, publication.name ?? null, publication.description ?? null, publication.icon ?? null],
    });
    (publication.urls ?? []).forEach((url, ord) => {
      steps.push({ statementId: "apps.insertPendingPublicationUrl", params: urlInsertParams(item.pendingId, ord, url) });
    });
    (publication.files ?? []).forEach((file, ord) => {
      steps.push({ statementId: "apps.insertPendingPublicationFile", params: fileInsertParams(item.pendingId, ord, file) });
    });
  }
  return steps;
}

/**
 * Market 自有数据库仓储（共享 SQLite 的 apps 域）：全部写操作按业务动作定位
 * 目标行（市场/应用摘要/待验证项及其发布子行/同步行与拒绝明细/在途批次），
 * 仓库内串行队列 + meta revision CAS（守卫语句同事务）双重保证；
 * read 只在首次装配时整份装配。连接由装配统一调度签发受限客户端，本仓储不关闭连接。
 */
export function openMarketRepository(client: SqliteDomainClient, network: () => BsvNetwork): MarketRepository {
  let writeTail: Promise<void> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = writeTail.then(operation as () => Promise<T>);
    writeTail = run.then(() => undefined, () => undefined);
    return run;
  };

  async function currentRevision(): Promise<number> {
    const rows = await client.query(DOMAIN, "apps.readMeta");
    return rows[0] ? Number(rows[0].value) : 0;
  }

  function casStep(current: number): SqliteStep {
    return { statementId: "apps.casMeta", params: [current + 1, current], expectChanges: 1 };
  }

  async function transactOrConflict(steps: SqliteStep[]): Promise<void> {
    try {
      await client.transact(DOMAIN, steps);
    } catch (error) {
      if ((error as { code?: string })?.code === "storage_conflict") throw conflict();
      throw error;
    }
  }

  function writeOp(ifRevision: number | undefined, build: () => Promise<SqliteStep[]>): Promise<number> {
    return enqueue(async () => {
      const current = await currentRevision();
      if (ifRevision !== undefined && ifRevision !== current) throw conflict();
      const steps = await build();
      steps.unshift(casStep(current));
      await transactOrConflict(steps);
      return current + 1;
    });
  }

  async function readInflightHeader(): Promise<{ marketId: string; pendingId?: string; revision?: number } | undefined> {
    const rows = await client.query(DOMAIN, "apps.readInflight", [network()]);
    const row = rows[0];
    if (!row) return undefined;
    return {
      marketId: String(row.market_id),
      ...(row.pending_id === null || row.pending_id === undefined ? {} : { pendingId: String(row.pending_id) }),
      ...(row.revision === null || row.revision === undefined ? {} : { revision: Number(row.revision) }),
    };
  }

  async function hydratePendingItem(row: Record<string, unknown>): Promise<MarketPendingItem> {
    const pendingId = String(row.pending_id);
    const headerRows = await client.query(DOMAIN, "apps.getPendingPublication", [pendingId]);
    if (!headerRows[0]) return pendingItemFromRow(row);
    const [urlRows, fileRows] = await Promise.all([
      client.query(DOMAIN, "apps.listPendingPublicationUrls"),
      client.query(DOMAIN, "apps.listPendingPublicationFiles"),
    ]);
    const pubkey = String(row.verified_pubkey_hex);
    const publication = publicationFromParts(
      pubkey,
      headerRows[0],
      urlRows.filter(r => String(r.pending_id) === pendingId),
      fileRows.filter(r => String(r.pending_id) === pendingId),
    );
    return pendingItemFromRow(row, publication);
  }

  async function read(): Promise<{ document: MarketStateDocument; revision: number } | null> {
    const net = network();
    const [metaResult, marketRows, appliedRows, pendingRows, pendingPubRows, pendingUrlRows, pendingFileRows, syncRows, rejectedRows, inflightResult, changeRows, inflightPubRows, inflightUrlRows, inflightFileRows] = await client.transact(DOMAIN, [
      { statementId: "apps.readMeta" },
      { statementId: "apps.listMarkets", params: [net] },
      { statementId: "apps.listApplied", params: [net] },
      { statementId: "apps.listPending", params: [net] },
      { statementId: "apps.listPendingPublications" },
      { statementId: "apps.listPendingPublicationUrls" },
      { statementId: "apps.listPendingPublicationFiles" },
      { statementId: "apps.listSync", params: [net] },
      { statementId: "apps.listSyncRejected", params: [net] },
      { statementId: "apps.readInflight", params: [net] },
      { statementId: "apps.listInflightChanges", params: [net] },
      { statementId: "apps.listInflightPublications", params: [net] },
      { statementId: "apps.listInflightPublicationUrls", params: [net] },
      { statementId: "apps.listInflightPublicationFiles", params: [net] },
    ]);
    const metaValue = metaResult?.rows[0] ? Number(metaResult.rows[0].value) : undefined;
    if (metaValue === undefined || !Number.isSafeInteger(metaValue) || metaValue < 1) return null;
    const custom = (marketRows?.rows ?? []).map(row => ({
      id: String(row.market_id),
      name: String(row.name),
      directoryUrl: String(row.directory_url),
      builtIn: false,
    }));
    const applied: MarketStateDocument["applied"] = {};
    for (const row of appliedRows?.rows ?? []) {
      (applied[String(row.market_id)] ??= {})[String(row.app_public_key_hex)] = {
        appVersion: String(row.app_version),
        contentKey: String(row.content_key),
      };
    }
    const pendingPubById = new Map((pendingPubRows?.rows ?? []).map(row => [String(row.pending_id), row]));
    const pendingUrlsById = new Map<string, Record<string, unknown>[]>();
    for (const row of pendingUrlRows?.rows ?? []) {
      const id = String(row.pending_id);
      (pendingUrlsById.get(id) ?? pendingUrlsById.set(id, []).get(id)!).push(row);
    }
    const pendingFilesById = new Map<string, Record<string, unknown>[]>();
    for (const row of pendingFileRows?.rows ?? []) {
      const id = String(row.pending_id);
      (pendingFilesById.get(id) ?? pendingFilesById.set(id, []).get(id)!).push(row);
    }
    const pending: MarketStateDocument["pending"] = {};
    for (const row of pendingRows?.rows ?? []) {
      const pendingId = String(row.pending_id);
      const header = pendingPubById.get(pendingId);
      const publication = header && row.verified_pubkey_hex !== null && row.verified_pubkey_hex !== undefined
        ? publicationFromParts(String(row.verified_pubkey_hex), header, pendingUrlsById.get(pendingId) ?? [], pendingFilesById.get(pendingId) ?? [])
        : undefined;
      pending[pendingId] = pendingItemFromRow(row, publication);
    }
    const rejectedByMarket = new Map<string, Record<string, unknown>[]>();
    for (const row of rejectedRows?.rows ?? []) {
      const id = String(row.market_id);
      (rejectedByMarket.get(id) ?? rejectedByMarket.set(id, []).get(id)!).push(row);
    }
    const sync: MarketStateDocument["sync"] = {};
    for (const row of syncRows?.rows ?? []) sync[String(row.market_id)] = syncRecordFromRow(row, rejectedByMarket.get(String(row.market_id)) ?? []);
    const headerRow = inflightResult?.rows[0];
    const inflightPubBySeq = new Map((inflightPubRows?.rows ?? []).map(row => [Number(row.seq), row]));
    const inflightUrlsBySeq = new Map<number, Record<string, unknown>[]>();
    for (const row of inflightUrlRows?.rows ?? []) {
      const seq = Number(row.seq);
      (inflightUrlsBySeq.get(seq) ?? inflightUrlsBySeq.set(seq, []).get(seq)!).push(row);
    }
    const inflightFilesBySeq = new Map<number, Record<string, unknown>[]>();
    for (const row of inflightFileRows?.rows ?? []) {
      const seq = Number(row.seq);
      (inflightFilesBySeq.get(seq) ?? inflightFilesBySeq.set(seq, []).get(seq)!).push(row);
    }
    const journal: MarketStateDocument["journal"] = headerRow
      ? {
          marketId: String(headerRow.market_id),
          ...(headerRow.pending_id === null || headerRow.pending_id === undefined ? {} : { pendingId: String(headerRow.pending_id) }),
          ...(headerRow.revision === null || headerRow.revision === undefined ? {} : { revision: Number(headerRow.revision) }),
          changes: (changeRows?.rows ?? []).map(row => {
            const seq = Number(row.seq);
            const pubHeader = inflightPubBySeq.get(seq);
            const publication = pubHeader
              ? publicationFromParts(
                  String(row.app_public_key_hex),
                  { app_version: String(row.app_version), name: pubHeader.name, description: pubHeader.description, icon: pubHeader.icon },
                  inflightUrlsBySeq.get(seq) ?? [],
                  inflightFilesBySeq.get(seq) ?? [],
                )
              : undefined;
            return clean({
              kind: String(row.kind),
              sourceId: String(row.source_id),
              appPublicKeyHex: String(row.app_public_key_hex),
              appVersion: row.app_version === null || row.app_version === undefined ? undefined : String(row.app_version),
              publication,
            });
          }),
        } as MarketStateDocument["journal"]
      : null;
    return {
      document: {
        version: 1,
        markets: [...builtinMarkets(network()), ...custom],
        applied,
        pending,
        sync,
        journal,
      },
      revision: metaValue,
    };
  }

  function putPending(item: MarketPendingItem, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => pendingSteps(item, network()));
  }

  function deletePending(pendingId: string, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => [{ statementId: "apps.deletePending", params: [pendingId] }]);
  }

  function putSync(marketId: string, record: MarketSyncRecord, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => syncSteps(marketId, record, network()));
  }

  function addMarket(market: MarketConfig, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => {
      const countRows = await client.query(DOMAIN, "apps.countMarkets", [network()]);
      const ord = Number(countRows[0]?.n ?? 0);
      return [
        { statementId: "apps.upsertMarket", params: [network(), market.id, market.name, market.directoryUrl, 0, Date.now(), ord] },
        ...syncSteps(market.id, { lastSuccessAt: null, lastError: null, lastRejected: [] }, network()),
      ];
    });
  }

  function deleteMarket(marketId: string, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => {
      const net = network();
      const steps: SqliteStep[] = [
        { statementId: "apps.deleteMarket", params: [net, marketId] },
        { statementId: "apps.deleteSync", params: [net, marketId] },
        { statementId: "apps.deleteAppliedByMarket", params: [net, marketId] },
      ];
      const header = await readInflightHeader();
      if (header?.marketId === marketId) {
        steps.push({ statementId: "apps.deleteInflight", params: [net] }, { statementId: "apps.clearInflightChanges", params: [net] });
      }
      return steps;
    });
  }

  function setJournal(journal: MarketJournal | null, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => {
      const net = network();
      const steps: SqliteStep[] = [
        { statementId: "apps.deleteInflight", params: [net] },
        { statementId: "apps.clearInflightChanges", params: [net] },
      ];
      if (journal) {
        steps.push({
          statementId: "apps.upsertInflight",
          params: [net, journal.marketId, journal.pendingId ?? null, journal.revision ?? null],
        });
        journal.changes.forEach((change, index) => {
          const seq = index + 1;
          steps.push({
            statementId: "apps.insertInflightChange",
            params: [
              net,
              seq,
              change.kind,
              change.sourceId,
              change.appPublicKeyHex,
              change.kind === "submit" ? change.appVersion : null,
            ],
          });
          if (change.kind === "submit") {
            const publication = change.publication;
            steps.push({
              statementId: "apps.upsertInflightPublication",
              params: [net, seq, publication.name ?? null, publication.description ?? null, publication.icon ?? null],
            });
            (publication.urls ?? []).forEach((url, ord) => {
              steps.push({ statementId: "apps.insertInflightPublicationUrl", params: [net, ...urlInsertParams(seq, ord, url)] });
            });
            (publication.files ?? []).forEach((file, ord) => {
              steps.push({ statementId: "apps.insertInflightPublicationFile", params: [net, ...fileInsertParams(seq, ord, file)] });
            });
          }
        });
      }
      return steps;
    });
  }

  /**
   * 市场批次记账（单事务）：按结果更新本市场已应用摘要行、同步行与
   * 在途头清除。successAt/error 为 undefined 表示保留现有时间戳/错误。
   */
  function applySyncOutcome(input: {
    marketId: string;
    changes: readonly AppSourceChange[];
    results: readonly AppSourceChangeResult[];
    successAt?: number | null;
    error?: string | null;
  }, ifRevision?: number): Promise<number> {
    return writeOp(ifRevision, async () => {
      const steps: SqliteStep[] = [];
      const rejected: MarketSyncRecord["lastRejected"] = [];
      for (const [index, change] of input.changes.entries()) {
        const result = input.results[index];
        if (!result) continue;
        if (result.status === "applied" || result.status === "unchanged") {
          if (change.kind === "submit") {
            const publication = change.publication as AppSourceEntry;
            steps.push({
              statementId: "apps.upsertApplied",
              params: [network(), input.marketId, change.appPublicKeyHex, publication.appVersion, marketContentKey(publication)],
            });
          } else {
            steps.push({ statementId: "apps.deleteApplied", params: [network(), input.marketId, change.appPublicKeyHex] });
          }
        } else {
          rejected.push({ sourceId: result.sourceId, appPublicKeyHex: result.appPublicKeyHex, status: result.status, ...(result.reason ? { reason: result.reason } : {}) });
        }
      }
      const existingRows = await client.query(DOMAIN, "apps.getSync", [network(), input.marketId]);
      const existingRejected = await client.query(DOMAIN, "apps.listSyncRejectedByMarket", [network(), input.marketId]);
      const existingSync = syncRecordFromRow(existingRows[0], existingRejected);
      const nextSync: MarketSyncRecord = {
        lastSuccessAt: input.successAt !== undefined ? input.successAt : existingSync.lastSuccessAt,
        lastError: input.error !== undefined ? input.error : existingSync.lastError,
        lastRejected: rejected,
      };
      steps.push(...syncSteps(input.marketId, nextSync, network()));
      const header = await readInflightHeader();
      if (header?.marketId === input.marketId) {
        steps.push({ statementId: "apps.deleteInflight", params: [network()] }, { statementId: "apps.clearInflightChanges", params: [network()] });
      }
      return steps;
    });
  }

  /**
   * 手工批次记账（单事务）：更新目标待验证项，按结果归并同公钥旧验证项，
   * 清除在途批次。头行与期望不一致时不写入并返回当前 revision。
   */
  function settleManual(input: { pendingId: string; result: AppSourceChangeResult }, ifRevision?: number): Promise<number> {
    return enqueue(async () => {
      const current = await currentRevision();
      if (ifRevision !== undefined && ifRevision !== current) throw conflict();
      const header = await readInflightHeader();
      if (!header || header.marketId !== MANUAL_SOURCE_ID || header.pendingId !== input.pendingId) return current;
      const pendingRows = await client.query(DOMAIN, "apps.getPending", [input.pendingId]);
      if (!pendingRows[0]) return current;
      const item = await hydratePendingItem(pendingRows[0]);
      item.updatedAt = Date.now();
      const steps: SqliteStep[] = [];
      if (input.result.status === "applied" || input.result.status === "unchanged") {
        item.syncStatus = "synced";
        delete item.syncError;
        const pubkey = item.verifiedPublication!.appPublicKeyHex;
        const peers = await client.query(DOMAIN, "apps.listPendingByVerifiedPubkey", [network(), pubkey]);
        for (const peer of peers) {
          if (String(peer.pending_id) !== input.pendingId && String(peer.validation) === "verified") {
            steps.push({ statementId: "apps.deletePending", params: [String(peer.pending_id)] });
          }
        }
      } else if (input.result.status === "lower-version-rejected") {
        item.syncStatus = "lower-version";
        item.syncError = "已验证，版本较低，未更新目录";
      } else {
        item.syncStatus = "sync-failed";
        item.syncError = input.result.reason ?? "同步失败";
      }
      steps.push(...pendingSteps(item, network()));
      steps.push({ statementId: "apps.deleteInflight", params: [network()] }, { statementId: "apps.clearInflightChanges", params: [network()] });
      steps.unshift(casStep(current));
      await transactOrConflict(steps);
      return current + 1;
    });
  }

  return { read, putPending, deletePending, putSync, addMarket, deleteMarket, setJournal, applySyncOutcome, settleManual };
}
