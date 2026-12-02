/** 删除范围按议题、消息来源和任务父子关系计算。删除记录与磁盘清单同事务，磁盘回收可重放。 */
import path from "node:path";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkflowRound } from "council-orchestrator/product-workflow";
import { extractAssetReferences } from "../assets/asset-references.js";
import { CouncilConflictError, CouncilNotFoundError } from "../errors.js";
import {
  inspectWorkspaces,
  removeTopicWorkspace,
  type TopicWorkspace,
  type WorkspaceRemoval,
} from "../orchestration/topic-workspace-cleanup.js";
import type { AssetStorage } from "../assets/asset-storage.js";
import type { DatabaseContext } from "./context.js";

const ids = "SELECT value FROM json_each(?)";
const taskTree = `WITH RECURSIVE owned(id) AS (
  SELECT id FROM work_items WHERE topic_id = ? OR (topic_id IS NULL AND project_path = ?
    AND (json_extract(brief_json,'$.request.source.topicId') = ? OR source_message_id IN
    (SELECT id FROM messages WHERE topic_id = ?)))
  UNION SELECT w.id FROM work_items w JOIN owned ON w.parent_id = owned.id
) SELECT id FROM owned ORDER BY id`;
interface Blob {
  id: string;
  sha256: string;
  mime: string;
}
interface DiskPlan {
  workspaces: WorkspaceRemoval[];
  blobs: Blob[];
}
interface Target {
  target_kind: string;
  target_id: string;
  asset_id: string;
}
interface DeletionConfig {
  root: string;
  storage: AssetStorage;
  gitCommand: string;
  pipelineBusy?: (topicId: string, taskIds: string[]) => boolean;
}

function assetIdsFromJson(json: string | null): string[] {
  return json?.match(/\basset_[A-Za-z0-9_-]+/gu) ?? [];
}
// 只有结构化的资产字段能证明归属。任务标题或提示词里偶然出现的 ID 不参与回收。
function ownedReferences(json: string | null): Set<string> {
  const result = new Set<string>();
  if (!json) return result;
  const keys = new Set([
    "assetId",
    "assetIds",
    "references",
    "referenceAssetIds",
    "finalAssetIds",
    "inputAssetIds",
    "outputAssetIds",
  ]);
  function visit(value: unknown, isReference: boolean): void {
    if (typeof value === "string" && isReference && /^asset_[a-z0-9_-]+$/iu.test(value)) result.add(value);
    else if (Array.isArray(value)) for (const item of value) visit(item, isReference);
    else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) visit(item, keys.has(key));
  }
  const value: unknown = JSON.parse(json);
  visit(value, Array.isArray(value));
  return result;
}

