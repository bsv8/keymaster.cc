// Worker-safe runtime utilities.
//
// This entrypoint is intentionally kept separate from `../index.ts`. The
// latter is the Window/UI runtime barrel and re-exports React components and
// hooks. Code reachable from a SharedWorker must import this entrypoint (or a
// narrower contracts module) so a development bundler cannot pull the Window
// module graph into the Worker.

export {
  assertCursorQuery,
  configureDatabaseRuntime,
  ownDatabase,
  decodePluginCursor,
  deletePluginDatabase,
  encodePluginCursor,
  idbRequest,
  openPluginDatabase,
  transactionDone,
  validatePluginDatabaseDefinition,
  type OpenPluginDatabaseHooks,
} from "./pluginDatabase.js";
export {
  bindSqliteDomainClient,
  configureSqliteRuntime,
  createSqliteDomainClient,
  ownSqliteDatabase,
  type SqliteClientOptions,
} from "./sqlite/client.js";
export {
  SQLITE_CHANNEL,
  SQLITE_DIAG_CHANNEL,
  SQLITE_DIAG_VIEW_MAX_OFFSET,
  SQLITE_LEADER_LOCK,
  clampDiagViewOffset,
  isSqliteDiagRequest,
  type SqliteDiagRequest,
  isSqliteChannelRequest,
  sqliteLegacyPoolDirectory,
  sqlitePoolDirectory,
  sqliteV1PoolDirectory,
  type SqliteChannelRequest,
  type SqliteChannelRequestDraft,
  type SqliteChannelResponse,
  type SqliteRpcOp,
  type SqliteWorkerResponse,
} from "./sqlite/protocol.js";
export {
  deleteSqliteGenerationPool,
  sqliteGenerationPoolExists,
} from "./sqlite/pool.js";
export { validateSqliteDomains } from "./sqlite/validate.js";
export {
  deleteMsFileKvDatabase,
  deleteMsFileSeedsGeneration,
  ensureMsFileKvDatabase,
  msFileKvDatabaseName,
  msFileSeedsDirectoryName,
  openMsFileKv,
  type BlockIndexEntry,
  type MsFileBlockKv,
  type OpenMsFileKvHooks,
} from "./msfileKv.js";
export {
  BOOTSTRAP_DATABASE_NAME,
  BOOTSTRAP_FILES_STORE,
  BOOTSTRAP_KEY_PATH,
  BOOTSTRAP_META_CLEANUP,
  BOOTSTRAP_META_INSTANCE,
  BOOTSTRAP_META_STORE,
  BOOTSTRAP_NETWORK_PATH,
  openBootstrapDatabase,
  type BootstrapDatabase,
  type BootstrapFileCondition,
  type BootstrapFileRecord,
} from "./bootstrapDatabase.js";
