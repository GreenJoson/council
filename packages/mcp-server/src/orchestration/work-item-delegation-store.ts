/**
 * @input  依赖：canonical v20 work_item_delegations 表（含 team_worker 列）与 SQLite busy timeout
 * @output 导出：WorkItemDelegationStore、公开阶段快照（含 v18 kind/输入素材/产出清单，topicId 对非议题任务缺省）、
 *         按议题/按任务/按项目（JOIN work_items.project_path）列表、私有检查点与原子状态更新（含图像产物清单写入）；
 *         onSettled：非终态→终态时异步通知一次（流水线据此推进阶段）；
 *         v20 Worker 子委派（team_worker=1）不进入按议题/任务/项目的列表，只经团队接口按 id 读取
 * @pos    跨 Agent 任务委派的唯一持久化层；worktree 路径只供本地执行，不进入公开 DTO
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { publicExecutionProgress, type DelegationCheckpoint, type DelegationExecutionProgress } from "./delegation-checkpoint.js";
import { DatabaseSync } from "node:sqlite";
import type { AgentPermissionProfile } from "../agent-execution-policy.js";
import type { WorkItemKind } from "../types.js";

export const WORK_ITEM_DELEGATION_STATUSES = [
  "queued",
  "executing",
  "reviewing",
  "changes_requested",
  "approved",
  "failed",
  "cancelled",
] as const;

export type WorkItemDelegationStatus = (typeof WORK_ITEM_DELEGATION_STATUSES)[number];
export type DelegationExecutionPermission = Exclude<AgentPermissionProfile, "read_only">;

export interface WorkItemDelegation {
  execution?: DelegationExecutionProgress;
  id: string;
  /** v18 起可空：直接任务的委派不属于任何议题。 */
  topicId?: string;
  workItemId: string;
  supervisorAgentId: string;
  executorAgentId: string;
  permissionProfile: DelegationExecutionPermission;
  resumedFromId?: string;
  failureCode?: string;
  completionPolicy: "review" | "human";
  acceptanceCriteria: string;
  status: WorkItemDelegationStatus;
  attempt: number;
  maxAttempts: number;
  baseCommit?: string;
  headCommit?: string;
  branchName?: string;
  summary?: string;
  review?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** v18：委派产出类型，现有议题委派均为 code。 */
  kind: WorkItemKind;
  inputAssetIds: string[];
  outputManifest?: Record<string, unknown>;
  /** v20：Worker 团队子委派才出现，值恒为 true。 */
  teamWorker?: true;
}

interface DelegationRow {
  execution_state_json: string | null;
  id: string;
  topic_id: string | null;
  work_item_id: string;
  supervisor_agent_id: string;
  executor_agent_id: string;
  permission_profile: DelegationExecutionPermission;
  resumed_from_id: string | null;
  failure_code: string | null;
  completion_policy: "review" | "human";
  acceptance_criteria: string;
  status: WorkItemDelegationStatus;
  attempt: number;
  max_attempts: number;
  base_commit: string | null;
  head_commit: string | null;
  branch_name: string | null;
  worktree_path: string | null;
  executor_session_id: string | null;
  supervisor_session_id: string | null;
  summary: string | null;
  review: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  kind: WorkItemKind;
  input_asset_ids_json: string;
  output_manifest_json: string | null;
  team_worker: number;
}

