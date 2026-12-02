/** 议题删除和待回收文件清单一起提交，中途退出可从同一数据库继续回收。 */
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentyFive(database: DatabaseSync, recordVersion = true): void {
  database.exec(`CREATE TABLE topic_cleanup_jobs (
    topic_id TEXT PRIMARY KEY, token TEXT NOT NULL, plan TEXT NOT NULL CHECK(json_valid(plan))
  )`);
  if (recordVersion) {
    database
      .prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES (25, 'topic-cleanup', ?)")
      .run(new Date().toISOString());
    database.exec("PRAGMA user_version = 25");
  }
}
