/**
 * @input  依赖：界面语言、Council/Orchestration/任务/流水线/资产 Repository 工厂、hash 路由、主题/toast/桌面设置/内容/编排/议题写操作控制器、
 *         features/tasks 与 features/pipelines 的列表 hook、图标栏/会话列表/对话框/状态栏组件与 WorkspaceMain 视图分发
 * @output 导出：App 根组件（壳）
 * @pos    只做装配：创建仓储、串起各控制器、处理桌面首次设置/致命错误/加载中三种前置态，并把路由交给 hash；
 *         V2 壳为「图标栏 + 会话列表 + 主区（讨论 + 可收起的上下文栏）」，会话列表同时露出任务与流水线，
 *         任务/流水线新建对话框在壳层渲染以便从编辑器一键切换并带入草稿；讨论消息派活卡的「按此起流水线」
 *         在壳层调流水线仓储并跳到新流水线；
 *         架构档案时间线点击某条 ADR 时通过 decisionFocus 通知决策记录视图定位；
 *         ModelRouterDialog 同时接收可用 Agent 供多模态设置选择润色执行者；Composer 的 @claude/@codex 召唤语法糖由 use-topic-actions 的 publish 承接
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { AgentPortraitProvider } from "../components/AgentPortrait";
import { ConversationList } from "../components/ConversationList";
import { RightSideDock } from "../components/RightSideDock";
import { RightDockContext, type RightDockBrowserTarget, type RightDockTab } from "../contexts/RightDockContext";
import { InspectorPanel } from "../features/discussion/InspectorPanel";
import { useInspectorSections } from "../hooks/useInspectorSections";
import { CreateTopicDialog } from "../features/discussion/CreateTopicDialog";
import type { DecisionRecordFocusRequest } from "../features/decisions/DecisionRecordsView";
import { DesktopSetup } from "../components/DesktopSetup";
import { ProjectFilesProvider } from "../components/files/ProjectFilesProvider";
import { ManualDecisionDialog } from "../features/discussion/ManualDecisionDialog";
import { ModelRouterDialog } from "../components/ModelRouterDialog";
import { NavRail } from "../components/NavRail";
import { PreferencesDialog } from "../components/PreferencesDialog";
import { StatusBar } from "../components/StatusBar";
import { createAssetRepository } from "../data/assets/create-asset-repository";
import { createOrchestrationRepository } from "../data/create-orchestration-repository";
import { createCouncilRepository } from "../data/create-repository";
import { isNativeCouncilRepository } from "../data/native-repository";
import { createPipelineRepository } from "../data/pipelines/create-pipeline-repository";
import { filterTopics } from "../data/selectors";
import { createTaskRepository } from "../data/tasks/create-task-repository";
import { PipelineCreateDialog } from "../features/pipelines/PipelineCreateDialog";
import { usePipelines } from "../features/pipelines/use-pipelines";
import { TaskCreateDialog } from "../features/tasks/TaskCreateDialog";
import { useTasks } from "../features/tasks/use-tasks";
import { ExecutionRepositoryContext } from "../hooks/useExecutionRepository";
import { useI18n } from "../i18n/I18nProvider";
import { FatalState, LoadingState, RecoverableError } from "./app-states";
import { useDesktopSettings } from "./use-desktop-settings";
import { useOrchestrationState } from "./use-orchestration-state";
import { useThemePreference } from "./use-theme-preference";
import { useToast } from "./use-toast";
import { useTopicActions } from "./use-topic-actions";
import { useTopicRouteSync } from "./use-topic-route-sync";
import { useWorkspaceContent } from "./use-workspace-content";
import { useWorkspaceRoute } from "./use-workspace-route";
import { WorkspaceMain } from "./WorkspaceMain";

/** 编辑器草稿转成任务标题：只取第一行并截到标题上限，正文留给用户在对话框里补。 */
function draftTitle(draft: string | null): string | undefined {
  if (draft === null) {
    return undefined;
  }
  return draft.split(/\r?\n/, 1)[0]?.trim().slice(0, 200) ?? "";
}

