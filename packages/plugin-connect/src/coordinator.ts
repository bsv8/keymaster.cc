// Worker-safe connect storage access (持久身份仍为 protocol)。No UI/runtime barrels are imported.
import { openConnectApplicationRepository } from "./storage/protocolStorageRepository.js";
import type { ConnectSessionRecord, ConnectStorageRepository, SqliteDomainClient, SettingsService } from "@keymaster/contracts";

export { protocolSqliteDomain } from "./database.js";

let dbPromise: Promise<ConnectStorageRepository> | undefined;

export function openConnectStorageRepository(): Promise<ConnectStorageRepository> {
  if (!dbPromise) return Promise.reject(new Error("Connect storage has not been bootstrapped"));
  return dbPromise;
}

/** Worker bootstrap 注入 Connect（持久身份 protocol）自有数据库连接；标量应用打开方式仍走 Settings（可选注入）。 */
export function configureConnectStorageRepository(
  client: SqliteDomainClient,
  settings?: SettingsService,
  identity?: () => import("@keymaster/contracts").NetworkIdentity | undefined
) {
  const owned = openConnectApplicationRepository(client, settings, identity);
  dbPromise = Promise.resolve(owned.repository);
  return owned;
}

export async function getConnectSession(identity: import("@keymaster/contracts").NetworkIdentity, origin: string,authorizationId?:string): Promise<ConnectSessionRecord | null> {
  const record = await (await openConnectStorageRepository()).getConnectSession(identity, origin,authorizationId);
  if (!record || record.revokedAt !== null || !record.origin || !record.appPublicKeyHex) return null;
  return record;
}
