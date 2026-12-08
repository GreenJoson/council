/**
 * @input  依赖：工作区快照、项目/议题/轮次路由上下文、可用 Agent、待处理 revision 与任务入口
 * @output 导出：ProductWorkflowView 全局/议题内产品工作流看板，并向轮次透传多模态生成后的 reload
 * @pos    产品工作流装配层；执行、资产比较和派工沿用原页面，视觉产物完成后重读同一看板
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */
import { useState } from "react";
import type { WorkflowCandidate, WorkflowRound } from "council-orchestrator/product-workflow";
import type { OrchestrationAdapter } from "../../types/orchestration";
import type { WorkspaceSnapshot } from "../../types/council";
import { useI18n } from "../../i18n/I18nProvider";
import { buildHash } from "../../app/routes";
import { WorkAttentionView } from "../../components/WorkAttentionView";
import { useWorkflowBoard } from "./use-workflow-board";
import { field } from "./WorkflowEntryForm";
import { WorkflowStartForm } from "./WorkflowStartForm";
import { WorkflowPipelinePanel } from "./WorkflowPipelinePanel";
import { WorkflowRoundView } from "./WorkflowRoundView";
import { PublishingWorkflowPanel } from "./PublishingWorkflowPanel";
import { metricLabels, nextLabels, stageLabels } from "./workflow-labels";
import "../../styles/product-workflows.css";

