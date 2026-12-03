/**
 * @input  依赖：产品工作流轮次/看板、写操作、可用 Agent、任务入口与可选刷新回调
 * @output 导出：WorkflowRoundView 单轮详情、既有阶段/记录操作及带轮次闭环绑定的 AI 生图/生视频入口
 * @pos    产品工作流轮次的用户操作面；既有 E2E 按钮文案保持稳定，多模态产物成功后通知看板重读
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { Sparkles } from "lucide-react";
import { useState } from "react";
import {
  workflowStages,
  type WorkflowBoard,
  type WorkflowEntry,
  type WorkflowRound,
} from "council-orchestrator/product-workflow";
import type { OrchestrationAdapter } from "../../types/orchestration";
import { WorkflowImageAction } from "./WorkflowImageAction";
import { buildHash } from "../../app/routes";
import { useI18n } from "../../i18n/I18nProvider";
import { WorkflowEntryForm, type ApplyWorkflow } from "./WorkflowEntryForm";
import { entryLabels, metricLabels, stageLabels, verdictLabels } from "./workflow-labels";
import { MediaStudioDialog } from "../media/MediaStudioDialog";

function evidenceLink(entry: WorkflowEntry) {
  if (entry.kind === "task" && entry.reference) return buildHash({ view: "tasks", taskId: entry.reference });
  if (entry.kind === "asset" && entry.reference) return buildHash({ view: "assets", assetId: entry.reference });
  if (entry.kind === "pipeline" && entry.reference)
    return buildHash({ view: "pipelines", pipelineId: entry.reference });
  try {
    const u = new URL(entry.evidence);
    if (u.protocol === "https:" || u.protocol === "http:") return u.href;
  } catch {
    /* 手填说明或本地路径 */
  }
  return undefined;
}

