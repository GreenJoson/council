/** v26 豁免圆桌审核发现条目的 PR 合入门禁，并避免工具审计事件高频推高编排 revision。 */
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentySix(database: DatabaseSync, recordVersion = true): void {
  database.exec(`
    DROP TRIGGER trg_work_items_pr_completion;
    CREATE TRIGGER trg_work_items_pr_completion BEFORE UPDATE OF status ON work_items
    WHEN OLD.status <> 'completed' AND NEW.status = 'completed' AND NEW.kind = 'code'
      AND NEW.source <> 'pipeline' AND NEW.origin <> 'review_finding'
      AND NOT EXISTS (SELECT 1 FROM work_items WHERE parent_id = NEW.id)
    BEGIN
      SELECT CASE WHEN coalesce(json_extract(NEW.delivery_json,'$.mode'),'pr') = 'acceptance'
        AND (NEW.updated_by_actor_id <> 'human' OR length(trim(coalesce(NEW.status_note,''))) = 0)
        THEN RAISE(ABORT,'请由人工填写实际验收结果。') END;
      SELECT CASE WHEN (coalesce(json_extract(NEW.delivery_json,'$.mode'),'pr') = 'pr'
          AND coalesce(json_array_length(NEW.delivery_json,'$.prs'),0) = 0)
        OR EXISTS (SELECT 1 FROM json_each(NEW.delivery_json,'$.prs') WHERE json_extract(value,'$.state') IS NOT 'merged')
        THEN RAISE(ABORT,'代码任务需要关联 PR 并全部合入目标分支。') END;
    END;
    DROP TRIGGER trg_runtime_audit_revision_insert;
    CREATE TRIGGER trg_runtime_audit_revision_insert AFTER INSERT ON runtime_audit_events BEGIN
      UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
    END;
  `);
  if (recordVersion) {
    database
      .prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES (26, 'review-finding-completion-and-audit-revision', ?)")
      .run(new Date().toISOString());
    database.exec("PRAGMA user_version = 26");
  }
}
