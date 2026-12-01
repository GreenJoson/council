/** v22 保存经过服务端核实的 PR，数据库守卫覆盖 Rust、MCP 和 HTTP 的状态更新。 */
import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentyTwo(database: DatabaseSync, recordVersion = true): void {
  database.exec(`
    ALTER TABLE agent_definitions ADD COLUMN persona_json TEXT CHECK (persona_json IS NULL OR json_valid(persona_json));
    ALTER TABLE agent_definitions ADD COLUMN memory_checkpoint TEXT;
    ALTER TABLE work_items ADD COLUMN delivery_json TEXT CHECK (delivery_json IS NULL OR json_valid(delivery_json));
    DROP TRIGGER trg_work_items_delegation_acceptance;
    CREATE TRIGGER trg_work_items_delegation_acceptance BEFORE UPDATE OF status ON work_items
    WHEN NEW.status = 'completed' AND NOT EXISTS (SELECT 1 FROM work_items WHERE parent_id = NEW.id)
      AND (SELECT completion_policy FROM work_item_delegations WHERE work_item_id = NEW.id
           ORDER BY created_at DESC,rowid DESC LIMIT 1) = 'human'
      AND (NEW.updated_by_actor_id <> 'human' OR length(trim(coalesce(NEW.status_note,''))) = 0)
      AND NOT (NEW.updated_by_actor_id = 'council' AND NEW.kind = 'code' AND NEW.source <> 'pipeline'
        AND coalesce(json_extract(NEW.delivery_json,'$.mode'),'') = 'pr'
        AND coalesce(json_array_length(NEW.delivery_json,'$.prs'),0) > 0
        AND NOT EXISTS (SELECT 1 FROM json_each(NEW.delivery_json,'$.prs') WHERE json_extract(value,'$.state') IS NOT 'merged'))
    BEGIN SELECT RAISE(ABORT,'实施项需要人工填写验收证据后才能完成。'); END;
    CREATE TRIGGER trg_work_items_pr_completion BEFORE UPDATE OF status ON work_items
    WHEN OLD.status <> 'completed' AND NEW.status = 'completed' AND NEW.kind = 'code'
      AND NEW.source <> 'pipeline' AND NOT EXISTS (SELECT 1 FROM work_items WHERE parent_id = NEW.id)
    BEGIN
      SELECT CASE WHEN coalesce(json_extract(NEW.delivery_json,'$.mode'),'pr') = 'acceptance'
        AND (NEW.updated_by_actor_id <> 'human' OR length(trim(coalesce(NEW.status_note,''))) = 0)
        THEN RAISE(ABORT,'请由人工填写实际验收结果。') END;
      SELECT CASE WHEN (coalesce(json_extract(NEW.delivery_json,'$.mode'),'pr') = 'pr'
          AND coalesce(json_array_length(NEW.delivery_json,'$.prs'),0) = 0)
        OR EXISTS (SELECT 1 FROM json_each(NEW.delivery_json,'$.prs') WHERE json_extract(value,'$.state') IS NOT 'merged')
        THEN RAISE(ABORT,'代码任务需要关联 PR 并全部合入目标分支。') END;
    END;
  `);
  if (recordVersion) {
    database.prepare("INSERT INTO schema_migrations (version,name,applied_at) VALUES (22,'task-pull-requests',?)")
      .run(new Date().toISOString());
    database.exec("PRAGMA user_version = 22;");
  }
}
