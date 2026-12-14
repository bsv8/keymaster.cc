// packages/plugin-settings/src/index.ts
// Settings 插件入口：仅导出 Worker 契约与类型，页面 UI 由业务插件持有。
export * from "./settingsWorkerContract.js";
export * from "./public/settingsStorageDeclarations.js";
