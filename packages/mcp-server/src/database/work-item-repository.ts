/**
 * @input  依赖：共享数据库上下文、议题存在性查找、行映射/父状态派生规则与安全错误语义
 * @output 导出：WorkItemRepository —— 叶子口径的完成度批量查询、议题全量行读取、
 *         批量建项（手工拆解须绑定 Accepted 决策、审核发现可无决策、子项继承父决策锚点，
 *         project_path 从议题拷贝，kind/source/priority 走 v18 DEFAULT）、
 *         直接任务建项（topic_id NULL、source direct、project_path 必填）、
 *         流水线子任务建项（source pipeline、parent 为流水线父任务）与流水线文档写入（只改 brief_json 与版本）、
 *         流水线整棵子树物理删除（返回被删 id）、按 id 读取、
 *         以 id 为准的乐观版本更新/认领（给了 topicId 时仍校验议题归属；更新可选写入已校验的 brief_json）、祖先状态派生、
 *         议题内过滤列表与按项目列表（走 idx_work_items_project_status，含议题派生项）
 * @pos    实施项（任务）领域仓储，work_items 表唯一数据访问所有者；父任务状态只由子任务派生，
 *         任何写入路径都不接受手动设置
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import { serializeActorSnapshot, toActorSnapshot } from "../actor-identity.js";
import { CouncilConflictError, CouncilNotFoundError } from "../errors.js";
import type {
  WorkItem,
  WorkItemKind,
  WorkItemOrigin,
  WorkItemProgress,
  WorkItemSeverity,
  WorkItemSource,
  WorkItemStatus,
} from "../types.js";
import type { DatabaseContext, TopicLookup } from "./context.js";
import {
  deriveParentStatus,
  workItemFromRow,
  type DecisionReferenceRow,
  type WorkItemProgressRow,
  type WorkItemRow,
} from "./rows.js";

export class WorkItemRepository {
  readonly #context: DatabaseContext;
  readonly #topics: TopicLookup;

  constructor(context: DatabaseContext, topics: TopicLookup) {
    this.#context = context;
    this.#topics = topics;
  }

  /**
   * 只统计叶子节点：父任务的状态本来就是子任务汇总出来的，
   * 再把它计入分母等于同一件事数两次，界面上的「12 / 15」会凭空变大。
   */
  readProgress(topicIds: readonly string[]): Map<string, WorkItemProgress> {
    const progress = new Map<string, WorkItemProgress>();
    if (topicIds.length === 0) {
      return progress;
    }
    const placeholders = topicIds.map(() => "?").join(", ");
    const rows = this.#context.database.prepare(`
      SELECT
        topic_id,
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked,
        SUM(
          CASE
            WHEN origin = 'review_finding'
              AND severity = 'blocking'
              AND status <> 'completed'
            THEN 1 ELSE 0
          END
        ) AS open_blocking
      FROM work_items AS item
      WHERE topic_id IN (${placeholders})
        AND NOT EXISTS (
          SELECT 1 FROM work_items AS child WHERE child.parent_id = item.id
        )
      GROUP BY topic_id
    `).all(...topicIds) as unknown as WorkItemProgressRow[];
    for (const row of rows) {
      progress.set(row.topic_id, {
        total: row.total,
        completed: row.completed,
        blocked: row.blocked,
        openBlockingFindings: row.open_blocking,
      });
    }
    return progress;
  }

  /**
   * 议题详情用：按树序取全部实施项。返回行而不是领域对象，
   * 因为详情还要用同一批行就地汇总完成度（summarizeWorkItemProgress 只认行）。
   */
  listRowsByTopic(topicId: string): WorkItemRow[] {
    return this.#context.database
      .prepare(`
        SELECT * FROM work_items
        WHERE topic_id = ?
        ORDER BY parent_key ASC, sort_order ASC, created_at ASC, rowid ASC
      `)
      .all(topicId) as unknown as WorkItemRow[];
  }

  create(input: {
    topicId: string;
    decisionId?: string;
    parentId?: string;
    items: Array<{ title: string; details?: string }>;
    createdByAlias: string;
  }): WorkItem[] {
    const actor = this.#context.resolveActorAlias(input.createdByAlias);
    return this.createAsActor({
      topicId: input.topicId,
      ...(input.decisionId ? { decisionId: input.decisionId } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
      items: input.items,
      actorId: actor.actorId,
    });
  }

  createAsActor(input: {
    topicId: string;
    decisionId?: string;
    /** 给了就挂到这个父任务下；父任务的决策锚点会被继承。 */
    parentId?: string;
    origin?: WorkItemOrigin;
    sourceCycleId?: string;
    reviewRound?: number;
    items: Array<{
      title: string;
      details?: string;
      severity?: WorkItemSeverity;
      sourceMessageId?: string;
    }>;
    actorId: string;
  }): WorkItem[] {
    if (input.items.length === 0) {
      throw new CouncilConflictError("至少需要一个实施项。");
    }
    const origin: WorkItemOrigin = input.origin ?? "manual";
    const normalizedItems = input.items.map((item) => ({
      title: item.title.trim(),
      details: item.details?.trim() ?? "",
      severity: item.severity,
      sourceMessageId: item.sourceMessageId,
    }));
    if (normalizedItems.some((item) => !item.title)) {
      throw new CouncilConflictError("实施项标题不能为空。");
    }
    if (origin === "review_finding" && normalizedItems.some((item) => !item.severity)) {
      throw new CouncilConflictError("审核发现必须声明 blocking 或 non_blocking。");
    }
    const normalizedTitles = new Set(normalizedItems.map((item) => item.title.toLowerCase()));
    if (normalizedTitles.size !== normalizedItems.length) {
      throw new CouncilConflictError("同一批实施项不能包含重复标题。");
    }

    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      this.#topics.get(input.topicId);
      const actor = this.#context.activeActorById(input.actorId);
      const actorSnapshot = toActorSnapshot(actor);
      const actorSnapshotJson = serializeActorSnapshot(actorSnapshot);

      const parent = input.parentId
        ? this.#requireWorkItem(input.parentId, input.topicId)
        : undefined;
      const decisionId = parent
        // 子任务不自己选决策：它属于父任务所属的那次决策，否则一棵树会横跨两个 ADR。
        ? parent.decision_id
        : this.#resolveDecisionId(input.topicId, input.decisionId, origin);

      const duplicateQuery = this.#context.database.prepare(`
        SELECT id FROM work_items
        WHERE topic_id = ? AND parent_key = ? AND title = ? COLLATE NOCASE
      `);
      const nextSortOrder = this.#context.database.prepare(`
        SELECT COALESCE(MAX(sort_order), -1) + 1 AS value
        FROM work_items WHERE topic_id = ? AND parent_key = ?
      `).get(input.topicId, input.parentId ?? "") as unknown as { value: number };
      const insert = this.#context.database.prepare(`
        INSERT INTO work_items (
          id, topic_id, decision_id, parent_id, title, details,
          status, status_note, version, sort_order, origin, severity,
          source_message_id, source_cycle_id, review_round,
          created_by_actor_id, created_by_snapshot_json,
          updated_by_actor_id, updated_by_snapshot_json,
          created_at, updated_at, completed_at, project_path
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          'pending', NULL, 1, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?, NULL,
          -- 议题实施项的项目路径随议题快照；kind/source/priority 依赖 v18 列默认值。
          (SELECT project_path FROM topics WHERE id = ?)
        )
      `);
      const createdIds: string[] = [];
      let sortOrder = nextSortOrder.value;
      for (const item of normalizedItems) {
        if (duplicateQuery.get(input.topicId, input.parentId ?? "", item.title)) {
          throw new CouncilConflictError(`实施项“${item.title}”已经存在。`);
        }
        const id = `work_item_${randomUUID()}`;
        insert.run(
          id,
          input.topicId,
          decisionId,
          input.parentId ?? null,
          item.title,
          item.details,
          sortOrder,
          origin,
          item.severity ?? null,
          item.sourceMessageId ?? null,
          input.sourceCycleId ?? null,
          input.reviewRound ?? null,
          actor.actorId,
          actorSnapshotJson,
          actor.actorId,
          actorSnapshotJson,
          now,
          now,
          input.topicId,
        );
        createdIds.push(id);
        sortOrder += 1;
      }
      if (input.parentId) {
        // 新子任务会把一个已完成的父任务重新拉回进行中，这一步不能省。
        this.#recomputeAncestors(input.parentId, actor.actorId, actorSnapshotJson, now);
      }
      this.#context.database.prepare("UPDATE topics SET updated_at = ? WHERE id = ?").run(
        now,
        input.topicId,
      );
      const read = this.#context.database.prepare("SELECT * FROM work_items WHERE id = ?");
      return createdIds.map((id) => workItemFromRow(read.get(id) as unknown as WorkItemRow));
    });
  }

  /**
   * 直接任务：不经过议题与决策，topic_id/decision_id 均为 NULL，source 固定 direct、origin 固定 manual。
   * 标题/项目路径的规范化由 tasks/task-intake.ts 负责，这里只守住 schema 不变量与同项目顶层重名。
   */
  createDirectAsActor(input: {
    projectPath: string;
    title: string;
    details: string;
    kind: WorkItemKind;
    priority: number;
    brief?: Record<string, unknown>;
    actorId: string;
  }): WorkItem {
    const title = input.title.trim();
    if (!title) {
      throw new CouncilConflictError("任务标题不能为空。");
    }
    if (!input.projectPath) {
      throw new CouncilConflictError("直接任务必须绑定项目路径。");
    }
    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      const actor = this.#context.activeActorById(input.actorId);
      const actorSnapshotJson = serializeActorSnapshot(toActorSnapshot(actor));
      // 非议题任务的树作用域是 project_path（scope_key = COALESCE(topic_id, project_path, '')）。
      const duplicate = this.#context.database.prepare(`
        SELECT id FROM work_items
        WHERE scope_key = ? AND parent_key = '' AND title = ? COLLATE NOCASE
      `).get(input.projectPath, title);
      if (duplicate) {
        throw new CouncilConflictError(`任务“${title}”在该项目中已经存在。`);
      }
      const nextSortOrder = this.#context.database.prepare(`
        SELECT COALESCE(MAX(sort_order), -1) + 1 AS value
        FROM work_items WHERE scope_key = ? AND parent_key = ''
      `).get(input.projectPath) as unknown as { value: number };
      const id = `work_item_${randomUUID()}`;
      this.#context.database.prepare(`
        INSERT INTO work_items (
          id, topic_id, decision_id, parent_id, title, details,
          status, status_note, version, sort_order, origin, severity,
          created_by_actor_id, created_by_snapshot_json,
          updated_by_actor_id, updated_by_snapshot_json,
          created_at, updated_at, completed_at,
          kind, source, priority, project_path, brief_json
        ) VALUES (
          ?, NULL, NULL, NULL, ?, ?,
          'pending', NULL, 1, ?, 'manual', NULL,
          ?, ?, ?, ?, ?, ?, NULL,
          ?, 'direct', ?, ?, ?
        )
      `).run(
        id,
        title,
        input.details.trim(),
        nextSortOrder.value,
        actor.actorId,
        actorSnapshotJson,
        actor.actorId,
        actorSnapshotJson,
        now,
        now,
        input.kind,
        input.priority,
        input.projectPath,
        input.brief ? JSON.stringify(input.brief) : null,
      );
      return workItemFromRow(this.#context.database
        .prepare("SELECT * FROM work_items WHERE id = ?")
        .get(id) as unknown as WorkItemRow);
    });
  }

  /**
   * 流水线子任务：topic_id NULL、source 'pipeline'、origin manual、parent_id 指向流水线父任务，
   * project_path 与父任务一致（scope_key 相同）；同一父任务下标题不可重复。创建后按子任务派生父状态。
   */
  createPipelineChildAsActor(input: {
    parentId: string;
    projectPath: string;
    title: string;
    details: string;
    kind: WorkItemKind;
    brief?: Record<string, unknown>;
    actorId: string;
  }): WorkItem {
    const title = input.title.trim();
    if (!title) throw new CouncilConflictError("任务标题不能为空。");
    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      const actor = this.#context.activeActorById(input.actorId);
      const actorSnapshotJson = serializeActorSnapshot(toActorSnapshot(actor));
      const parent = this.#context.database.prepare(`
        SELECT id, kind, project_path, topic_id FROM work_items WHERE id = ?
      `).get(input.parentId) as unknown as { id: string; kind: string; project_path: string | null; topic_id: string | null } | undefined;
      if (!parent || parent.kind !== "pipeline" || parent.topic_id !== null || parent.project_path !== input.projectPath) {
        throw new CouncilNotFoundError("流水线父任务不存在。");
      }
      const duplicate = this.#context.database.prepare(`
        SELECT id FROM work_items WHERE scope_key = ? AND parent_key = ? AND title = ? COLLATE NOCASE
      `).get(input.projectPath, input.parentId, title);
      if (duplicate) throw new CouncilConflictError(`流水线子任务“${title}”已经存在。`);
      const nextSortOrder = this.#context.database.prepare(`
        SELECT COALESCE(MAX(sort_order), -1) + 1 AS value
        FROM work_items WHERE scope_key = ? AND parent_key = ?
      `).get(input.projectPath, input.parentId) as unknown as { value: number };
      const id = `work_item_${randomUUID()}`;
      this.#context.database.prepare(`
        INSERT INTO work_items (
          id, topic_id, decision_id, parent_id, title, details,
          status, status_note, version, sort_order, origin, severity,
          created_by_actor_id, created_by_snapshot_json,
          updated_by_actor_id, updated_by_snapshot_json,
          created_at, updated_at, completed_at,
          kind, source, project_path, brief_json
        ) VALUES (
          ?, NULL, NULL, ?, ?, ?,
          'pending', NULL, 1, ?, 'manual', NULL,
          ?, ?, ?, ?, ?, ?, NULL,
          ?, 'pipeline', ?, ?
        )
      `).run(
        id,
        input.parentId,
        title,
        input.details.trim(),
        nextSortOrder.value,
        actor.actorId,
        actorSnapshotJson,
        actor.actorId,
        actorSnapshotJson,
        now,
        now,
        input.kind,
        input.projectPath,
        input.brief ? JSON.stringify(input.brief) : null,
      );
      this.#recomputeAncestors(input.parentId, actor.actorId, actorSnapshotJson, now);
      return workItemFromRow(this.#context.database
        .prepare("SELECT * FROM work_items WHERE id = ?")
        .get(id) as unknown as WorkItemRow);
    });
  }

  /**
   * 流水线文档写入：只改 brief_json/version/updated_by/updated_at，允许父任务（父状态仍只由子任务派生）。
   * 版本不符抛 CouncilConflictError；只接受 kind=pipeline 的任务。
   */
  updatePipelineDocument(input: {
    workItemId: string;
    expectedVersion: number;
    document: Record<string, unknown>;
    actorId: string;
  }): WorkItem {
    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      const actor = this.#context.activeActorById(input.actorId);
      const actorSnapshotJson = serializeActorSnapshot(toActorSnapshot(actor));
      const current = this.#context.database.prepare(`
        SELECT kind, version FROM work_items WHERE id = ?
      `).get(input.workItemId) as unknown as { kind: string; version: number } | undefined;
      if (!current || current.kind !== "pipeline") throw new CouncilNotFoundError("流水线不存在。");
      const result = this.#context.database.prepare(`
        UPDATE work_items
        SET brief_json = ?, version = version + 1,
            updated_by_actor_id = ?, updated_by_snapshot_json = ?, updated_at = ?
        WHERE id = ? AND version = ?
      `).run(JSON.stringify(input.document), actor.actorId, actorSnapshotJson, now, input.workItemId, input.expectedVersion);
      if (result.changes !== 1) throw new CouncilConflictError("流水线已被更新，请刷新后重试。");
      return workItemFromRow(this.#context.database
        .prepare("SELECT * FROM work_items WHERE id = ?")
        .get(input.workItemId) as unknown as WorkItemRow);
    });
  }

  /**
   * 手工拆解仍然要求先有 Accepted 决策——那是「先定架构再执行」的闸门。
   * 审核发现例外：commit 互审可能发生在议题还没产出任何决策的时候，
   * 若强行要求决策，评审挑出的问题就无处落账，只能散在讨论消息里。
   */
  #resolveDecisionId(
    topicId: string,
    decisionId: string | undefined,
    origin: WorkItemOrigin,
  ): string | null {
    const decision = decisionId
      ? this.#context.database.prepare(`
          SELECT id, status FROM decisions WHERE id = ? AND topic_id = ?
        `).get(decisionId, topicId) as unknown as DecisionReferenceRow | undefined
      : this.#context.database.prepare(`
          SELECT id, status FROM decisions
          WHERE topic_id = ? AND status = 'accepted'
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `).get(topicId) as unknown as DecisionReferenceRow | undefined;
    if (!decision) {
      if (origin === "review_finding") {
        return null;
      }
      throw new CouncilNotFoundError("当前议题没有可绑定的 Accepted 决策。");
    }
    if (decision.status !== "accepted") {
      throw new CouncilConflictError("实施项只能绑定 Accepted 决策。");
    }
    return decision.id;
  }

  /** 给了 topicId 就同时校验议题归属（议题内接口的既有语义）；任务入口只按 id 取。 */
  #requireWorkItem(workItemId: string, topicId?: string): WorkItemRow {
    const row = (topicId
      ? this.#context.database.prepare(`
          SELECT * FROM work_items WHERE id = ? AND topic_id = ?
        `).get(workItemId, topicId)
      : this.#context.database.prepare(`
          SELECT * FROM work_items WHERE id = ?
        `).get(workItemId)) as unknown as WorkItemRow | undefined;
    if (!row) {
      throw new CouncilNotFoundError(`实施项 ${workItemId} 不存在。`);
    }
    return row;
  }

  /** 议题项写入后刷新议题排序时间；非议题任务没有议题可刷新。 */
  #touchTopic(topicId: string | null, now: string): void {
    if (!topicId) return;
    this.#context.database.prepare("UPDATE topics SET updated_at = ? WHERE id = ?").run(now, topicId);
  }

  /** 按 id 读取单个任务；议题项与非议题项同一入口。 */
  get(workItemId: string): WorkItem {
    return workItemFromRow(this.#requireWorkItem(workItemId));
  }

  /** 是否为父任务；委派只允许叶子任务。 */
  hasChildren(workItemId: string): boolean {
    return this.#hasChildren(workItemId);
  }

  #hasChildren(workItemId: string): boolean {
    const row = this.#context.database.prepare(`
      SELECT EXISTS(SELECT 1 FROM work_items WHERE parent_id = ?) AS value
    `).get(workItemId) as unknown as { value: number };
    return row.value === 1;
  }

  /**
   * 父任务状态完全由子任务派生，任何一条写入路径都不接受手动设置。
   * 允许手动改父状态，就等于允许「父已完成、子未完成」这种自相矛盾的账本，
   * Agent 也会直接把父节点标完成来跳过实际交付。
   */
  #recomputeAncestors(
    fromWorkItemId: string,
    actorId: string,
    actorSnapshotJson: string,
    now: string,
  ): void {
    const readChildStatuses = this.#context.database.prepare(`
      SELECT status FROM work_items WHERE parent_id = ?
    `);
    const update = this.#context.database.prepare(`
      UPDATE work_items
      SET status = ?, version = version + 1,
          updated_by_actor_id = ?, updated_by_snapshot_json = ?,
          updated_at = ?, completed_at = ?
      WHERE id = ?
    `);
    let cursor: string | null = fromWorkItemId;
    const visited = new Set<string>();
    while (cursor) {
      if (visited.has(cursor)) {
        throw new CouncilConflictError("实施项父子关系存在环，已停止派生。");
      }
      visited.add(cursor);
      const current: WorkItemRow | undefined = this.#context.database.prepare(`
        SELECT * FROM work_items WHERE id = ?
      `).get(cursor) as unknown as WorkItemRow | undefined;
      if (!current) {
        return;
      }
      const childStatuses = (readChildStatuses.all(cursor) as unknown as Array<{
        status: WorkItemStatus;
      }>).map((row) => row.status);
      if (childStatuses.length > 0) {
        const derived = deriveParentStatus(childStatuses);
        if (derived !== current.status) {
          update.run(
            derived,
            actorId,
            actorSnapshotJson,
            now,
            derived === "completed" ? current.completed_at ?? now : null,
            cursor,
          );
        }
      }
      cursor = current.parent_id;
    }
  }

  update(input: {
    topicId?: string;
    workItemId: string;
    status: WorkItemStatus;
    expectedVersion: number;
    statusNote?: string;
    fixCommit?: string;
    updatedByAlias: string;
  }): WorkItem {
    const actor = this.#context.resolveActorAlias(input.updatedByAlias);
    return this.updateAsActor({
      ...(input.topicId ? { topicId: input.topicId } : {}),
      workItemId: input.workItemId,
      status: input.status,
      expectedVersion: input.expectedVersion,
      ...(input.statusNote !== undefined ? { statusNote: input.statusNote } : {}),
      ...(input.fixCommit !== undefined ? { fixCommit: input.fixCommit } : {}),
      actorId: actor.actorId,
    });
  }

  updateAsActor(input: {
    /** 议题内接口传入并校验归属；任务入口省略，以 id 为准。 */
    topicId?: string;
    workItemId: string;
    status: WorkItemStatus;
    expectedVersion: number;
    statusNote?: string;
    fixCommit?: string;
    verifiedDelivery?: NonNullable<WorkItem["delivery"]>;
    /** 已经过 parseCouncilBrief 校验的 council-brief；省略时保留原值。 */
    brief?: Record<string, unknown>;
    actorId: string;
  }): WorkItem {
    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      if (input.topicId) this.#topics.get(input.topicId);
      const current = this.#requireWorkItem(input.workItemId, input.topicId);
      if (current.version !== input.expectedVersion) {
        throw new CouncilConflictError("实施项已被其他参与者更新，请刷新后重试。");
      }
      if (this.#hasChildren(input.workItemId)) {
        throw new CouncilConflictError(
          "这是一个父任务，状态由子任务派生；请更新它的子任务。",
        );
      }
      if (input.verifiedDelivery && this.#context.database.prepare(`
        SELECT 1 FROM work_item_delegations WHERE work_item_id = ? AND status IN ('queued','executing','reviewing','changes_requested')
        LIMIT 1`).get(input.workItemId)) throw new CouncilConflictError("委派正在执行，请在本轮结束后同步 PR。");
      const delivery = input.verifiedDelivery ?? workItemFromRow(current).delivery;
      if (input.status === "completed" && current.status !== "completed" && current.kind === "code" && current.source !== "pipeline" && current.origin !== "review_finding") {
        if ((!delivery?.prs.length && delivery?.mode !== "acceptance") || delivery?.prs.some(pr => pr.state !== "merged")) {
          throw new CouncilConflictError("代码任务需要关联 PR 并全部合入目标分支。");
        }
        if (delivery?.mode === "acceptance" && (input.actorId !== "human" || !input.statusNote?.trim())) {
          throw new CouncilConflictError("请由人工填写实际验收结果。");
        }
      }
      const actor = this.#context.activeActorById(input.actorId);
      const latestDelegation = this.#context.database.prepare(`
        SELECT completion_policy FROM work_item_delegations WHERE work_item_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(input.workItemId) as { completion_policy: string } | undefined;
      if (input.status === "completed" && latestDelegation?.completion_policy === "human"
        && !(input.verifiedDelivery?.mode === "pr" && actor.actorId === "council")
        && (actor.actorId !== "human" || !input.statusNote?.trim())) {
        throw new CouncilConflictError("实施项需要人工填写验收证据后才能完成。");
      }
      const actorSnapshotJson = serializeActorSnapshot(toActorSnapshot(actor));
      const statusNote = input.statusNote === undefined
        ? current.status_note
        : input.statusNote.trim() || null;
      const fixCommit = input.fixCommit === undefined
        ? current.fix_commit
        : input.fixCommit.trim() || null;
      const completedAt = input.status === "completed"
        ? current.completed_at ?? now
        : null;
      const result = this.#context.database.prepare(`
        UPDATE work_items
        SET status = ?, status_note = ?, fix_commit = ?, version = version + 1,
            updated_by_actor_id = ?, updated_by_snapshot_json = ?,
            updated_at = ?, completed_at = ?, brief_json = COALESCE(?, brief_json), delivery_json = COALESCE(?, delivery_json)
        WHERE id = ? AND version = ?
      `).run(
        input.status,
        statusNote,
        fixCommit,
        actor.actorId,
        actorSnapshotJson,
        now,
        completedAt,
        input.brief ? JSON.stringify(input.brief) : null,
        input.verifiedDelivery ? JSON.stringify(input.verifiedDelivery) : null,
        input.workItemId,
        input.expectedVersion,
      );
      if (result.changes !== 1) {
        throw new CouncilConflictError("实施项已被其他参与者更新，请刷新后重试。");
      }
      if (current.parent_id) {
        this.#recomputeAncestors(current.parent_id, actor.actorId, actorSnapshotJson, now);
      }
      this.#touchTopic(current.topic_id, now);
      const updated = this.#context.database
        .prepare("SELECT * FROM work_items WHERE id = ?")
        .get(input.workItemId) as unknown as WorkItemRow;
      return workItemFromRow(updated);
    });
  }

  /**
   * 认领一条待办：写上执行者并置为进行中。
   * 这是「外部 Agent 在做什么」唯一可信的来源——它开工前必须先在账本上签名，
   * 界面才能显示是谁正在修哪一条，而不是只看到一个跑了很久的黑箱。
   */
  claimAsActor(input: {
    topicId?: string;
    workItemId: string;
    expectedVersion: number;
    statusNote?: string;
    actorId: string;
  }): WorkItem {
    const now = new Date().toISOString();
    return this.#context.transaction(() => {
      if (input.topicId) this.#topics.get(input.topicId);
      const current = this.#requireWorkItem(input.workItemId, input.topicId);
      if (current.version !== input.expectedVersion) {
        throw new CouncilConflictError("实施项已被其他参与者更新，请刷新后重试。");
      }
      if (this.#hasChildren(input.workItemId)) {
        throw new CouncilConflictError("父任务不能被认领；请认领它的子任务。");
      }
      if (current.status === "completed") {
        throw new CouncilConflictError("这条实施项已经完成，无需认领。");
      }
      const actor = this.#context.activeActorById(input.actorId);
      const actorSnapshotJson = serializeActorSnapshot(toActorSnapshot(actor));
      const statusNote = input.statusNote === undefined
        ? current.status_note
        : input.statusNote.trim() || null;
      const result = this.#context.database.prepare(`
        UPDATE work_items
        SET status = 'in_progress', status_note = ?, version = version + 1,
            assignee_actor_id = ?, claimed_at = ?,
            updated_by_actor_id = ?, updated_by_snapshot_json = ?,
            updated_at = ?, completed_at = NULL
        WHERE id = ? AND version = ?
      `).run(
        statusNote,
        actor.actorId,
        now,
        actor.actorId,
        actorSnapshotJson,
        now,
        input.workItemId,
        input.expectedVersion,
      );
      if (result.changes !== 1) {
        throw new CouncilConflictError("实施项已被其他参与者更新，请刷新后重试。");
      }
      if (current.parent_id) {
        this.#recomputeAncestors(current.parent_id, actor.actorId, actorSnapshotJson, now);
      }
      this.#touchTopic(current.topic_id, now);
      const updated = this.#context.database
        .prepare("SELECT * FROM work_items WHERE id = ?")
        .get(input.workItemId) as unknown as WorkItemRow;
      return workItemFromRow(updated);
    });
  }

  list(input: {
    topicId: string;
    status?: WorkItemStatus;
    assigneeActorId?: string;
    origin?: WorkItemOrigin;
  }): WorkItem[] {
    this.#topics.get(input.topicId);
    const conditions = ["topic_id = ?"];
    const parameters: Array<string | number> = [input.topicId];
    if (input.status) {
      conditions.push("status = ?");
      parameters.push(input.status);
    }
    if (input.assigneeActorId) {
      conditions.push("assignee_actor_id = ?");
      parameters.push(input.assigneeActorId);
    }
    if (input.origin) {
      conditions.push("origin = ?");
      parameters.push(input.origin);
    }
    const rows = this.#context.database.prepare(`
      SELECT * FROM work_items
      WHERE ${conditions.join(" AND ")}
      ORDER BY parent_key ASC, sort_order ASC, created_at ASC, rowid ASC
    `).all(...parameters) as unknown as WorkItemRow[];
    return rows.map(workItemFromRow);
  }

  /**
   * 项目视图：按 project_path 列出任务。议题派生项创建时已拷贝 project_path，所以同样出现在这里；
   * 排序先按优先级（高在前）再按最近更新，与任务板的阅读顺序一致。
   */
  listByProject(input: {
    projectPath: string;
    status?: WorkItemStatus;
    kind?: WorkItemKind;
    source?: WorkItemSource;
  }): WorkItem[] {
    const conditions = ["project_path = ?"];
    const parameters: Array<string | number> = [input.projectPath];
    if (input.status) {
      conditions.push("status = ?");
      parameters.push(input.status);
    }
    if (input.kind) {
      conditions.push("kind = ?");
      parameters.push(input.kind);
    }
    if (input.source) {
      conditions.push("source = ?");
      parameters.push(input.source);
    }
    const rows = this.#context.database.prepare(`
      SELECT * FROM work_items
      WHERE ${conditions.join(" AND ")}
      ORDER BY priority DESC, updated_at DESC, rowid DESC
    `).all(...parameters) as unknown as WorkItemRow[];
    return rows.map(workItemFromRow);
  }

  /**
   * 物理删除流水线父任务及整棵子树，返回被删的任务 id（含父任务），供调用方在同一事务里清理没有外键的资产链接。
   * 子任务、委派、团队与 Worker 记录随外键级联删除；资产的来源委派置空。调用方负责开事务并先确认没有活动委派。
   */
  deletePipelineTree(pipelineId: string): string[] {
    const root = this.#context.database.prepare(`
      SELECT kind, source FROM work_items WHERE id = ?
    `).get(pipelineId) as unknown as { kind: string; source: string } | undefined;
    if (!root || root.kind !== "pipeline" || root.source !== "direct") throw new CouncilNotFoundError("流水线不存在。");
    const rows = this.#context.database.prepare(`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM work_items WHERE id = ?
        UNION ALL
        SELECT child.id FROM work_items child JOIN tree ON child.parent_id = tree.id
      )
      SELECT id FROM tree
    `).all(pipelineId) as unknown as Array<{ id: string }>;
    this.#context.database.prepare("DELETE FROM work_items WHERE id = ?").run(pipelineId);
    return rows.map((row) => row.id);
  }

  /** 全部流水线父任务（跨项目）；只供流水线驱动启动对账，量级随流水线数增长。 */
  listPipelineParents(): WorkItem[] {
    const rows = this.#context.database.prepare(`
      SELECT * FROM work_items WHERE kind = 'pipeline' AND source = 'direct'
      ORDER BY updated_at DESC, rowid DESC
    `).all() as unknown as WorkItemRow[];
    return rows.map(workItemFromRow);
  }
}