function publicDelegation(row: DelegationRow): WorkItemDelegation {
  const checkpoint = row.execution_state_json ? JSON.parse(row.execution_state_json) as DelegationCheckpoint : undefined;
  const execution = publicExecutionProgress(checkpoint);
  return {
    ...(execution ? { execution } : {}),
    id: row.id,
    ...(row.topic_id ? { topicId: row.topic_id } : {}),
    workItemId: row.work_item_id,
    supervisorAgentId: row.supervisor_agent_id,
    executorAgentId: row.executor_agent_id,
    permissionProfile: row.permission_profile,
    ...(row.resumed_from_id ? { resumedFromId: row.resumed_from_id } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    completionPolicy: row.completion_policy,
    acceptanceCriteria: row.acceptance_criteria,
    status: row.status,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
    ...(row.head_commit ? { headCommit: row.head_commit } : {}),
    ...(row.branch_name ? { branchName: row.branch_name } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.review ? { review: row.review } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    kind: row.kind,
    // schema CHECK 已保证是 JSON 数组/对象，这里只做类型收窄。
    inputAssetIds: JSON.parse(row.input_asset_ids_json) as string[],
    ...(row.output_manifest_json
      ? { outputManifest: JSON.parse(row.output_manifest_json) as Record<string, unknown> }
      : {}),
    ...(row.team_worker === 1 ? { teamWorker: true as const } : {}),
  };
}

export interface DelegationPrivateState extends WorkItemDelegation {
  worktreePath?: string;
  checkpoint?: DelegationCheckpoint;
  executorSessionId?: string;
  supervisorSessionId?: string;
}

export interface CreateWorkItemDelegationInput {
  id: string;
  /** 取自实施项本身：议题项有，直接任务没有。 */
  topicId?: string;
  workItemId: string;
  supervisorAgentId: string;
  executorAgentId: string;
  permissionProfile: DelegationExecutionPermission;
  resumedFromId?: string;
  failureCode?: string;
  completionPolicy: "review" | "human";
  acceptanceCriteria: string;
  maxAttempts: number;
  branchName?: string;
  /** 缺省 code；P1 只有 code，资产通道（P2）前不写入非空素材。 */
  kind?: WorkItemKind;
  inputAssetIds?: readonly string[];
  /** v20：Worker 团队子委派；不受单活跃委派索引约束，也不出现在普通委派列表里。 */
  teamWorker?: boolean;
  useTaskBrief?: boolean;
  now: string;
}

function privateDelegation(row: DelegationRow): DelegationPrivateState {
  return {
    ...publicDelegation(row),
    ...(row.executor_session_id ? { executorSessionId: row.executor_session_id } : {}),
    ...(row.supervisor_session_id ? { supervisorSessionId: row.supervisor_session_id } : {}),
    ...(row.execution_state_json ? { checkpoint: JSON.parse(row.execution_state_json) as DelegationCheckpoint } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
  };
}

function isTerminalStatus(status: WorkItemDelegationStatus): boolean {
  return status === "approved" || status === "failed" || status === "cancelled";
}

export class WorkItemDelegationStore {
  readonly #database: DatabaseSync;
  readonly #settledListeners = new Set<(delegation: WorkItemDelegation) => void | Promise<void>>();

  constructor(databasePath: string, busyTimeoutMs: number) {
    this.#database = new DatabaseSync(databasePath);
    this.#database.exec("PRAGMA foreign_keys = ON;");
    this.#database.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)};`);
  }

  #insert(input: CreateWorkItemDelegationInput): void {
    this.#database.prepare(`
      INSERT INTO work_item_delegations (
        id, topic_id, work_item_id, supervisor_agent_id, executor_agent_id,
        permission_profile, status, attempt, max_attempts, branch_name,
        created_at, updated_at, completion_policy, acceptance_criteria, resumed_from_id,
        kind, input_asset_ids_json, team_worker, execution_state_json
        -- output_manifest_json 走 v18 列默认值 NULL。
      ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.topicId ?? null,
      input.workItemId,
      input.supervisorAgentId,
      input.executorAgentId,
      input.permissionProfile,
      input.maxAttempts,
      input.branchName ?? null,
      input.now,
      input.now,
      input.completionPolicy,
      input.acceptanceCriteria,
      input.resumedFromId ?? null,
      input.kind ?? "code",
      JSON.stringify(input.inputAssetIds ?? []),
      input.teamWorker ? 1 : 0,
      input.useTaskBrief ? JSON.stringify({ version: 1, useTaskBrief: true }) : null,
    );
  }

  create(input: CreateWorkItemDelegationInput): WorkItemDelegation {
    this.#insert(input);
    return this.get(input.id) as WorkItemDelegation;
  }

  /** 批量入口必须全有或全无，不能让半条队列在唯一约束冲突后留在任务页。 */
  createMany(inputs: readonly CreateWorkItemDelegationInput[]): WorkItemDelegation[] {
    this.#database.exec("BEGIN IMMEDIATE;");
    try {
      for (const input of inputs) {
        this.#insert(input);
      }
      this.#database.exec("COMMIT;");
    } catch (error) {
      this.#database.exec("ROLLBACK;");
      throw error;
    }
    return inputs.map((input) => this.get(input.id) as WorkItemDelegation);
  }

  get(id: string): WorkItemDelegation | undefined {
    const row = this.#database.prepare(`
      SELECT * FROM work_item_delegations WHERE id = ?
    `).get(id) as unknown as DelegationRow | undefined;
    return row ? publicDelegation(row) : undefined;
  }

  getPrivate(id: string): DelegationPrivateState | undefined {
    const row = this.#database.prepare(`
      SELECT * FROM work_item_delegations WHERE id = ?
    `).get(id) as unknown as DelegationRow | undefined;
    return row ? privateDelegation(row) : undefined;
  }

  list(topicId: string): WorkItemDelegation[] {
    return (this.#database.prepare(`
      SELECT * FROM work_item_delegations
      WHERE topic_id = ? AND team_worker = 0
      ORDER BY created_at DESC, rowid DESC
    `).all(topicId) as unknown as DelegationRow[]).map(publicDelegation);
  }

  /** 单个任务的委派历史（新到旧）；直接任务没有议题，只能按 work_item_id 取。 */
  listForWorkItem(workItemId: string): WorkItemDelegation[] {
    return (this.#database.prepare(`
      SELECT * FROM work_item_delegations
      WHERE work_item_id = ? AND team_worker = 0
      ORDER BY created_at DESC, rowid DESC
    `).all(workItemId) as unknown as DelegationRow[]).map(publicDelegation);
  }

  cleanupCandidates(taskId: string): { dest: string; branch: string }[] {
    return this.#database.prepare(`
      SELECT DISTINCT worktree_path AS dest, branch_name AS branch FROM work_item_delegations
      WHERE work_item_id = ? AND worktree_path IS NOT NULL AND branch_name IS NOT NULL
    `).all(taskId) as unknown as { dest: string; branch: string }[];
  }

  workspaceOwners(dest: string, branch: string): { id: string; taskStatus: string; status: WorkItemDelegationStatus }[] {
    return this.#database.prepare(`
      SELECT d.id, w.status AS taskStatus, d.status FROM work_item_delegations d JOIN work_items w ON w.id = d.work_item_id
      WHERE d.worktree_path = ? OR (d.branch_name = ? AND d.worktree_path IS NULL)
    `).all(dest, branch) as unknown as { id: string; taskStatus: string; status: WorkItemDelegationStatus }[];
  }

  clearWorkspace(dest: string): void {
    this.#database.prepare("UPDATE work_item_delegations SET worktree_path = NULL WHERE worktree_path = ?").run(dest);
  }

  /** 项目视图：委派本身不存项目路径，经 work_items.project_path 归属（议题项创建时已拷贝）。 */
  listForProject(projectPath: string): WorkItemDelegation[] {
    return (this.#database.prepare(`
      SELECT d.* FROM work_item_delegations AS d
      JOIN work_items AS w ON w.id = d.work_item_id
      WHERE w.project_path = ? AND d.team_worker = 0
      ORDER BY d.created_at DESC, d.rowid DESC
    `).all(projectPath) as unknown as DelegationRow[]).map(publicDelegation);
  }

  update(id: string, patch: {
    checkpoint?: DelegationCheckpoint;
    status?: WorkItemDelegationStatus;
    attempt?: number;
    baseCommit?: string;
    headCommit?: string;
    branchName?: string;
    worktreePath?: string;
    executorSessionId?: string;
    supervisorSessionId?: string;
    summary?: string;
    review?: string;
    error?: string;
    completedAt?: string;
    failureCode?: string;
    /** 图像委派产物清单（已经过协议校验，不含绝对路径）。 */
    outputManifest?: Record<string, unknown>;
    now: string;
  }): WorkItemDelegation {
    const current = this.getPrivate(id);
    if (!current) {
      throw new Error("委派记录不存在。");
    }
    const status = patch.status ?? current.status;
    const terminal = status === "approved" || status === "failed" || status === "cancelled";
    const completedAt = terminal ? patch.completedAt ?? current.completedAt ?? patch.now : null;
    const result = this.#database.prepare(`
      UPDATE work_item_delegations
      SET status = ?, attempt = ?, base_commit = ?, head_commit = ?, branch_name = ?,
          worktree_path = ?, executor_session_id = ?, supervisor_session_id = ?,
          summary = ?, review = ?, error = ?, updated_at = ?, completed_at = ?, failure_code = ?, execution_state_json = ?,
          output_manifest_json = COALESCE(?, output_manifest_json)
      WHERE id = ?
    `).run(
      status,
      patch.attempt ?? current.attempt,
      patch.baseCommit ?? current.baseCommit ?? null,
      patch.headCommit ?? current.headCommit ?? null,
      patch.branchName ?? current.branchName ?? null,
      patch.worktreePath ?? current.worktreePath ?? null,
      patch.executorSessionId ?? current.executorSessionId ?? null,
      patch.supervisorSessionId ?? current.supervisorSessionId ?? null,
      patch.summary ?? current.summary ?? null,
      patch.review ?? current.review ?? null,
      patch.error ?? current.error ?? null,
      patch.now,
      completedAt,
      patch.failureCode ?? current.failureCode ?? null,
      patch.checkpoint ? JSON.stringify(patch.checkpoint) : current.checkpoint ? JSON.stringify(current.checkpoint) : null,
      patch.outputManifest ? JSON.stringify(patch.outputManifest) : null,
      id,
    );
    if (result.changes !== 1) {
      throw new Error("委派记录更新失败。");
    }
    const updated = this.get(id) as WorkItemDelegation;
    // 只在「非终态 → 终态」时通知一次；终态上的补写（如摘要）不重复触发。
    if (terminal && !isTerminalStatus(current.status)) this.#emitSettled(updated);
    return updated;
  }

  /**
   * 订阅委派进入终态（approved / failed / cancelled）。每次终态转换恰好通知一次，
   * 通过 setImmediate 异步派发，不在写事务调用栈内执行；监听器异常只写 stderr，不影响委派本身。
   */
  onSettled(listener: (delegation: WorkItemDelegation) => void | Promise<void>): () => void {
    this.#settledListeners.add(listener);
    return () => { this.#settledListeners.delete(listener); };
  }

  #emitSettled(delegation: WorkItemDelegation): void {
    for (const listener of this.#settledListeners) {
      setImmediate(() => {
        Promise.resolve()
          .then(() => listener(delegation))
          .catch((error: unknown) => {
            process.stderr.write(`[delegation-store] 终态监听器执行失败：${error instanceof Error ? error.message : String(error)}\n`);
          });
      });
    }
  }

  markInterrupted(now: string): string[] {
    const rows = this.#database.prepare(`
      UPDATE work_item_delegations
      SET status = 'failed', error = '服务重启中断了执行，请检查后恢复已提交进度或重新委派。', failure_code = 'interrupted',
          updated_at = ?, completed_at = ?
      WHERE status IN ('queued', 'executing', 'reviewing', 'changes_requested')
      RETURNING id
    `).all(now, now) as Array<{ id: string }>;
    for (const row of rows) {
      const delegation = this.get(row.id);
      if (delegation) this.#emitSettled(delegation);
    }
    return rows.map((row) => row.id);
  }

  close(): void {
    this.#database.close();
  }
}
