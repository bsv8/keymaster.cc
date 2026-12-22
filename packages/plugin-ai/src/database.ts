// AI 插件 SQLite 数据域（共享业务库，sahpool 后端）。
//
// - ai_settings_overrides：按顶层设置字段分行，每行逐字段密封（sealed_json）；
// - ai_conversations：会话摘要行；标题只存在于密封摘要中，
//   created_at_ms/session_id/message_count 为经确认可明文的元数据；
//   会话按 network 分行（列表只见当前网络；消息/附件随会话归属）；
//   ai_settings_overrides 为钱包级加密偏好（供应商/模型），不按网络分行。
// - ai_messages / ai_artifacts：按 [sessionId, seq] / [sessionId, artifactId]
//   分行存密封正文，点查读取，不为索引公开标题、正文或密钥。
// 硬切换：旧 per-plugin IndexedDB 自本域切换起不再读写，不迁移、不双写。
import type { SqliteDomainDefinition } from "@keymaster/contracts";

export const aiSqliteDomain: SqliteDomainDefinition = {
  pluginId: "ai",
  version: 1,
  tables: [
    "ai_settings_overrides",
    "ai_conversations",
    "ai_messages",
    "ai_artifacts",
  ],
  migrations: {
    1: [
      "CREATE TABLE IF NOT EXISTS ai_settings_overrides(key TEXT PRIMARY KEY, sealed_json TEXT NOT NULL, revision INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS ai_conversations(session_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, message_count INTEGER NOT NULL, revision INTEGER NOT NULL, sealed_summary_json TEXT NOT NULL, network TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS idx_ai_conversations_created ON ai_conversations(network, created_at_ms, session_id)",
      "CREATE TABLE IF NOT EXISTS ai_messages(session_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL, sealed_json TEXT NOT NULL, PRIMARY KEY(session_id, seq))",
      "CREATE TABLE IF NOT EXISTS ai_artifacts(session_id TEXT NOT NULL, artifact_id TEXT NOT NULL, sealed_json TEXT NOT NULL, PRIMARY KEY(session_id, artifact_id))",
    ],
  },
  statements: {
    "ai.listSettings": { kind: "read", sql: "SELECT key, sealed_json, revision FROM ai_settings_overrides ORDER BY key" },
    "ai.casSetting": { kind: "write", sql: "INSERT INTO ai_settings_overrides(key, sealed_json, revision) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET sealed_json = excluded.sealed_json, revision = excluded.revision WHERE ai_settings_overrides.revision = ?" },
    "ai.clearSettings": { kind: "write", sql: "DELETE FROM ai_settings_overrides" },

    "ai.listConversationsFirst": { kind: "read", sql: "SELECT session_id, created_at_ms, updated_at_ms, message_count, revision, sealed_summary_json FROM ai_conversations WHERE network = ? ORDER BY created_at_ms DESC, session_id DESC LIMIT ?" },
    "ai.listConversationsAfter": { kind: "read", sql: "SELECT session_id, created_at_ms, updated_at_ms, message_count, revision, sealed_summary_json FROM ai_conversations WHERE network = ? AND (created_at_ms, session_id) < (?, ?) ORDER BY created_at_ms DESC, session_id DESC LIMIT ?" },
    "ai.getConversation": { kind: "read", sql: "SELECT session_id, created_at_ms, updated_at_ms, message_count, revision, sealed_summary_json FROM ai_conversations WHERE session_id = ?" },
    "ai.insertConversation": { kind: "write", sql: "INSERT INTO ai_conversations(session_id, created_at_ms, updated_at_ms, message_count, revision, sealed_summary_json, network) VALUES(?, ?, ?, ?, ?, ?, ?)" },
    "ai.updateConversationCas": { kind: "write", sql: "UPDATE ai_conversations SET created_at_ms = ?, updated_at_ms = ?, message_count = ?, revision = ?, sealed_summary_json = ? WHERE session_id = ? AND revision = ?" },
    "ai.deleteConversation": { kind: "write", sql: "DELETE FROM ai_conversations WHERE session_id = ?" },

    "ai.listMessages": { kind: "read", sql: "SELECT seq, message_id, sealed_json FROM ai_messages WHERE session_id = ? ORDER BY seq" },
    "ai.upsertMessage": { kind: "write", sql: "INSERT INTO ai_messages(session_id, seq, message_id, sealed_json) VALUES(?, ?, ?, ?) ON CONFLICT(session_id, seq) DO UPDATE SET message_id = excluded.message_id, sealed_json = excluded.sealed_json" },
    "ai.deleteMessage": { kind: "write", sql: "DELETE FROM ai_messages WHERE session_id = ? AND seq = ?" },
    "ai.deleteMessagesFrom": { kind: "write", sql: "DELETE FROM ai_messages WHERE session_id = ? AND seq >= ?" },
    "ai.deleteMessagesBySession": { kind: "write", sql: "DELETE FROM ai_messages WHERE session_id = ?" },

    "ai.listArtifacts": { kind: "read", sql: "SELECT artifact_id, sealed_json FROM ai_artifacts WHERE session_id = ? ORDER BY artifact_id" },
    "ai.upsertArtifact": { kind: "write", sql: "INSERT INTO ai_artifacts(session_id, artifact_id, sealed_json) VALUES(?, ?, ?) ON CONFLICT(session_id, artifact_id) DO UPDATE SET sealed_json = excluded.sealed_json" },
    "ai.deleteArtifact": { kind: "write", sql: "DELETE FROM ai_artifacts WHERE session_id = ? AND artifact_id = ?" },
    "ai.deleteArtifactsBySession": { kind: "write", sql: "DELETE FROM ai_artifacts WHERE session_id = ?" },
  },
};
