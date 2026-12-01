/** v22 → v23：每个 Codex Agent 可指定推理强度，NULL 跟随模型。 */
import { DISCUSSION_GROUP_SCHEMA_SQL } from "council-orchestrator";
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentyThree(database: DatabaseSync, recordVersion = true): void {
  database.exec("ALTER TABLE agent_definitions ADD COLUMN reasoning_effort TEXT;");
  database.exec(DISCUSSION_GROUP_SCHEMA_SQL);
  if (recordVersion) {
    database.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
      .run(23, "agent-reasoning-effort", new Date().toISOString());
    database.exec("PRAGMA user_version = 23;");
  }
}
