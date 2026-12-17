// AI 插件数据库定义（细则 §一.1、§三 ai 行）。
//
// 表（均在升级事务内创建）:
// - settings_overrides: 按顶层设置字段分行，每行逐字段密封。
// - conversations: 会话摘要行；标题只存在于密封摘要中，
//   createdAtMs/sessionId/messageCount 为经确认可明文的元数据。
// - messages / artifacts: 按 [sessionId, seq] / [sessionId, artifactId]
//   复合键分行存密封正文，点查读取，不为索引公开标题、正文或密钥。
import type { PluginDatabaseDefinition } from "@keymaster/contracts";

export const AI_SETTINGS_STORE = "settings_overrides";
export const AI_CONVERSATIONS_STORE = "conversations";
export const AI_CONVERSATIONS_INDEX = "byCreated";
export const AI_MESSAGES_STORE = "messages";
export const AI_ARTIFACTS_STORE = "artifacts";

export const aiDatabaseDefinition: PluginDatabaseDefinition = {
  pluginId: "ai",
  version: 1,
  upgrade(db) {
    if (!db.objectStoreNames.contains(AI_SETTINGS_STORE)) {
      db.createObjectStore(AI_SETTINGS_STORE, { keyPath: "key" });
    }
    if (!db.objectStoreNames.contains(AI_CONVERSATIONS_STORE)) {
      const conversations = db.createObjectStore(AI_CONVERSATIONS_STORE, { keyPath: "sessionId" });
      conversations.createIndex(AI_CONVERSATIONS_INDEX, ["createdAtMs", "sessionId"]);
    }
    if (!db.objectStoreNames.contains(AI_MESSAGES_STORE)) {
      db.createObjectStore(AI_MESSAGES_STORE, { keyPath: ["sessionId", "seq"] });
    }
    if (!db.objectStoreNames.contains(AI_ARTIFACTS_STORE)) {
      db.createObjectStore(AI_ARTIFACTS_STORE, { keyPath: ["sessionId", "artifactId"] });
    }
  },
};
