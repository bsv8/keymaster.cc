// 专用 DB Worker：本 Origin 的唯一 SQLite 连接持有者（Leader 标签页内）。
//
// 后端为官方 SQLite WASM 的 opfs-sahpool VFS：单连接由平台句柄锁强制，
// 第二个开库者会快速失败（Leader 选举的天然信号），且不依赖 COOP/COEP。
// 业务代码只能通过已注册语句进入；authorizer 按域装策略在语句准备层拒绝越域读写。
import type {
  SqliteDomainDefinition,
  SqliteRow,
  SqliteStepResult,
} from "@keymaster/contracts";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import wasmUrl from "@sqlite.org/sqlite-wasm/sqlite3.wasm?url";
import { clampDiagViewOffset, sqlitePoolDirectory, type SqliteRpcOp, type SqliteWorkerRequest, type SqliteWorkerResponse } from "./protocol.js";
import { validateSqliteDomains } from "./validate.js";

// SQLite authorizer 动作码（sqlite3.h）。
const SQLITE_READ = 20;
const SQLITE_SELECT = 21;
const SQLITE_INSERT = 18;
const SQLITE_UPDATE = 23;
const SQLITE_DELETE = 9;
const SQLITE_FUNCTION = 31;
const SQLITE_TRANSACTION = 22;
const SQLITE_OK = 0;
const SQLITE_DENY = 1;

interface Oo1Database {
  readonly pointer: number;
  exec(options: {
    sql: string;
    bind?: readonly unknown[];
    rowMode?: string;
    callback?: (row: Record<string, unknown>) => void;
  }): void;
  changes(): number;
  close(): void;
}

interface Sqlite3Module {
  capi: {
    sqlite3_set_authorizer(
      db: number,
      fn: ((cbArg: number, action: number, a1: string | 0, a2: string | 0, a3: string | 0, a4: string | 0) => number) | null,
      cbArg: number,
    ): number;
  };
  installOpfsSAHPoolVfs(options: { directory: string }): Promise<{
    OpfsSAHPoolDb: new (filename: string) => Oo1Database;
  }>;
}

class ConflictError extends Error {
  readonly code = "storage_conflict";
}

function toRow(row: Record<string, unknown>): SqliteRow {
  const out: SqliteRow = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = (v === undefined ? null : v) as SqliteRow[string];
  }
  return out;
}