export default function App() {
  const { t } = useI18n();
  const repository = useMemo(() => createCouncilRepository(), []);
  const orchestrationRepository = useMemo(() => createOrchestrationRepository(), []);
  const taskRepository = useMemo(() => createTaskRepository(), []);
  const pipelineRepository = useMemo(() => createPipelineRepository(), []);
  const assetRepository = useMemo(() => createAssetRepository(), []);
  const nativeRepository = isNativeCouncilRepository(repository) ? repository : undefined;
  const { route, navigate } = useWorkspaceRoute();
  const { themePreference, setThemePreference } = useThemePreference();
  const [toastMessage, setToastMessage] = useToast();
  // content 在下一行才声明；回调只在桌面切换项目成功后的事件里调用，届时已初始化
  const desktop = useDesktopSettings(nativeRepository, () => content.resetWorkspace());
  const content = useWorkspaceContent({ repository, nativeRepository, desktop, setToastMessage });
  const orch = useOrchestrationState(orchestrationRepository, content.activeTopicId, setToastMessage);
  const topicActions = useTopicActions({
    repository, orchestrationRepository, content, orchestrationState: orch, setToastMessage,
  });
  const { openTopic } = useTopicRouteSync({
    route, navigate, workspace: content.workspace,
    activeTopicId: content.activeTopicId, selectTopic: content.selectTopic,
  });
  // 会话列表里的任务/流水线行：工作区快照或编排 revision 变化即重读，失败只是不显示，不打断主流程
  const executionRevision = orch.orchestration?.revision;
  const taskStream = useTasks(taskRepository, {}, content.workspace, executionRevision);
  const pipelineStream = usePipelines(pipelineRepository, content.workspace, executionRevision);
  const dispatchedPipelinesByMessage = useMemo(() => {
    const map = new Map<string, (typeof pipelineStream.pipelines)[number]>();
    for (const item of pipelineStream.pipelines) {
      if (item.sourceMessageId && !item.cancelled && !map.has(item.sourceMessageId)) {
        map.set(item.sourceMessageId, item);
      }
    }
    return map;
  }, [pipelineStream.pipelines]);
  const [searchQuery, setSearchQuery] = useState("");
  const [decisionFocus, setDecisionFocus] = useState<DecisionRecordFocusRequest | null>(null);
  /*
   * 右栏「查看全文」→ 主列「决策」tab。递增 nonce 而不是布尔量：同一议题里反复点也要
   * 每次都生效，而 undefined 表示"从未请求过"，开局不会抢走讨论 tab。
   */
  const [topicDecisionFocusNonce, setTopicDecisionFocusNonce] = useState<number | undefined>(undefined);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [isManualDecisionOpen, setIsManualDecisionOpen] = useState(false);
  const [isTopicsOpen, setIsTopicsOpen] = useState(false);
  const [isInspectorOpen, setIsInspectorOpen] = useState(false);
  const inspectorSections = useInspectorSections();
  const [isModelRouterOpen, setIsModelRouterOpen] = useState(false);
  const [isPreferencesOpen, setIsPreferencesOpen] = useState(false);
  const [rightDockOpen, setRightDockOpen] = useState(false);
  const [rightDockTab, setRightDockTab] = useState<RightDockTab>("browser");
  const [rightDockPlatform, setRightDockPlatform] = useState("weixin-channels");
  const [rightDockUrl, setRightDockUrl] = useState("https://channels.weixin.qq.com/platform/post/create");
  const [rightDockNavNonce, setRightDockNavNonce] = useState(0);
  const [rightDockSuspendCount, setRightDockSuspendCount] = useState(0);

  const openRightDockBrowser = useCallback((target: RightDockBrowserTarget) => {
    setRightDockPlatform(target.platformId);
    setRightDockUrl(target.url);
    if (target.navigate !== false) {
      setRightDockNavNonce((n) => n + 1);
    }
    setRightDockTab("browser");
    setRightDockOpen(true);
  }, []);

  const suspendEmbeddedBrowser = useCallback(() => {
    setRightDockSuspendCount((n) => n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setRightDockSuspendCount((n) => Math.max(0, n - 1));
    };
  }, []);

  const toggleRightDock = useCallback((preferredTab?: RightDockTab) => {
    setRightDockOpen((prev) => {
      const next = !prev;
      if (next && preferredTab) {
        setRightDockTab(preferredTab);
      }
      return next;
    });
  }, []);

  // ⌘B / Ctrl+B 快速展开或收缩右侧边栏（内置浏览器、议题上下文与快捷设置）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setRightDockOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const rightDockContextValue = useMemo(
    () => ({
      isOpen: rightDockOpen,
      activeTab: rightDockTab,
      openBrowser: openRightDockBrowser,
      openContext: () => {
        setRightDockTab("context");
        setRightDockOpen(true);
      },
      openSettings: () => {
        setRightDockTab("settings");
        setRightDockOpen(true);
      },
      toggleDock: toggleRightDock,
      closeDock: () => setRightDockOpen(false),
      suspendEmbeddedBrowser,
    }),
    [rightDockOpen, rightDockTab, openRightDockBrowser, toggleRightDock, suspendEmbeddedBrowser],
  );
  // null = 对话框关闭；字符串 = 从编辑器带来的草稿（可为空串）
  const [taskDraft, setTaskDraft] = useState<string | null>(null);
  const [pipelineDraft, setPipelineDraft] = useState<string | null>(null);
  const { workspace, selectedTopic } = content;
  const desktopSettings = desktop.settings;
  const chooseLogs = () => desktop.choose("logs");
  const chooseProject = () => desktop.choose("project");

  if (nativeRepository && !desktop.loaded) {
    return <LoadingState />;
  }
  if (!desktop.ready) {
    return (
      <DesktopSetup hasLogLibrary={Boolean(desktopSettings?.logLibrary)}
        hasProject={Boolean(desktopSettings?.currentProjectPath)} busyAction={desktop.busyAction}
        errorMessage={desktop.errorMessage} onChooseLogLibrary={chooseLogs} onChooseProject={chooseProject} />
    );
  }
  if (content.errorMessage && !workspace) {
    return (
      <FatalState message={desktop.errorMessage ?? content.errorMessage} onRetry={content.retryLoad}
        busyAction={desktop.busyAction} onChooseLogLibrary={nativeRepository ? chooseLogs : undefined}
        onChooseProject={nativeRepository ? chooseProject : undefined} />
    );
  }
  if (!workspace) {
    return <LoadingState />;
  }

  const visibleTopics = filterTopics(workspace.topics, searchQuery);
  const delegationAgents = orch.orchestration?.capabilities?.adapters ?? [];
  const recoverableErrorMessage =
    orch.capabilitiesErrorMessage ?? orch.runsErrorMessage ?? content.errorMessage;

  // 讨论消息派活卡：服务端从已存消息重解析并起流水线；同一条消息已起过时返回那条，一样跳过去
  async function handleDispatchPipeline(topicId: string, messageId: string): Promise<void> {
    const result = await pipelineRepository.dispatchPipeline(topicId, messageId);
    pipelineStream.reload();
    setToastMessage(result.created ? t("已按派活方案起流水线，开始生图") : t("这条消息已经起过流水线"));
    navigate({ view: "pipelines", pipelineId: result.pipeline.task.id });
  }

  function handleRetryError(): void {
    if (orch.capabilitiesErrorMessage) {
      orch.retryCapabilities();
    } else if (orch.runsErrorMessage) {
      orch.retryRuns();
    } else {
      content.retrySync();
    }
  }

  /**
   * 架构档案时间线的已决策条目（含"已被 ADR-xxx 取代"徽章）跳转到决策记录视图并定位到
   * 对应条目；nonce 递增而不是只传 topicId，保证重复点击同一条 ADR 也能重新触发定位
   * （DecisionRecordsView 的 focusRequest 依赖对象引用变化，不比较 topicId 是否相同）。
   */
  function handleOpenDecisionRecord(topicId: string): void {
    navigate({ view: "decisions" });
    setDecisionFocus((current) => ({ topicId, nonce: (current?.nonce ?? 0) + 1 }));
  }

  // 桌面端上下文统一收拢进全局右侧边栏，主列始终独占 workspace-grid
  const showsSingleColumn = true;

  const anyShellModalOpen =
    isCreateDialogOpen ||
    isManualDecisionOpen ||
    isModelRouterOpen ||
    isPreferencesOpen ||
    taskDraft !== null ||
    pipelineDraft !== null;

  const rightDockContextPanel = selectedTopic ? (
    <InspectorPanel
      embedded
      topic={selectedTopic}
      participants={content.participants}
      isRecordingManualDecision={content.isRecordingManualDecision}
      isOpen
      onRecordManualDecision={() => setIsManualDecisionOpen(true)}
      onOpenDecision={() => setTopicDecisionFocusNonce((current) => (current ?? 0) + 1)}
      onClose={() => setRightDockOpen(false)}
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
  ) : undefined;

  return (
    <RightDockContext.Provider value={rightDockContextValue}>
    <AgentPortraitProvider entries={orch.orchestration?.capabilities?.agentAvatars}>
    <ExecutionRepositoryContext.Provider value={orchestrationRepository}>
    <ProjectFilesProvider projectKey={`${desktopSettings?.logLibrary ?? ""}:${desktopSettings?.currentProjectPath ?? workspace.project.id}`}>
    <div className={`app-shell ${rightDockOpen ? "has-right-dock" : ""}`}>
      <NavRail activeView={route.view} activeTopicId={content.activeTopicId || undefined}
        activeAgentCount={orch.orchestration?.activity?.activeAgents}
        attentionCount={orch.orchestration?.activity?.attention}
        onNavigate={navigate} onOpenTopics={() => setIsTopicsOpen(true)}
        onOpenPreferences={() => setIsPreferencesOpen(true)}
        onOpenSettings={() => setIsModelRouterOpen(true)}
        isRightDockOpen={rightDockOpen}
        onToggleRightDock={() => toggleRightDock()} />
      <ConversationList key={desktopSettings?.currentProjectPath ?? workspace.project.id} repository={repository} notify={setToastMessage} project={workspace.project} topics={visibleTopics} activity={orch.orchestration?.activity} tasks={taskStream.tasks} latestDelegations={taskStream.latestDelegations}
        pipelines={pipelineStream.pipelines} route={route} selectedTopicId={selectedTopic?.id ?? ""}
        isOpen={isTopicsOpen} searchQuery={searchQuery} desktopSettings={desktopSettings ?? undefined}
        onSearchChange={setSearchQuery} onNavigate={navigate} onSelectTopic={openTopic}
        onCreateTopic={() => setIsCreateDialogOpen(true)} onClose={() => setIsTopicsOpen(false)}
        onChooseProject={chooseProject} onChooseLogLibrary={chooseLogs}
        onSelectRecentProject={desktop.selectRecentProject} />
      <div className={`workspace-grid ${showsSingleColumn ? "workspace-grid-full" : ""}`}>
        <WorkspaceMain route={route} workspace={workspace} repository={repository}
          projectPath={desktopSettings?.currentProjectPath ?? undefined} content={content}
          orchestrationState={orch} topicActions={topicActions} decisionFocus={decisionFocus}
          topicDecisionFocusNonce={topicDecisionFocusNonce} isInspectorOpen={isInspectorOpen}
          isContextCollapsed={!rightDockOpen}
          onOpenTopic={openTopic} onOpenDecisionRecord={handleOpenDecisionRecord}
          onCreateTopic={() => setIsCreateDialogOpen(true)}
          onOpenManualDecision={() => setIsManualDecisionOpen(true)}
          onFocusTopicDecision={() => setTopicDecisionFocusNonce((current) => (current ?? 0) + 1)}
          onOpenInspector={() => setIsInspectorOpen(true)}
          onToggleContext={() => toggleRightDock()}
          onCloseInspector={() => setIsInspectorOpen(false)}
          onOpenTaskCreate={setTaskDraft} onOpenPipelineCreate={setPipelineDraft}
          onDispatchPipeline={handleDispatchPipeline}
          dispatchedPipelinesByMessage={dispatchedPipelinesByMessage}
          onOpenPipeline={(pipelineId) => navigate({ view: "pipelines", pipelineId })} />
      </div>
      <RightSideDock
        isOpen={rightDockOpen}
        activeTab={rightDockTab}
        platformId={rightDockPlatform}
        url={rightDockUrl}
        navNonce={rightDockNavNonce}
        suspended={anyShellModalOpen || rightDockSuspendCount > 0}
        agents={delegationAgents}
        themePreference={themePreference}
        contextContent={rightDockContextPanel}
        onThemeChange={setThemePreference}
        onSelectTab={setRightDockTab}
        onSelectPlatform={(pid, nextUrl, shouldNav) =>
          openRightDockBrowser({ platformId: pid, url: nextUrl, navigate: shouldNav })
        }
        onClose={() => setRightDockOpen(false)}
        onOpenModelRouter={() => setIsModelRouterOpen(true)}
        onOpenPreferences={() => setIsPreferencesOpen(true)}
      />
      {(isTopicsOpen || isInspectorOpen) ? (
        <button className="panel-scrim" type="button" aria-label={t("关闭侧边面板")}
          onClick={() => { setIsTopicsOpen(false); setIsInspectorOpen(false); }} />
      ) : null}
      <CreateTopicDialog isOpen={isCreateDialogOpen} isCreating={content.isCreating}
        onClose={() => setIsCreateDialogOpen(false)}
        onCreate={(input, targetProjectPath) =>
          content.createTopic(input, targetProjectPath, () => setIsCreateDialogOpen(false))}
        desktopSettings={desktopSettings ?? undefined} isBrowsingProject={desktop.busyAction === "project"}
        onBrowseProject={nativeRepository ? () => desktop.choose("project", { keepWorkspace: true }) : undefined} />
      <ManualDecisionDialog isOpen={isManualDecisionOpen} isRecording={content.isRecordingManualDecision}
        topicTitle={selectedTopic?.title ?? ""}
        onClose={() => { if (!content.isRecordingManualDecision) setIsManualDecisionOpen(false); }}
        onRecord={content.recordManualDecision} />
      {/* 任务/流水线视图各自也挂着同名对话框；壳层这份只在有草稿时挂载，避免关闭态的 <dialog> 重复留在 DOM 里 */}
      {taskDraft !== null ? (
        <TaskCreateDialog isOpen repository={taskRepository}
          initialTitle={draftTitle(taskDraft)} onClose={() => setTaskDraft(null)}
          onCreated={(task) => { setTaskDraft(null); navigate({ view: "tasks", taskId: task.id }); }} />
      ) : null}
      {pipelineDraft !== null ? (
        <PipelineCreateDialog isOpen repository={pipelineRepository}
          assetRepository={assetRepository} agents={delegationAgents}
          initialGoal={pipelineDraft} onClose={() => setPipelineDraft(null)}
          onCreated={(detail) => {
            setPipelineDraft(null);
            navigate({ view: "pipelines", pipelineId: detail.task.id });
          }} />
      ) : null}
      <PreferencesDialog isOpen={isPreferencesOpen} themePreference={themePreference}
        onThemeChange={setThemePreference} onClose={() => setIsPreferencesOpen(false)} />
      <ModelRouterDialog isOpen={isModelRouterOpen} repository={orchestrationRepository}
        agents={delegationAgents}
        onClose={() => setIsModelRouterOpen(false)} onChanged={orch.reloadCapabilities} />
      {recoverableErrorMessage ? (
        <RecoverableError message={recoverableErrorMessage} onRetry={handleRetryError}
          onClose={() => { content.setErrorMessage(null); orch.clearErrors(); }} />
      ) : null}
      {toastMessage ? <div className="toast" role="status">{toastMessage}</div> : null}
      <StatusBar sync={workspace.sync} onRetrySync={content.retrySync}
        activeAgents={orch.orchestration?.activity?.activeAgents} />
    </div>
    </ProjectFilesProvider>
    </ExecutionRepositoryContext.Provider>
    </AgentPortraitProvider>
    </RightDockContext.Provider>
  );
}