export interface ProductWorkflowProps {
  workspace: WorkspaceSnapshot;
  attentionRevision?: unknown;
  projectPath?: string;
  topicId?: string;
  focusId?: string;
  decisionId?: string;
  onTasks?: () => void;
  agents?: OrchestrationAdapter[];
}
export function ProductWorkflowView({
  workspace,
  projectPath,
  topicId,
  focusId,
  decisionId,
  onTasks,
  agents,
  attentionRevision,
}: ProductWorkflowProps) {
  const { t } = useI18n();
  const { board, busy, error, reload, apply } = useWorkflowBoard(workspace, projectPath);
  const [start, setStart] = useState<boolean | WorkflowCandidate>(Boolean(decisionId));
  const [creating, setCreating] = useState<"one" | "many">();
  const [candidateKey, setCandidateKey] = useState(() => crypto.randomUUID());
  function openCandidateForm(mode: "one" | "many") {
    setCandidateKey(crypto.randomUUID());
    setCreating(mode);
  }
  const [selected, setSelected] = useState(focusId ?? "");
  const [link, setLink] = useState("");
  const [pool, setPool] = useState(false);
  const [topicSubTab, setTopicSubTab] = useState<"publish" | "product" | undefined>(undefined);
  function href(r: WorkflowRound) {
    if (!r.topicIds.length) return buildHash({ view: "workflows", workflowId: r.id });
    // 立项与列表刷新异步到达；目标议题可选后再开放跳转，避免旧选题覆盖链接。
    const topic = r.topicIds.find((id) => workspace.topics.some((item) => item.id === id));
    return topic ? buildHash({ view: "discussion", topicId: topic, workflowId: r.id }) : undefined;
  }
  const linked = board?.rounds.filter((r) => !topicId || r.topicIds.includes(topicId)) ?? [];
  const round = linked.find((r) => r.id === selected) ?? linked[0];
  const available =
    board?.rounds.filter((r) => topicId && !r.topicIds.includes(topicId) && r.stage !== "closed") ?? [];
  const candidates = board?.candidates.filter((c) => !board.rounds.some((r) => r.candidateId === c.id)) ?? [];
  const topicTitle = topicId ? (workspace.topics.find((item) => item.id === topicId)?.title ?? "") : "";
  const activeTopicTab: "publish" | "product" =
    topicSubTab ?? (decisionId || focusId || linked.length > 0 ? "product" : "publish");
  const Container = topicId ? "section" : "main";
  return (
    <Container
      className={topicId ? "wf-topic" : "tasks-view wf-overview"}
      id={topicId ? undefined : "main-content"}
    >
      <header className="tasks-view-header">
        <h2>{t(topicId ? "议题工作流" : "产品工作流")}</h2>
        <div className="wf-actions">
          <button onClick={reload}>{t("刷新")}</button>
          {!topicId && (
            <a className="wf-button" href={buildHash({ view: "pipelines" })}>
              {t("素材流水线")}
            </a>
          )}
          {topicId && (
            <a className="wf-button" href={buildHash({ view: "workflows" })}>
              {t("工作流总览")}
            </a>
          )}
        </div>
      </header>
      {topicId && (
        <div className="wf-switch">
          <button
            type="button"
            aria-pressed={activeTopicTab === "publish"}
            onClick={() => setTopicSubTab("publish")}
          >
            {t("内容分发与图文")}
          </button>
          <button
            type="button"
            aria-pressed={activeTopicTab === "product"}
            onClick={() => setTopicSubTab("product")}
          >
            {t("产品版本与流水线")}
            {linked.length > 0 ? ` · ${linked.length}` : ""}
          </button>
        </div>
      )}
      {topicId && activeTopicTab === "publish" && (
        <PublishingWorkflowPanel topicId={topicId} topicTitle={topicTitle} />
      )}
      {(!topicId || activeTopicTab === "product") && error && (
        <p className="task-notice is-danger" role="alert">
          {t(error)}
        </p>
      )}
      {(!topicId || activeTopicTab === "product") && !board && !error && (
        <p role="status">{t("加载中…")}</p>
      )}
      {(!topicId || activeTopicTab === "product") && board && (
        <fieldset className="wf-content" disabled={busy}>
          {!topicId && (
            <div className="wf-switch">
              <button aria-pressed={!pool} onClick={() => setPool(false)}>
                {t("产品版本")} · {board.rounds.length}
              </button>
              <button aria-pressed={pool} onClick={() => setPool(true)}>
                {t("需求候选池")} · {candidates.length}
              </button>
            </div>
          )}
          {pool && !topicId ? (
            <section>
              <div className="wf-section-heading">
                <h3>{t("待立项候选")}</h3>
                <div className="wf-actions">
                  <button onClick={() => openCandidateForm("one")}>{t("添加需求")}</button>
                  <button onClick={() => openCandidateForm("many")}>{t("批量添加")}</button>
                </div>
              </div>
              {creating && (
                <form
                  className="wf-form"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    const source = field(data, "source");
                    const titles = [
                      ...new Set(
                        field(data, "title")
                          .split(/\r?\n/)
                          .map((s) => s.trim())
                          .filter(Boolean),
                      ),
                    ];
                    const command =
                      creating === "many"
                        ? {
                            type: "batch" as const,
                            source,
                            candidates: titles.map((title, i) => ({ id: candidateKey + "-" + i, title })),
                          }
                        : { type: "candidate" as const, id: candidateKey, title: field(data, "title"), source };
                    if (await apply(command)) setCreating(undefined);
                  }}
                >
                  <label>
                    {t(creating === "many" ? "输入一行一个候选" : "需求摘要")}
                    {creating === "many" ? (
                      <textarea required name="title" rows={5} />
                    ) : (
                      <input name="title" required maxLength={240} />
                    )}
                  </label>
                  <label>
                    {t("用户原话或假设来源")}
                    <input name="source" required maxLength={8000} />
                  </label>
                  <div className="wf-actions">
                    <button type="submit">{t("加入候选池")}</button>
                    <button type="button" onClick={() => setCreating(undefined)}>
                      {t("取消")}
                    </button>
                  </div>
                </form>
              )}
              {candidates.length === 0 && (
                <p className="wf-muted">{t("把用户原话或待验证的想法加入候选池。")}</p>
              )}
              {candidates.map((c) => {
                const source = board.rounds.find((r) => r.id === c.roundId);
                return (
                  <div key={c.id} className="wf-row">
                    <div>
                      <strong>{c.title}</strong>
                      <small>{c.source}</small>
                      {source && (
                        <a href={href(source)}>
                          {t("来源活动")} · {source.product} {source.edition}
                        </a>
                      )}
                    </div>
                    <button onClick={() => setStart(c)}>{t("立项")}</button>
                  </div>
                );
              })}
            </section>
          ) : (
            <>
              {!topicId && (
                <WorkAttentionView
                  embedded
                  revision={workspace}
                  executionRevision={attentionRevision}
                  topicId={workspace.topics[0]?.id}
                  onOpenTopic={(id) => {
                    window.location.hash = buildHash({ view: "discussion", topicId: id });
                  }}
                />
              )}
              {!topicId && (
                <div className="wf-section-heading">
                  <h3>{t("产品与下一步")}</h3>
                  <button className="primary-button" onClick={() => setStart(true)}>
                    {t("新建产品版本")}
                  </button>
                </div>
              )}
              {!topicId && !linked.length && (
                <p className="wf-muted">{t("从需求候选立项，或给现有议题创建第一个产品版本。")}</p>
              )}
              {!topicId &&
                linked.map((r) => (
                  <a className="wf-row" key={r.id} href={href(r)}>
                    <div>
                      <strong>
                        {r.product} · {r.edition}
                      </strong>
                      <small>
                        {r.question} · {r.owner}
                      </small>
                    </div>
                    <span className="wf-stage">{t(stageLabels[r.stage])}</span>
                    <span>{t(nextLabels[r.stage])} →</span>
                  </a>
                ))}
              {topicId && (
                <div className="wf-actions">
                  {linked.length > 1 && (
                    <select
                      aria-label={t("产品版本")}
                      value={round?.id}
                      onChange={(e) => setSelected(e.target.value)}
                    >
                      {linked.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.product} · {r.edition}
                        </option>
                      ))}
                    </select>
                  )}
                  <button onClick={() => setStart(true)}>{t("新建产品版本")}</button>
                  {available.length > 0 && (
                    <>
                      <select aria-label={t("现有版本")} value={link} onChange={(e) => setLink(e.target.value)}>
                        <option value="">{t("选择现有版本")}</option>
                        {available.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.product} · {r.edition}
                          </option>
                        ))}
                      </select>
                      <button
                        disabled={!link}
                        onClick={async () => {
                          const target = available.find((r) => r.id === link);
                          if (
                            target &&
                            (await apply({
                              type: "topic",
                              roundId: target.id,
                              expectedVersion: target.version,
                              topicId,
                            }))
                          ) {
                            setSelected(target.id);
                            setLink("");
                          }
                        }}
                      >
                        {t("关联本议题")}
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
          {start && (
            <section>
              <h3>{t("新建产品版本")}</h3>
              <WorkflowStartForm
                key={typeof start === "object" ? start.id : "new"}
                board={board}
                topicId={topicId}
                decisionId={decisionId}
                candidate={typeof start === "object" ? start : undefined}
                apply={apply}
                onCancel={() => setStart(false)}
                onDone={(id) => {
                  setStart(false);
                  setPool(false);
                  setSelected(id);
                }}
              />
            </section>
          )}
          {topicId && (
            <WorkflowPipelinePanel
              revision={workspace}
              items={board.choices.filter(
                (c) =>
                  c.kind === "pipeline" &&
                  (c.topicId === topicId ||
                    round?.entries.some((e) => e.kind === "pipeline" && e.reference === c.id)),
              )}
            />
          )}
          {round && (topicId || round.id === (selected || focusId)) && (
            <WorkflowRoundView
              key={round.id}
              round={round}
              board={board}
              apply={apply}
              onTasks={onTasks}
              agents={agents}
              onRefresh={reload}
            />
          )}
          {topicId && !round && !start && <p className="wf-muted">{t("此议题尚未关联产品版本。")}</p>}
          {!topicId && !pool && board.rounds.some((r) => r.entries.some((e) => e.kind === "metrics")) && (
            <details>
              <summary>{t("产品指标快照")}</summary>
              {board.rounds.flatMap((r) =>
                r.entries
                  .filter((e) => e.kind === "metrics" && e.metric)
                  .map((e) => (
                    <div key={e.id} className="wf-row">
                      <div>
                        <strong>
                          {r.product} · {t(metricLabels[e.metric!])} ·{" "}
                          {e.amount ? e.amount + " " + e.currency : e.value}
                        </strong>
                        <small>
                          {e.date} · {e.evidence}
                        </small>
                      </div>
                    </div>
                  )),
              )}
            </details>
          )}
        </fieldset>
      )}
    </Container>
  );
}
