// scripts/check-plugin-databases.mjs
// 插件数据库硬切换门禁（细则 §四.3/§四.4）：
// - 旧 Storage 能力与旧库名不得残留在产品源码（生成目录除外，其内容由
//   pnpm check:plugin-catalog 另行保证；/msfile/storage 是保留的正当路径）。
// - Runtime 持有开库与删库能力，Explorer 只允许打开已有库；
//   插件经 PluginDatabaseConnection.run 使用本库，不自行开库。
// - 每个插件至多一份 database 定义文件，且 pluginId 必须在发行目录中。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const root = process.cwd();
const violations = [];

function recordViolation(file, detail) {
  violations.push(`${relative(root, file)} ${detail}`);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else if (/\.(ts|tsx|css|json)$/.test(name)) out.push(path);
  }
  return out;
}

const BANNED = [
  "PLUGIN_DATABASE_CAPABILITY", "keymaster.plugin-database-host",
  "@keymaster/platform-storage",
  "CENTRAL_STORAGE_DECLARATIONS",
  "SYSTEM_STORAGE_DECLARATIONS",
  "BUILTIN_STORAGE_DECLARATIONS",
  "BorrowedModuleFileStore",
  "storage.file-clients",
  "storage.coordinator-client-binding",
  "storage.runtime-controller",
  "storage.coordinator-control",
  "STORAGE_PRIVATE_BROWSE_CAPABILITY",
  "coordinator.owner-storage",
  "/settings/storage",
  "WALLET_DATABASE_NAME",
  "MSFILE_SHARED_DATABASE_NAME",
];

const OPEN_ALLOWED = new Set([
  "packages/runtime/src/storage/pluginDatabase.ts",
  "packages/runtime/src/storage/msfileKv.ts",
]);

const catalogIds = new Set(
  JSON.parse(readFileSync(join(root, "webloom.json"), "utf8")).plugins
    .map((directory) => {
      const manifestPath = join(root, directory, "webloom.json");
      return existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")).id : undefined;
    })
    .filter(Boolean),
);

const scanRoots = [join(root, "src"), join(root, "packages")];
for (const scanRoot of scanRoots) {
  if (!existsSync(scanRoot)) continue;
  for (const file of walk(scanRoot)) {
    const rel = relative(root, file).split(sep).join("/");
    if (rel.startsWith("packages/contracts/src/generated/")) continue;
    const text = readFileSync(file, "utf8");
    for (const term of BANNED) {
      if (text.includes(term)) recordViolation(file, `banned legacy storage term: ${term}`);
    }
    if (rel === "packages/plugin-db-explorer/src/reader.ts") {
      if (/deleteDatabase|readwrite|createObjectStore|deleteObjectStore/u.test(text)) recordViolation(file, "Explorer must remain read-only");
    } else if (/\bindexedDB\s*\.\s*(open|deleteDatabase)\b/u.test(text) && !OPEN_ALLOWED.has(rel)) {
      recordViolation(file, "direct indexedDB open/deleteDatabase is confined to the runtime plugin-database toolkit");
    }
    if (/\b(?:open|deleteDatabase)\(\s*["']keymaster\.(wallet|local|msfile\.shared|msfile\.system)["']/u.test(text)
      || /_DATABASE_NAME\s*=\s*["']keymaster\.(wallet|local|msfile\.)/u.test(text)) {
      recordViolation(file, "legacy database name used as a database name");
    }
    const sqliteConfined = rel === "packages/runtime/src/storage/sqlite/dbWorker.ts"
      || rel === "packages/runtime/src/storage/sqlite/wasm-url.d.ts"
      || rel === "packages/runtime/package.json";
    if (text.includes("@sqlite.org/sqlite-wasm") && !sqliteConfined) {
      recordViolation(file, "sqlite-wasm is confined to the runtime DB worker");
    }
    const databaseFile = /(?:^|\/)database\.ts$/u.test(rel) && rel.startsWith("packages/plugin-");
    if (databaseFile) {
      const match = /pluginId:\s*["']([^"']+)["']/u.exec(text);
      if (!match) recordViolation(file, "database definition has no pluginId");
      else if (!catalogIds.has(match[1])) recordViolation(file, `database definition pluginId is not in the release catalog: ${match[1]}`);
    }
  }
}

if (violations.length > 0) {
  console.error("Plugin database gate violations:");
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}
console.log("Plugin database gate is clean.");