function inspect(db: DatabaseSync, topicId: string, config: DeletionConfig) {
  const topic = db.prepare("SELECT title, project_path, updated_at FROM topics WHERE id=?").get(topicId);
  if (!topic) throw new CouncilNotFoundError("议题已删除或不存在。");
  const project = topic.project_path as string | null;
  const tasks = db
    .prepare(taskTree)
    .all(topicId, project, topicId, topicId)
    .map((row) => String(row.id));
  const taskParam = JSON.stringify(tasks);
  const delegations = db
    .prepare(
      `SELECT d.id,d.status,d.worktree_path,d.branch_name,d.kind, w.id AS worker_id FROM work_item_delegations d
    LEFT JOIN task_workers w ON w.delegation_id=d.id WHERE d.work_item_id IN (${ids}) OR d.topic_id=? ORDER BY d.id`,
    )
    .all(taskParam, topicId);
  const delegationIds = new Set(delegations.map((row) => String(row.id)));
  const dParam = JSON.stringify([...delegationIds]);
  const busy =
    config.pipelineBusy?.(topicId, tasks) ||
    delegations.some((row) =>
      ["queued", "executing", "reviewing", "changes_requested"].includes(String(row.status)),
    ) ||
    db
      .prepare("SELECT 1 FROM orchestration_runs WHERE topic_id=? AND status IN ('running','waiting_agent')")
      .get(topicId) ||
    db
      .prepare(
        "SELECT 1 FROM orchestration_run_leases l JOIN orchestration_runs r ON r.id=l.run_id WHERE r.topic_id=? AND l.expires_at_ms>?",
      )
      .get(topicId, Date.now()) ||
    db
      .prepare("SELECT 1 FROM runtime_bindings WHERE topic_id=? AND status IN ('starting','thinking','streaming')")
      .get(topicId) ||
    db
      .prepare(
        `SELECT 1 FROM work_items w, json_each(w.brief_json,'$.stages') stage WHERE w.id IN (${ids})
       AND COALESCE(json_extract(w.brief_json,'$.status'),'') <> 'cancelled'
       AND json_extract(stage.value,'$.status')='running'`,
      )
      .get(taskParam);
  if (busy) throw new CouncilConflictError("议题仍有运行中的讨论、流水线或委派，请先停止或等待完成。");

  const messages = db.prepare("SELECT id,content FROM messages WHERE topic_id=? ORDER BY id").all(topicId);
  const decisions = db
    .prepare("SELECT id FROM decisions WHERE topic_id=? ORDER BY id")
    .all(topicId)
    .map((r) => String(r.id));
  const targets = new Set([...tasks, ...decisions, ...messages.map((r) => String(r.id))]);
  const links = db
    .prepare(`SELECT target_kind,target_id,asset_id FROM asset_links WHERE target_id IN (${ids})`)
    .all(JSON.stringify([...targets])) as unknown as Target[];
  const candidates = new Set(links.map((row) => row.asset_id));
  for (const msg of messages) for (const id of extractAssetReferences(String(msg.content))) candidates.add(id);
  for (const row of db.prepare(`SELECT id FROM assets WHERE origin_delegation_id IN (${ids})`).all(dParam))
    candidates.add(String(row.id));
  // 早期流水线与委派也可能只在 JSON 清单里记录参考图。
  for (const row of db
    .prepare(
      `SELECT brief_json AS doc FROM work_items WHERE id IN (${ids})
    UNION ALL SELECT input_asset_ids_json FROM work_item_delegations WHERE id IN (${ids})
    UNION ALL SELECT output_manifest_json FROM work_item_delegations WHERE id IN (${ids})`,
    )
    .all(taskParam, dParam, dParam))
    for (const id of ownedReferences(row.doc as string | null)) candidates.add(id);

  const retained = new Set<string>();
  if (candidates.size) {
    for (const row of db
      .prepare(`SELECT asset_id,target_id FROM asset_links WHERE asset_id IN (${ids})`)
      .all(JSON.stringify([...candidates])))
      if (!targets.has(String(row.target_id))) retained.add(String(row.asset_id));
    for (const row of db
      .prepare("SELECT content FROM messages WHERE topic_id<>? AND instr(content,'council-asset:')>0")
      .iterate(topicId))
      for (const id of extractAssetReferences(String(row.content))) retained.add(id);
    for (const row of db
      .prepare(
        `SELECT brief_json AS doc FROM work_items WHERE id NOT IN (${ids}) AND brief_json IS NOT NULL
      UNION ALL SELECT input_asset_ids_json FROM work_item_delegations WHERE id NOT IN (${ids}) AND input_asset_ids_json <> '[]'
      UNION ALL SELECT output_manifest_json FROM work_item_delegations WHERE id NOT IN (${ids}) AND output_manifest_json IS NOT NULL
      UNION ALL SELECT document FROM workflow_rounds`,
      )
      .iterate(taskParam, dParam, dParam))
      for (const id of assetIdsFromJson(row.doc as string)) retained.add(id);
  }
  const blobs = db
    .prepare(
      `SELECT id,sha256,mime,origin_delegation_id FROM assets WHERE project_path=? AND id IN (${ids}) ORDER BY id`,
    )
    .all(project, JSON.stringify([...candidates]))
    .filter(
      (row) =>
        !retained.has(String(row.id)) &&
        (!row.origin_delegation_id || delegationIds.has(String(row.origin_delegation_id))),
    )
    .map((row) => ({ id: String(row.id), sha256: String(row.sha256), mime: String(row.mime) }));

  const workspaces = new Map<string, TopicWorkspace>();
  for (const d of delegations) {
    if (!d.worktree_path) continue;
    const dest = String(d.worktree_path);
    if (
      db
        .prepare(`SELECT 1 FROM work_item_delegations WHERE worktree_path=? AND id NOT IN (${ids})`)
        .get(dest, dParam)
    )
      continue;
    if (workspaces.get(dest)?.basename === path.basename(dest)) continue;
    workspaces.set(dest, {
      dest,
      basename: String(d.worker_id ?? d.id),
      branch: d.branch_name as string | null,
      kind: String(d.kind),
    });
  }
  const disk: DiskPlan = {
    blobs,
    workspaces: inspectWorkspaces(config.root, project, [...workspaces.values()], config.gitCommand),
  };
  const token = createHash("sha256")
    .update(
      JSON.stringify([
        db.prepare("SELECT instance_id FROM council_identity LIMIT 1").get(),
        topicId,
        topic,
        tasks,
        decisions,
        [...targets],
        [...delegationIds],
        disk,
      ]),
    )
    .digest("hex");
  return {
    tasks,
    taskParam,
    decisions,
    targets,
    delegations: dParam,
    disk,
    summary: {
      token,
      title: String(topic.title),
      messages: messages.length,
      tasks: tasks.length,
      assets: blobs.length,
      worktrees: disk.workspaces.length,
      decisions: decisions.length,
    },
  };
}

