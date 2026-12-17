// 共享 SQLite 数据域收集（镜像 pluginDatabases 的 IDB 收集职责）。
// 每域声明由插件自身导出；本装配核对无冲突，Leader 在开库时整体下发给 DB Worker。
import type { SqliteDomainDefinition } from "@keymaster/contracts";
import { validateSqliteDomains } from "@keymaster/runtime/storage";
import { settingsSqliteDomain } from "@keymaster/plugin-settings";
import { satSqliteDomain } from "@keymaster/plugin-sat-subscription/coordinator";
import { vaultSqliteDomain } from "@keymaster/plugin-vault/coordinator";
import { protocolSqliteDomain } from "@keymaster/plugin-connect/coordinator";
import { appsSqliteDomain } from "@keymaster/plugin-market/database";
import { p2pkhSqliteDomain } from "@keymaster/plugin-p2pkh/coordinator";
import { aiSqliteDomain } from "@keymaster/plugin-ai/database";
import { msfileSqliteDomain, bitfsSqliteDomain } from "@keymaster/plugin-msfile/coordinator";

export const SQLITE_DOMAIN_DEFINITIONS: readonly SqliteDomainDefinition[] = Object.freeze([
  settingsSqliteDomain,
  satSqliteDomain,
  vaultSqliteDomain,
  protocolSqliteDomain,
  appsSqliteDomain,
  p2pkhSqliteDomain,
  aiSqliteDomain,
  msfileSqliteDomain,
  bitfsSqliteDomain,
]);

validateSqliteDomains(SQLITE_DOMAIN_DEFINITIONS);