export function WorkflowRoundView({
  round,
  board,
  apply,
  onTasks,
  agents,
  onRefresh,
}: {
  round: WorkflowRound;
  board: WorkflowBoard;
  apply: ApplyWorkflow;
  onTasks?: () => void;
  agents?: OrchestrationAdapter[];
  onRefresh?: () => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [decision, setDecision] = useState("");
  const [mediaStudioOpen, setMediaStudioOpen] = useState(false);
  const accepted = board.choices.filter(
    (c) => c.kind === "decision" && c.status !== "superseded" && round.topicIds.includes(c.topicId ?? ""),
  );
  const sourceDecision = board.choices.find((c) => c.id === round.decisionId);
  const related = board.choices.filter(
    (c) => c.topicId && round.topicIds.includes(c.topicId) && (c.kind === "task" || c.kind === "pipeline"),
  );
  const candidate = board.candidates.find((c) => c.id === round.candidateId);
  return (
    <article className="wf-round" data-round-id={round.id}>
      <header>
        <span className="wf-stage">{t(stageLabels[round.stage])}</span>
        <h2>
          {round.product} <small>{round.edition}</small>
        </h2>
        <span>{round.owner}</span>
      </header>
      <ol className="wf-track">
        {workflowStages.map((s) => (
          <li key={s} aria-current={s === round.stage ? "step" : undefined}>
            {t(stageLabels[s])}
          </li>
        ))}
      </ol>
      <section className="wf-brief">
        <h3>{t("本轮验证")}</h3>
        <p>{round.question}</p>
        <small>{t("通过条件与观察窗口")}</small>
        <p>{round.criteria}</p>
        {candidate && (
          <small>
            {t("来源候选")} · {candidate.title}
          </small>
        )}
        {sourceDecision && (
          <p>
            <a
              href={buildHash({
                view: "discussion",
                topicId: sourceDecision.topicId,
                decisionId: sourceDecision.id,
              })}
            >
              {t("来源决策")} · {sourceDecision.title}
            </a>
          </p>
        )}
      </section>
      {round.stage !== "closed" && (
        <div className="wf-actions">
          {round.stage === "plan" && (
            <>
              <select
                aria-label={t("已接受决策")}
                value={decision}
                onChange={(e) => setDecision(e.target.value)}
              >
                <option value="">{t("选择已接受的决策")}</option>
                {accepted.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
              <button
                disabled={!decision}
                onClick={() =>
                  void apply({
                    type: "advance",
                    roundId: round.id,
                    expectedVersion: round.version,
                    decisionId: decision,
                  })
                }
              >
                {t("进入制作")}
              </button>
            </>
          )}
          {(round.stage === "make" || round.stage === "release") && (
            <button
              onClick={() => void apply({ type: "advance", roundId: round.id, expectedVersion: round.version })}
            >
              {t(round.stage === "make" ? "进入发布" : "进入推广复盘")}
            </button>
          )}
          {onTasks && <button onClick={onTasks}>{t("分配任务")}</button>}
          {agents && <WorkflowImageAction round={round} agents={agents} apply={apply} />}
          <button type="button" onClick={() => setMediaStudioOpen(true)}>
            <Sparkles size={14} />{t("AI 生图 / 生视频")}
          </button>
        </div>
      )}
      {related.length > 0 && (
        <details>
          <summary>
            {t("关联议题的任务与流水线")} · {related.length}
          </summary>
          {related.map((c) => (
            <p key={c.id}>
              <a
                href={
                  c.kind === "pipeline"
                    ? buildHash({ view: "pipelines", pipelineId: c.id })
                    : buildHash({ view: "tasks", taskId: c.id })
                }
              >
                {c.title}
              </a>{" "}
              · {t(c.status ?? "")}
            </p>
          ))}
        </details>
      )}
      <div className="wf-section-heading">
        <h3>{t("交付与运营记录")}</h3>
        {round.stage !== "closed" && !editing && (
          <button className="primary-button" onClick={() => setEditing(true)}>
            {t("登记记录")}
          </button>
        )}
      </div>
      {editing && (
        <WorkflowEntryForm round={round} board={board} apply={apply} onDone={() => setEditing(false)} />
      )}
      {!round.entries.length && <p className="wf-muted">{t("尚未登记交付物或回执。")}</p>}
      <ul className="wf-entries">
        {[...round.entries].reverse().map((entry) => {
          const href = evidenceLink(entry);
          const parent = round.entries.find((e) => e.id === entry.reference);
          const captured = board.candidates.some((c) => c.roundId === round.id && c.feedbackId === entry.id);
          return (
            <li key={entry.id}>
              <small>
                {t(entryLabels[entry.kind])} · {entry.date}
              </small>
              <strong>
                {entry.title}
                {entry.verdict && " · " + t(verdictLabels[entry.verdict])}
              </strong>
              {href ? (
                <a href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noreferrer">
                  {href.startsWith("#") ? t("打开关联对象") : entry.evidence}
                </a>
              ) : null}
              {(!href || href.startsWith("#")) && <span>{entry.evidence}</span>}
              {parent && (
                <small>
                  {t("来源")} · {parent.title}
                  {parent.fingerprint && " · " + parent.fingerprint}
                </small>
              )}
              {entry.fingerprint && <code>SHA-256 · {entry.fingerprint}</code>}
              {entry.commit && (
                <small>
                  {t("代码提交")} · {entry.commit}
                </small>
              )}
              {entry.assetIds?.map((id) => (
                <a key={id} href={buildHash({ view: "assets", assetId: id })}>
                  {t("选用素材")} · {board.choices.find((c) => c.id === id)?.title ?? id}
                </a>
              ))}
              {entry.channel && (
                <small>
                  {entry.channel} · {t("复盘日期")} {entry.reviewDate} ·{" "}
                  <a href={entry.destination} target="_blank" rel="noreferrer">
                    {t("下载入口")}
                  </a>
                </small>
              )}
              {entry.metric && (
                <span>
                  {t(metricLabels[entry.metric])} ·{" "}
                  {entry.amount ? entry.amount + " " + entry.currency : entry.value}
                </span>
              )}
              {entry.kind === "feedback" && (
                <button
                  disabled={captured}
                  onClick={() => void apply({ type: "capture", roundId: round.id, feedbackId: entry.id })}
                >
                  {t(captured ? "已进入候选池" : "转为需求候选")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <MediaStudioDialog
        isOpen={mediaStudioOpen}
        initialPrompt={`${round.product} · ${round.edition} — ${round.question}`}
        context={{
          ...(round.topicIds[0] ? { topicId: round.topicIds[0] } : {}),
          ...(round.decisionId ? { decisionId: round.decisionId } : {}),
          workflowRoundId: round.id,
        }}
        binding={{
          workflowRound: { roundId: round.id, entryTitle: `${round.product} · ${round.edition}` },
          ...(round.decisionId ? { assetLink: { targetKind: "decision" as const, targetId: round.decisionId, role: "output" as const } } : {}),
        }}
        agents={agents}
        onClose={() => setMediaStudioOpen(false)}
        onCompleted={() => onRefresh?.()}
      />
    </article>
  );
}