export class TopicDeletion {
  constructor(private context: DatabaseContext) {}
  preview(id: string, config: DeletionConfig) {
    return this.context.transaction(() => inspect(this.context.database, id, config).summary);
  }
  needsRuntimeClose(id: string, token: string, config: DeletionConfig): boolean {
    const db = this.context.database;
    if (!db.prepare("SELECT 1 FROM runtime_bindings WHERE topic_id=? AND status<>'closed'").get(id)) return false;
    if (this.preview(id, config).token !== token) throw new CouncilConflictError("删除范围已变化，请重新查看。");
    return true;
  }
  remove(id: string, token: string, config: DeletionConfig) {
    const db = this.context.database;
    this.context.transaction(() => {
      const previous = db.prepare("SELECT token FROM topic_cleanup_jobs WHERE topic_id=?").get(id);
      if (previous?.token === token || (!previous && !db.prepare("SELECT 1 FROM topics WHERE id=?").get(id)))
        return;
      const scope = inspect(db, id, config);
      if (scope.summary.token !== token)
        throw new CouncilConflictError("删除范围已变化，请关闭确认框并重新查看。");
      const items = new Set(scope.tasks);
      for (const row of db.prepare("SELECT id,document FROM workflow_rounds").all()) {
        const round = JSON.parse(String(row.document)) as WorkflowRound;
        const topics = round.topicIds.filter((t) => t !== id);
        const entries = round.entries.filter(
          (e) => !(e.reference && (e.kind === "task" || e.kind === "pipeline") && items.has(e.reference)),
        );
        const clearDecision = !!round.decisionId && scope.decisions.includes(round.decisionId);
        if (topics.length === round.topicIds.length && entries.length === round.entries.length && !clearDecision)
          continue;
        db.prepare("UPDATE workflow_rounds SET document=? WHERE id=?").run(
          JSON.stringify({
            ...round,
            topicIds: topics,
            entries,
            decisionId: clearDecision ? undefined : round.decisionId,
            version: round.version + 1,
          }),
          row.id!,
        );
      }
      db.prepare(`DELETE FROM asset_links WHERE target_id IN (${ids})`).run(JSON.stringify([...scope.targets]));
      db.prepare(`DELETE FROM assets WHERE id IN (${ids})`).run(JSON.stringify(scope.disk.blobs.map((b) => b.id)));
      db.prepare(`DELETE FROM runtime_audit_events WHERE source_kind='delegation' AND source_id IN (${ids})`).run(
        scope.delegations,
      );
      // 先移除对消息与决策有 RESTRICT 引用的周期和请求账本。
      db.prepare("DELETE FROM discussion_cycles WHERE topic_id=?").run(id);
      db.prepare("DELETE FROM runtime_binding_requests WHERE topic_id=?").run(id);
      db.prepare(`DELETE FROM work_items WHERE id IN (${ids})`).run(scope.taskParam);
      db.prepare("DELETE FROM topics WHERE id=?").run(id);
      db.prepare("INSERT INTO topic_cleanup_jobs VALUES (?,?,?)").run(id, token, JSON.stringify(scope.disk));
    });
    this.finish(id, config);
  }
  pending(): string[] {
    return this.context.database
      .prepare("SELECT topic_id FROM topic_cleanup_jobs")
      .all()
      .map((row) => String(row.topic_id));
  }
  finish(id: string, config: DeletionConfig): void {
    // 与并发导入共用 SQLite 写锁，最后一个内容引用消失才卸掉原图与缩略图。
    this.context.transaction(() => {
      const db = this.context.database;
      const job = db.prepare("SELECT plan FROM topic_cleanup_jobs WHERE topic_id=?").get(id);
      if (!job) return;
      const plan = JSON.parse(String(job.plan)) as DiskPlan;
      for (const tree of plan.workspaces) removeTopicWorkspace(config.root, tree, config.gitCommand);
      for (const blob of plan.blobs) {
        if (!db.prepare("SELECT 1 FROM assets WHERE sha256=? LIMIT 1").get(blob.sha256))
          config.storage.removeContent(blob.sha256, blob.mime);
      }
      db.prepare("DELETE FROM topic_cleanup_jobs WHERE topic_id=?").run(id);
    });
  }
}
