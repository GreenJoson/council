/**
 * @input  依赖：node:sqlite 连接；topics / work_items / orchestration_runs / work_item_delegations 的真实落库状态
 * @output 导出：ProjectActivity 与 computeProjectActivity —— 同项目「正在占用 Agent」的计数：
 *         running/waiting_agent 的 Run + executing/reviewing 的委派
 * @pos    图标栏「会话」徽标与状态条「N 个 Agent 运行中」的唯一口径；只数真的在跑的，
 *         queued / waiting_user / changes_requested 都在等别人，不算活动
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { DatabaseSync } from "node:sqlite";

interface ActivityRow { topicId: string | null; running: number; startedAt: string }
export interface ProjectActivity {
  activeAgents: number;
  workingTopics: { topicId: string; running: boolean; startedAt: string }[];
}

export function computeProjectActivity(database: DatabaseSync, projectPath: string | undefined): ProjectActivity {
  // 按启动时刻排序。每个输出分片都会刷新运行记录，但不应令侧栏来回跳动。
  const rows = database.prepare(`
    WITH jobs AS (
      SELECT t.id AS topicId, r.created_at AS startedAt, 1 AS running
      FROM orchestration_runs r JOIN topics t ON t.id = r.topic_id
      WHERE t.project_path IS ? AND r.status IN ('running', 'waiting_agent')
      UNION ALL
      SELECT w.topic_id AS topicId, d.created_at AS startedAt, d.status IN ('executing', 'reviewing') AS running
      FROM work_item_delegations d JOIN work_items w ON w.id = d.work_item_id
      LEFT JOIN topics t ON t.id = w.topic_id
      WHERE COALESCE(w.project_path, t.project_path) IS ? AND d.status IN ('queued', 'executing', 'reviewing', 'changes_requested')
    )
    SELECT topicId, sum(running) AS running, max(startedAt) AS startedAt FROM jobs GROUP BY topicId
  `).all(projectPath ?? null, projectPath ?? null) as unknown as ActivityRow[];
  return {
    activeAgents: rows.reduce((count, row) => count + row.running, 0),
    workingTopics: rows.flatMap(row => row.topicId ? [{ topicId: row.topicId, running: row.running > 0, startedAt: row.startedAt }] : []),
  };
}
