/** v23 → v24：项目候选池和版本记录，与既有任务/素材按 id 关联。 */
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentyFour(database: DatabaseSync, recordVersion = true): void {
  database.exec(`
    CREATE TABLE workflow_candidates (
      id TEXT PRIMARY KEY, project_path TEXT NOT NULL, title TEXT NOT NULL, source TEXT NOT NULL,
      source_round TEXT REFERENCES workflow_rounds(id), feedback_id TEXT,
      UNIQUE(source_round, feedback_id)
    );
    CREATE TABLE workflow_rounds (
      id TEXT PRIMARY KEY, project_path TEXT NOT NULL, product TEXT NOT NULL, edition TEXT NOT NULL,
      candidate_id TEXT UNIQUE REFERENCES workflow_candidates(id),
      document TEXT NOT NULL CHECK(json_valid(document)),
      UNIQUE(project_path, product, edition)
    );
    CREATE INDEX idx_workflow_candidates_project ON workflow_candidates(project_path);
  `);
  for (const [table, action] of [["workflow_candidates", "insert"], ["workflow_rounds", "insert"], ["workflow_rounds", "update"]]) {
    database.exec(`CREATE TRIGGER trg_${table}_${action} AFTER ${action} ON ${table} BEGIN
      UPDATE council_meta SET value = value + 1 WHERE key IN ('revision','content_revision');
    END;`);
  }
  if (recordVersion) {
    database.prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES (24, 'product-workflows', ?)")
      .run(new Date().toISOString());
    database.exec("PRAGMA user_version = 24;");
  }
}
