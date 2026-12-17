// 共享 SQLite 业务库的专用 DB Worker 入口（仅 Leader 标签页创建）。
// 仅本文件可被窗口代码以字面量 new Worker(new URL(...)) 引用，
// Vite 据此把官方 SQLite WASM 与代理资产打进产物。
import { startSqliteDbWorker } from "@keymaster/runtime/sqlite-db-worker";

startSqliteDbWorker();
