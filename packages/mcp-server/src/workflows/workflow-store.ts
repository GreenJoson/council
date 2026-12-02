/** 产品轮次和候选的项目级仓储。用同一写事务核对版本、来源与外部引用。 */
import { randomUUID } from "node:crypto";
import {
  changeWorkflowRound,
  createWorkflowRound,
  WorkflowConflict,
  type WorkflowBoard,
  type WorkflowCandidate,
  type WorkflowChoice,
  type WorkflowCommand,
  type WorkflowRound,
} from "council-orchestrator/product-workflow";
import type { DatabaseContext } from "../database/context.js";
import { CouncilConflictError, CouncilNotFoundError, CouncilValidationError } from "../errors.js";

export class WorkflowStore {
  constructor(
    private readonly context: DatabaseContext,
    private readonly createTopic: (title: string, question: string, project: string) => string,
  ) {}

  private rounds(project: string): WorkflowRound[] {
    return this.context.database
      .prepare("SELECT document FROM workflow_rounds WHERE project_path=? ORDER BY rowid DESC")
      .all(project)
      .map((row) => JSON.parse(String(row.document)) as WorkflowRound);
  }

  private choices(project: string): WorkflowChoice[] {
    const rows = this.context.database
      .prepare(
        `
      SELECT id, title, 'topic' AS kind, id AS topicId, status FROM topics WHERE project_path=?
      UNION ALL
      SELECT d.id,d.title,'decision',d.topic_id,d.status FROM decisions d JOIN topics t ON t.id=d.topic_id
        WHERE t.project_path=? AND d.status IN ('accepted','superseded')
      UNION ALL
      SELECT w.id,w.title,CASE WHEN w.kind='pipeline' THEN 'pipeline' ELSE 'task' END,
        COALESCE(w.topic_id, json_extract(w.brief_json,'$.request.source.topicId')), w.status
        FROM work_items w LEFT JOIN topics t ON t.id=w.topic_id WHERE COALESCE(t.project_path,w.project_path)=?
      UNION ALL
      SELECT id,(kind || ' · ' || substr(sha256,1,16)),'asset',NULL,kind
        FROM assets WHERE project_path=? AND deleted_at IS NULL
    `,
      )
      .all(project, project, project, project);
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      kind: row.kind as WorkflowChoice["kind"],
      ...(row.topicId ? { topicId: String(row.topicId) } : {}),
      status: String(row.status),
    }));
  }

  read(project: string): WorkflowBoard {
    const rows = this.context.database
      .prepare(
        `SELECT id,title,source,source_round,feedback_id
      FROM workflow_candidates WHERE project_path=? ORDER BY rowid DESC`,
      )
      .all(project);
    const candidates: WorkflowCandidate[] = rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      source: String(row.source),
      ...(row.source_round ? { roundId: String(row.source_round), feedbackId: String(row.feedback_id) } : {}),
    }));
    return { rounds: this.rounds(project), candidates, choices: this.choices(project) };
  }

  apply(project: string, command: WorkflowCommand): WorkflowBoard {
    try {
      return this.context.transaction(() => {
        this.write(project, command);
        return this.read(project);
      });
    } catch (error) {
      if (error instanceof WorkflowConflict) throw new CouncilConflictError(error.message);
      throw error;
    }
  }

  private write(project: string, command: WorkflowCommand): void {
    const db = this.context.database;
    if (command.type === "batch") {
      for (const item of command.candidates)
        this.write(project, { type: "candidate", ...item, source: command.source });
      return;
    }
    if (command.type === "candidate") {
      const existing = db
        .prepare("SELECT project_path,title,source FROM workflow_candidates WHERE id=?")
        .get(command.id);
      if (existing) {
        if (
          existing.project_path === project &&
          existing.title === command.title &&
          existing.source === command.source
        )
          return;
        throw new CouncilConflictError("候选标识已占用。");
      }
      db.prepare("INSERT INTO workflow_candidates(id,project_path,title,source) VALUES(?,?,?,?)").run(
        command.id,
        project,
        command.title,
        command.source,
      );
      return;
    }
    const choices = this.choices(project);
    const requireChoice = (id: string | undefined, kind: WorkflowChoice["kind"], topics?: string[]) => {
      const choice = choices.find((row) => row.id === id && row.kind === kind);
      if (
        !choice ||
        (kind === "decision" && choice.status !== "accepted") ||
        (topics && !topics.includes(choice.topicId ?? ""))
      ) {
        throw new CouncilValidationError("引用对象不属于当前项目或关联议题，或已失效。");
      }
    };
    if (command.type === "start") {
      if (command.topicId) requireChoice(command.topicId, "topic");
      if (command.decisionId) requireChoice(command.decisionId, "decision", [command.topicId]);
      if (
        command.candidateId &&
        !db
          .prepare("SELECT 1 FROM workflow_candidates WHERE id=? AND project_path=?")
          .get(command.candidateId, project)
      ) {
        throw new CouncilNotFoundError("当前项目找不到此候选。");
      }
      const next = createWorkflowRound(command);
      const existing = db
        .prepare("SELECT document FROM workflow_rounds WHERE id=? AND project_path=?")
        .get(next.id, project);
      if (existing) {
        const saved = JSON.parse(String(existing.document)) as WorkflowRound;
        if (
          saved.product === next.product &&
          saved.edition === next.edition &&
          saved.question === next.question &&
          saved.owner === next.owner &&
          saved.criteria === next.criteria &&
          saved.candidateId === next.candidateId &&
          (!command.topicId || saved.topicIds[0] === command.topicId)
        )
          return;
        throw new CouncilConflictError("版本标识已占用。");
      }
      if (
        db
          .prepare(
            "SELECT 1 FROM workflow_rounds WHERE id=? OR (project_path=? AND product=? AND edition=?) OR candidate_id=?",
          )
          .get(next.id, project, next.product, next.edition, next.candidateId ?? null)
      ) {
        throw new CouncilConflictError("该产品版本或候选已有工作流，请打开已有版本。");
      }
      if (!command.topicId)
        next.topicIds = [this.createTopic(next.product + " · " + next.edition, next.question, project)];
      db.prepare(
        "INSERT INTO workflow_rounds(id,project_path,product,edition,candidate_id,document) VALUES(?,?,?,?,?,?)",
      ).run(next.id, project, next.product, next.edition, next.candidateId ?? null, JSON.stringify(next));
      return;
    }
    const row = db
      .prepare("SELECT document FROM workflow_rounds WHERE id=? AND project_path=?")
      .get(command.roundId, project);
    if (!row) throw new CouncilNotFoundError("当前项目找不到此版本。");
    const round = JSON.parse(String(row.document)) as WorkflowRound;
    if (command.type === "capture") {
      const feedback = round.entries.find(
        (entry) => entry.id === command.feedbackId && entry.kind === "feedback",
      );
      if (!feedback) throw new CouncilValidationError("只能从本轮反馈生成候选。");
      db.prepare(
        `INSERT INTO workflow_candidates(id,project_path,title,source,source_round,feedback_id)
        VALUES(?,?,?,?,?,?) ON CONFLICT(source_round,feedback_id) DO NOTHING`,
      ).run(randomUUID(), project, feedback.title, feedback.evidence, round.id, feedback.id);
      return;
    }
    if (command.type === "topic") requireChoice(command.topicId, "topic");
    if (command.type === "advance" && command.decisionId)
      requireChoice(command.decisionId, "decision", round.topicIds);
    if (command.type === "entry") {
      const { kind, reference } = command.entry;
      if (kind === "asset" && !round.decisionId)
        throw new CouncilConflictError("确定执行方案后可选用终稿素材。");
      if (kind === "task" || kind === "pipeline" || kind === "asset") requireChoice(reference, kind);
    }
    const next = changeWorkflowRound(round, command);
    if (command.type === "entry" && next !== round) {
      const e = command.entry;
      if (e.kind === "asset" && round.decisionId && e.reference) {
        db.prepare(
          `INSERT OR IGNORE INTO asset_links(asset_id,target_kind,target_id,role,created_at)
          VALUES(?, 'decision', ?, 'final', ?)`,
        ).run(e.reference, round.decisionId, new Date().toISOString());
      }
      if (e.kind === "build") {
        const build = next.entries.at(-1)!;
        const selected = new Set(build.assetIds);
        const finals = db.prepare(
          `SELECT brief_json FROM work_items WHERE id=? AND project_path=? AND kind='pipeline'`,
        );
        for (const link of round.entries.filter((item) => item.kind === "pipeline" && item.reference)) {
          const record = finals.get(link.reference!, project);
          if (record && typeof record.brief_json === "string") {
            const doc = JSON.parse(record.brief_json) as { finalAssetIds?: string[] };
            for (const id of doc.finalAssetIds ?? []) selected.add(id);
          }
        }
        build.assetIds = [...selected];
      }
    }
    if (next !== round)
      db.prepare("UPDATE workflow_rounds SET document=? WHERE id=?").run(JSON.stringify(next), round.id);
  }
}
