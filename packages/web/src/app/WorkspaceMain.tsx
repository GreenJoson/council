/**
 * @input  依赖：界面语言、当前 WorkspaceRoute、内容/编排/议题写操作控制器、各工作区视图组件与 features/tasks 的 TasksView、
 *         features/assets 的 AssetsView、features/pipelines 的 PipelinesView
 * @output 导出：WorkspaceMain —— 会话列表右侧的主区域，按路由渲染待处理/架构档案/决策记录/任务（列表或详情，传入内容与编排 revision）/资产库（网格或详情，传入内容 revision）/流水线（列表或详情，传入内容与编排 revision）/
 *         议题讨论（含右栏「上下文」检查器：桌面端可由讨论头部收起，收起后不渲染；≤1260px 由讨论头部按钮作为抽屉打开；
 *         约束/证据/备选区块的展开状态由 hooks/useInspectorSections 持有并透传）或空工作区；
 *         向资产库、产品工作流与讨论决策视觉化入口透传当前可用 Agent；讨论头部与编辑器的派任务/起流水线入口只回调草稿，由 App 壳打开对话框
 * @pos    App 壳的视图分发层，只做路由 → 组件与 props 接线，不持有业务状态
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { Plus } from "lucide-react";
import { ArchitectureView } from "../features/architecture/ArchitectureView";
import { DecisionRecordsView, type DecisionRecordFocusRequest } from "../features/decisions/DecisionRecordsView";
import { DiscussionPanel } from "../features/discussion/DiscussionPanel";
import { InspectorPanel } from "../features/discussion/InspectorPanel";
import { WorkAttentionView } from "../components/WorkAttentionView";
import { AssetsView } from "../features/assets/AssetsView";
import { ProductWorkflowView } from "../features/workflows/ProductWorkflowView";
import { PipelinesView } from "../features/pipelines/PipelinesView";
import { TasksView } from "../features/tasks/TasksView";
import type { CouncilRepository } from "../data/repository";
import { useInspectorSections } from "../hooks/useInspectorSections";
import { useI18n } from "../i18n/I18nProvider";
import type { WorkspaceSnapshot } from "../types/council";
import type { PipelineSummary } from "../types/pipelines";
import type { WorkspaceRoute } from "./routes";
import type { OrchestrationStateController } from "./use-orchestration-state";
import type { TopicActionsController } from "./use-topic-actions";
import type { WorkspaceContentController } from "./use-workspace-content";

export interface WorkspaceMainProps {
  route: WorkspaceRoute;
  workspace: WorkspaceSnapshot;
  repository: CouncilRepository;
  projectPath: string | undefined;
  content: WorkspaceContentController;
  orchestrationState: OrchestrationStateController;
  topicActions: TopicActionsController;
  decisionFocus: DecisionRecordFocusRequest | null;
  topicDecisionFocusNonce: number | undefined;
  isInspectorOpen: boolean;
  isContextCollapsed: boolean;
  onOpenTopic: (topicId: string) => void;
  onOpenDecisionRecord: (topicId: string) => void;
  onCreateTopic: () => void;
  onOpenManualDecision: () => void;
  onFocusTopicDecision: () => void;
  onOpenInspector: () => void;
  onToggleContext: () => void;
  onCloseInspector: () => void;
  onOpenTaskCreate: (draft: string) => void;
  onOpenPipelineCreate: (draft: string) => void;
  onDispatchPipeline: (topicId: string, messageId: string) => Promise<void>;
  dispatchedPipelinesByMessage?: ReadonlyMap<string, PipelineSummary>;
  onOpenPipeline?: (pipelineId: string) => void;
}

export function WorkspaceMain({
  route,
  workspace,
  repository,
  projectPath,
  content,
  orchestrationState: orch,
  topicActions: actions,
  decisionFocus,
  topicDecisionFocusNonce,
  isInspectorOpen,
  isContextCollapsed,
  onOpenTopic,
  onOpenDecisionRecord,
  onCreateTopic,
  onOpenManualDecision,
  onFocusTopicDecision,
  onOpenInspector,
  onToggleContext,
  onCloseInspector,
  onOpenTaskCreate,
  onOpenPipelineCreate,
  onDispatchPipeline,
  dispatchedPipelinesByMessage,
  onOpenPipeline,
}: WorkspaceMainProps) {
  const { t } = useI18n();
  const inspectorSections = useInspectorSections();
  const { participants, selectedTopic } = content;
  const loadDetail = (topicId: string) => repository.loadTopicDetail(topicId);

  switch (route.view) {
    case "attention":
      return (
        <WorkAttentionView key={workspace.project.id} topicId={workspace.topics[0]?.id}
          revision={workspace} executionRevision={orch.orchestration?.revision}
          onOpenTopic={onOpenTopic} />
      );
    case "architecture":
      return (
        <ArchitectureView
          projectName={workspace.project.name}
          projectPath={projectPath}
          topics={workspace.topics}
          participants={participants}
          onLoadDetail={loadDetail}
          onOpenTopic={onOpenTopic}
          onOpenDecisionRecord={onOpenDecisionRecord}
          onCreateTopic={onCreateTopic}
        />
      );
    case "decisions":
      return (
        <DecisionRecordsView
          topics={workspace.topics}
          participants={participants}
          onLoadDetail={loadDetail}
          onOpenTopic={onOpenTopic}
          focusRequest={decisionFocus}
        />
      );
    case "tasks":
      return (
        <TasksView key={workspace.project.id} taskId={route.taskId}
          revision={workspace} executionRevision={orch.orchestration?.revision}
          delegationAgents={orch.orchestration?.capabilities?.adapters ?? []}
          onOpenTopic={onOpenTopic} />
      );
    case "assets":
      return <AssetsView key={workspace.project.id} assetId={route.assetId} revision={workspace}
        agents={orch.orchestration?.capabilities?.adapters ?? []} />;
    case "workflows":
      return <ProductWorkflowView key={JSON.stringify([projectPath ?? workspace.project.id, route.workflowId])} focusId={route.workflowId} workspace={workspace} projectPath={projectPath} attentionRevision={orch.orchestration?.revision} agents={orch.orchestration?.capabilities?.adapters ?? []}/>;
    case "pipelines":
      return (
        <PipelinesView key={workspace.project.id} pipelineId={route.pipelineId}
          revision={workspace} executionRevision={orch.orchestration?.revision}
          delegationAgents={orch.orchestration?.capabilities?.adapters ?? []} />
      );
    case "discussion":
      break;
  }

  if (!selectedTopic) {
    return (
      <main className="empty-workspace" id="main-content">
        <h1>{t("这个工作区还没有议题")}</h1>
        <p>{t("创建第一个架构议题，Agent 的回复将写回同一条共享时间线。")}</p>
        <button className="primary-button" type="button" onClick={onCreateTopic}>
          <Plus size={17} />
          {t("创建议题")}
        </button>
      </main>
    );
  }

  return (
    <>
      <DiscussionPanel
        linkedDecisionId={route.topicId===selectedTopic.id ? route.decisionId : undefined}
        workflowContext={{workspace,projectPath,focusId:route.topicId === selectedTopic.id ? route.workflowId : undefined}}
        projectName={workspace.project.name}
        topic={selectedTopic}
        participants={participants}
        sync={workspace.sync}
        isPublishing={actions.isPublishing}
        onPublish={actions.publish}
        orchestration={orch.orchestration}
        orchestrationBusyAction={orch.busyAction}
        workItemBusyAction={actions.workItemBusyAction}
        onGenerateWorkItems={actions.generateWorkItems}
        onAddWorkItem={actions.addWorkItem}
        onUpdateWorkItem={actions.updateWorkItem}
        onClaimWorkItem={actions.claimWorkItem}
        delegationAgents={orch.orchestration?.capabilities?.adapters ?? []}
        delegations={orch.workItemDelegations.delegations}
        delegationBusyAction={orch.workItemDelegations.busyAction}
        onDelegateWorkItems={actions.delegateWorkItems}
        isAccepting={content.isAccepting}
        onAccept={content.acceptDecisions}
        isRecordingManualDecision={content.isRecordingManualDecision}
        onRecordManualDecision={onOpenManualDecision}
        isClosingTopic={content.isClosingTopic}
        onCloseTopic={() => void content.closeTopic()}
        decisionFocusNonce={topicDecisionFocusNonce}
        isContextCollapsed={isContextCollapsed}
        onOpenInspector={onOpenInspector}
        onToggleContext={onToggleContext}
        onOpenTaskCreate={onOpenTaskCreate}
        onOpenPipelineCreate={onOpenPipelineCreate}
        onDispatchPipeline={onDispatchPipeline}
        dispatchedPipelinesByMessage={dispatchedPipelinesByMessage}
        onOpenPipeline={onOpenPipeline}
        onUpdateMember={orch.updateDiscussionMember}
      />
      {/* 桌面端上下文统一收拢进全局右侧边栏（RightSideDock），此处仅保留窄屏抽屉兜底 */}
      {isInspectorOpen ? (
      <InspectorPanel
        topic={selectedTopic}
        participants={participants}
        isRecordingManualDecision={content.isRecordingManualDecision}
        isOpen={isInspectorOpen}
        onRecordManualDecision={onOpenManualDecision}
        onOpenDecision={onFocusTopicDecision}
        onClose={onCloseInspector}
        orchestration={orch.orchestration}
        orchestrationBusyAction={orch.busyAction}
        onUpdateMember={orch.updateDiscussionMember}
        onStartCycle={orch.startCycle}
        onAnswerCycleQuestion={orch.answerCycleQuestion}
        onSubmitFixes={orch.submitFixes}
        onAbandonCycle={orch.abandonCycle}
        onStartRun={(runId) => orch.runAction("start", runId)}
        onApproveRun={orch.approveRun}
        onCancelRun={(runId) => orch.runAction("cancel", runId)}
        onRecoverRun={(runId) => orch.runAction("recover", runId)}
        onCloseRuntimeBinding={(bindingId) => orch.runtimeBindingAction("close", bindingId)}
        onReopenRuntimeBinding={(bindingId) => orch.runtimeBindingAction("reopen", bindingId)}
        expandedSections={inspectorSections.expandedSections}
        onToggleSection={inspectorSections.onToggleSection}
      />
      ) : null}
    </>
  );
}