export function startSqliteDbWorker(): void {
  let sqlite3Promise: Promise<Sqlite3Module> | undefined;
  let db: Oo1Database | null = null;
  let boundPublicKeyHex: string | null = null;
  let boundRunGeneration: string | null = null;
  let domains = new Map<string, SqliteDomainDefinition>();
  let tableOwner = new Map<string, string>();
  let viewProvider = new Map<string, string>();
  // 当前执行域策略；Worker 串行处理消息，切换窗口内无并发执行。
  let policyDomain: string | null = null;
  let tail: Promise<void> = Promise.resolve();

  function loadSqlite(): Promise<Sqlite3Module> {
    sqlite3Promise ??= (sqlite3InitModule as (options?: unknown) => Promise<unknown>)({
      locateFile: () => wasmUrl,
    }) as Promise<Sqlite3Module>;
    return sqlite3Promise;
  }

  function authorize(action: number, a1: string | 0, _a2: string | 0, _a3: string | 0, a4: string | 0): number {
    const table = typeof a1 === "string" ? a1 : "";
    if (policyDomain === null) {
      // 初始化与自身迁移阶段：信任装配期 DDL，仍禁止加载扩展。
      return SQLITE_OK;
    }
    const def = domains.get(policyDomain);
    if (!def) return SQLITE_DENY;
    if (action === SQLITE_SELECT || action === SQLITE_TRANSACTION || action === SQLITE_FUNCTION) return SQLITE_OK;
    if (action === SQLITE_READ) {
      if (table === "sqlite_master" || table === "sqlite_schema") return SQLITE_OK;
      const owner = tableOwner.get(table);
      if (owner === policyDomain) return SQLITE_OK;
      // 经授权视图读底表：第四参为视图名（实测语义），视图必须由本域声明消费。
      if (typeof a4 === "string" && a4 !== "" && (def.consumes ?? []).includes(a4)) {
        return viewProvider.get(a4) ? SQLITE_OK : SQLITE_DENY;
      }
      // 直接读视图名本身（a4 为空的那次 READ）：提供方须在本域 consumes 内。
      if (viewProvider.has(table) && (def.consumes ?? []).includes(table)) return SQLITE_OK;
      return SQLITE_DENY;
    }
    if (action === SQLITE_INSERT || action === SQLITE_UPDATE || action === SQLITE_DELETE) {
      return tableOwner.get(table) === policyDomain ? SQLITE_OK : SQLITE_DENY;
    }
    // 其余动作（DDL、ATTACH、PRAGMA 写、REINDEX、SAVEPOINT 之类）一律拒绝：
    // 注册语句不需要它们，迁移由初始化阶段（policyDomain=null）在装配期执行。
    return SQLITE_DENY;
  }

  function installAuthorizer(module: Sqlite3Module, database: Oo1Database): void {
    module.capi.sqlite3_set_authorizer(
      database.pointer,
      (_cb, action, a1, a2, a3, a4) => authorize(action, a1, a2, a3, a4),
      0,
    );
  }

  function runSql(sql: string, params?: readonly unknown[]): SqliteStepResult {
    if (!db) throw new Error("SQLite database is not open");
    const rows: SqliteRow[] = [];
    db.exec({
      sql,
      bind: params ? [...params] : undefined,
      rowMode: "object",
      callback: (row) => rows.push(toRow(row)),
    });
    return { rows, changes: db.changes() };
  }

  function execRaw(sql: string): void {
    if (!db) throw new Error("SQLite database is not open");
    db.exec({ sql });
  }

  async function init(publicKeyHex: string, runGeneration: string, defs: readonly SqliteDomainDefinition[]): Promise<void> {
    if (boundPublicKeyHex !== null && (boundPublicKeyHex !== publicKeyHex || boundRunGeneration !== runGeneration)) {
      throw new Error(`SQLite worker already bound to a different public key or run; restart required`);
    }
    validateSqliteDomains(defs);
    const module = await loadSqlite();
    if (db && boundPublicKeyHex === publicKeyHex && boundRunGeneration === runGeneration) return;
    const pool = await module.installOpfsSAHPoolVfs({ directory: sqlitePoolDirectory(publicKeyHex) });
    db = new pool.OpfsSAHPoolDb("/keymaster.sqlite");
    boundPublicKeyHex = publicKeyHex;
    boundRunGeneration = runGeneration;
    domains = new Map(defs.map((d) => [d.pluginId, d]));
    tableOwner = new Map(defs.flatMap((d) => d.tables.map((t) => [t, d.pluginId] as const)));
    viewProvider = new Map(defs.flatMap((d) => (d.views ?? []).map((v) => [v.name, d.pluginId] as const)));
    installAuthorizer(module, db);
    execRaw("PRAGMA foreign_keys = ON");
    policyDomain = null;
    execRaw("CREATE TABLE IF NOT EXISTS schema_versions(domain TEXT PRIMARY KEY, version INTEGER NOT NULL)");
    for (const def of defs) {
      const rows = runSql("SELECT version FROM schema_versions WHERE domain = ?", [def.pluginId]).rows;
      const current = typeof rows[0]?.version === "number" ? rows[0].version : 0;
      if (current > def.version) {
        throw new Error(`Sqlite domain ${def.pluginId} version ${current} is newer than declared ${def.version}`);
      }
      if (current < def.version) {
        execRaw("BEGIN IMMEDIATE");
        try {
          for (let v = current + 1; v <= def.version; v += 1) {
            for (const ddl of def.migrations[v] ?? []) execRaw(ddl);
          }
          // 版本行与 DDL 同事务提交：升级失败整域回滚，不留半套结构。
          runSql(
            "INSERT INTO schema_versions(domain, version) VALUES (?, ?) ON CONFLICT(domain) DO UPDATE SET version = excluded.version",
            [def.pluginId, def.version],
          );
          execRaw("COMMIT");
        } catch (e) {
          try { execRaw("ROLLBACK"); } catch { /* 已回滚 */ }
          throw e;
        }
      }
      for (const view of def.views ?? []) {
        // 每次 init 按当前定义重建视图：定义变更必须生效，不能被 IF NOT EXISTS 冻结。
        execRaw(`DROP VIEW IF EXISTS ${view.name}`);
        execRaw(view.sql);
      }
    }
  }

  function statement(domain: string, statementId: string) {
    const def = domains.get(domain);
    if (!def) throw new Error(`Unknown sqlite domain: ${domain}`);
    const stmt = def.statements[statementId];
    if (!stmt) throw new Error(`Unknown sqlite statement ${statementId} in domain ${domain}`);
    return stmt;
  }

  function execOp(domain: string, rpc: SqliteRpcOp): SqliteStepResult[] {
    if (!db) throw new Error("SQLite database is not initialized for this public key");
    policyDomain = domain;
    try {
      if (rpc.op === "query") {
        const stmt = statement(domain, rpc.statementId);
        if (stmt.kind !== "read") throw new Error(`Statement ${rpc.statementId} is not readable`);
        return [runSql(stmt.sql, rpc.params)];
      }
      if (rpc.op === "execute") {
        const stmt = statement(domain, rpc.statementId);
        if (stmt.kind !== "write") throw new Error(`Statement ${rpc.statementId} is not writable`);
        return [runSql(stmt.sql, rpc.params)];
      }
      const writeTxn = rpc.steps.some((s) => statement(domain, s.statementId).kind === "write");
      execRaw(writeTxn ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        const results: SqliteStepResult[] = [];
        for (const step of rpc.steps) {
          const stmt = statement(domain, step.statementId);
          const result = runSql(stmt.sql, step.params);
          if (step.expectChanges !== undefined && result.changes !== step.expectChanges) {
            throw new ConflictError(`Sqlite step ${step.statementId} expected ${step.expectChanges} changes, got ${result.changes}`);
          }
          results.push(result);
        }
        execRaw("COMMIT");
        return results;
      } catch (e) {
        try { execRaw("ROLLBACK"); } catch { /* 已回滚 */ }
        throw e;
      }
    } finally {
      policyDomain = null;
    }
  }

  function quotedIdent(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
  }

  function diagObject(name: string | undefined): { type: string; name: string } {
    if (!name) throw new Error("Diagnostic target is required");
    const rows = runSql("SELECT type, name FROM sqlite_master WHERE name = ? AND type IN ('table', 'view')", [name]).rows;
    if (!rows[0]) throw new Error(`Unknown diagnostic object: ${name}`);
    return { type: String(rows[0].type), name: String(rows[0].name) };
  }

  // 只读诊断（DB Explorer）：仅允许对象列举、结构读取与限量分页。
  // 标识符必须先在 sqlite_master 中存在，SQL 文本不接受调用方传入。
  function runDiag(request: Extract<SqliteWorkerRequest, { kind: "diagnose" }>): SqliteStepResult[] {
    if (!db || boundPublicKeyHex !== request.publicKeyHex) throw new Error("SQLite worker public key mismatch");
    if (request.action === "objects") {
      return [runSql("SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name")];
    }
    const object = diagObject(request.table);
    const quoted = quotedIdent(object.name);
    if (request.action === "info") {
      const cols = runSql(`PRAGMA table_info(${quoted})`);
      const fks = runSql(`PRAGMA foreign_key_list(${quoted})`);
      const indexRows: SqliteRow[] = [];
      for (const idx of runSql(`PRAGMA index_list(${quoted})`).rows.slice(0, 64)) {
        const indexName = String(idx.name);
        for (const info of runSql(`PRAGMA index_info(${quotedIdent(indexName)})`).rows) {
          indexRows.push({
            index_name: indexName,
            seqno: info.seqno === undefined ? null : info.seqno,
            cid: info.cid === undefined ? null : info.cid,
            name: info.name === undefined ? null : info.name,
            // index_list 元数据：区分主键/唯一/普通索引与部分索引（消费端聚合展示）。
            unique: idx.unique === undefined ? null : idx.unique,
            origin: idx.origin === undefined ? null : idx.origin,
            partial: idx.partial === undefined ? null : idx.partial,
          });
        }
      }
      return [cols, fks, { rows: indexRows, changes: 0 }];
    }
    const limit = Math.min(51, Math.max(1, Math.floor(request.limit ?? 51)));
    if (object.type === "view") {
      // 超过诊断浏览上限时返回空页，禁止把偏移截断后重复返回同一页。
      const offset = clampDiagViewOffset(request.offset);
      if (offset === null) return [{ rows: [], changes: 0 }];
      return [runSql(`SELECT * FROM ${quoted} LIMIT ? OFFSET ?`, [limit, offset])];
    }
    const after = request.afterRowid === undefined ? -1 : Math.trunc(request.afterRowid);
    return [runSql(`SELECT rowid AS __diag_rowid, * FROM ${quoted} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [after, limit])];
  }

  function handle(request: SqliteWorkerRequest): Promise<SqliteStepResult[] | undefined> {
    const run = async () => {
      if (request.kind === "diagnose") {
        if (boundPublicKeyHex !== request.publicKeyHex || boundRunGeneration !== request.runGeneration) {
          throw new Error("SQLite worker run binding mismatch");
        }
        return runDiag(request);
      }
      if (request.kind === "init") {
        await init(request.publicKeyHex, request.runGeneration, request.domains);
        return undefined;
      }
      if (request.kind === "close") {
        db?.close();
        db = null;
        boundPublicKeyHex = null;
        boundRunGeneration = null;
        domains = new Map();
        tableOwner = new Map();
        viewProvider = new Map();
        return undefined;
      }
      if (boundPublicKeyHex !== request.publicKeyHex || boundRunGeneration !== request.runGeneration) {
        throw new Error("SQLite worker run binding mismatch");
      }
      return execOp(request.domain, request.rpc);
    };
    const result = tail.then(run, run);
    tail = result.then(() => undefined, () => undefined);
    return result;
  }

  const scope = globalThis as unknown as {
    onmessage: ((e: MessageEvent<SqliteWorkerRequest>) => void) | null;
    postMessage: (m: SqliteWorkerResponse) => void;
  };
  scope.onmessage = (event) => {
    const request = event.data;
    handle(request).then(
      (results) => scope.postMessage({ kind: "result", requestId: request.requestId, ok: true, results }),
      (error: unknown) => {
        const code = error instanceof ConflictError ? "storage_conflict" : "storage_provider_error";
        scope.postMessage({
          kind: "result",
          requestId: request.requestId,
          ok: false,
          code,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };
}
