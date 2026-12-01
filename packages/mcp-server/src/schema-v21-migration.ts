/** v20 → v21：每个 Agent 可独立选头像；旧行及使用默认外观的 Agent 保持 NULL。 */
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentyOne(database: DatabaseSync, recordVersion = true): void {
  database.exec("ALTER TABLE agent_definitions ADD COLUMN avatar_id TEXT;");
  if (recordVersion) {
    database.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(21, "agent-avatars", new Date().toISOString());
    database.exec("PRAGMA user_version = 21;");
  }
}
