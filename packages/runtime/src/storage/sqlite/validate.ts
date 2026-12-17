import type { SqliteDomainDefinition } from "@keymaster/contracts";
import { StorageRuntimeError } from "@keymaster/contracts/storage-internal";

function fail(message: string): never {
  throw new StorageRuntimeError("storage_provider_error", message);
}

/**
 * 装配期校验域声明无冲突：域 ID、表名、视图名全局唯一；
 * consumes 指向的视图必须由已声明域提供；迁移版本齐备。
 * 校验失败在启动期抛出，不留到运行时数据损坏时才暴露。
 */
export function validateSqliteDomains(definitions: readonly SqliteDomainDefinition[]): void {
  const domains = new Set<string>();
  const tables = new Set<string>();
  const views = new Map<string, string>();
  for (const def of definitions) {
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(def.pluginId)) fail(`Invalid sqlite domain pluginId: ${def.pluginId}`);
    if (domains.has(def.pluginId)) fail(`Duplicate sqlite domain: ${def.pluginId}`);
    domains.add(def.pluginId);
    if (!Number.isSafeInteger(def.version) || def.version < 1) fail(`Invalid sqlite domain version: ${def.pluginId}`);
    for (let v = 1; v <= def.version; v += 1) {
      if (!def.migrations[v]?.length) fail(`Sqlite domain ${def.pluginId} missing migration for version ${v}`);
    }
    for (const table of def.tables) {
      if (tables.has(table)) fail(`Duplicate sqlite table across domains: ${table}`);
      tables.add(table);
    }
    for (const view of def.views ?? []) {
      if (views.has(view.name)) fail(`Duplicate sqlite view: ${view.name}`);
      views.set(view.name, def.pluginId);
    }
    const statementIds = Object.keys(def.statements);
    if (statementIds.length === 0) fail(`Sqlite domain ${def.pluginId} declares no statements`);
  }
  for (const def of definitions) {
    for (const consumed of def.consumes ?? []) {
      const provider = views.get(consumed);
      if (!provider) fail(`Sqlite domain ${def.pluginId} consumes unknown view ${consumed}`);
      if (provider === def.pluginId) fail(`Sqlite domain ${def.pluginId} consumes its own view ${consumed}`);
    }
  }
}
