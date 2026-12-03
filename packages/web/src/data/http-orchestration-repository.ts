/**
 * @input  依赖：Council orchestration REST/SSE、Agent 增量草稿、状态 revision 与严格解析器
 * @output 导出：HttpOrchestrationRepository 运行、按 decisionId 生成 AI 实施计划、持久会话、显式权限委派恢复、审计/待处理、客户端接入与临时草稿仓储
 * @pos    revision 变化时校准运行/会话列表，并把 agent.output 直接归入对应议题
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { type WorkAttention, parseWorkAttention } from "./work-attention";
import { type RuntimeAuditPage, type RuntimeAuditQuery, parseRuntimeAuditPage } from "./runtime-audit";

import type {
  AnswerCycleQuestionInput,
  SubmitFixesInput,
  ApproveOrchestrationRunInput,
  CreateOrchestrationRunInput,
  GenerateWorkItemsInput,
  GenerateWorkItemsResult,
  CycleMetrics,
  DiscussionCycleView,
  OrchestrationRun,
  OrchestrationSnapshot,
  ProjectActivity,
  OrchestrationAgentOutput,
  RuntimeBinding,
  StartCycleInput,
  StartWorkItemDelegationBatchInput,
  StartWorkItemDelegationInput,
  WorkItemDelegation,
} from "../types/orchestration";
import type {
  AgentConnectionTest,
  ProviderModels,
  AgentDefinition,
  CreateAgentInput,
  CreateProviderInput,
  ModelRouterSnapshot,
  ProviderProfile,
  UpdateAgentInput,
  UpdateProviderInput,
} from "../types/model-router";
import { createApiUrl, jsonRequest, requestApiData, type Fetcher } from "./http-client";
import type { EventStream, EventStreamFactory } from "./http-repository";
import { parseCouncilChangedRevision } from "./http-repository";
import {
  parseCycleMetrics,
  parseProjectActivity,
  parseDiscussionCycleView,
  parseOrchestrationCapabilities,
  parseOrchestrationApprovalResult,
  parseOrchestrationRun,
  parseOrchestrationRunPage,
  parseAgentOutputEvent,
  parseRuntimeBinding,
  parseRuntimeBindings,
  parseWorkItemDelegation,
  parseWorkItemDelegations,
} from "./orchestration-api";
import { parseApiWorkItems } from "./api-types";
import {
  parseAgentConnectionTest,
  parseProviderModels,
  parseAgentDefinition,
  parseModelRouterSnapshot,
  parseProviderProfile,
} from "./model-router-api";
import type {
  OrchestrationListener,
  OrchestrationRepository,
} from "./orchestration-repository";
import { parseCouncilStatusRevisions } from "./status-revisions";
import {
  parseClientConfigList,
  parseClientConfigStatus,
  type ClientConfigClient,
  type ClientConfigStatus,
} from "./client-config-api";

export interface HttpOrchestrationRepositoryOptions {
  baseUrl: string;
  fetcher?: Fetcher;
  eventStreamFactory?: EventStreamFactory;
  runPageSize: number;
  eventRefreshMaxAttempts: number;
  eventRefreshRetryDelayMs: number;
  eventRecoveryDelayMs: number;
}

function browserEventStreamFactory(url: string): EventStream {
  return new EventSource(url);
}

function sameActivity(left: ProjectActivity, right: ProjectActivity | undefined): boolean {
  return right !== undefined
    && left.activeAgents === right.activeAgents
    && left.attention === right.attention;
}

function cloneSnapshot(snapshot: OrchestrationSnapshot): OrchestrationSnapshot {
  return structuredClone(snapshot);
}

export class HttpOrchestrationRepository implements OrchestrationRepository {
  readonly #baseUrl: string;
  readonly #fetcher: Fetcher;
  readonly #eventStreamFactory: EventStreamFactory;
  readonly #runPageSize: number;
  readonly #eventRefreshMaxAttempts: number;
  readonly #eventRefreshRetryDelayMs: number;
  readonly #eventRecoveryDelayMs: number;
  readonly #listeners = new Set<OrchestrationListener>();
  #snapshot: OrchestrationSnapshot = {
    runs: [],
    sync: { status: "syncing", label: "正在读取自动轮次能力…" },
  };
  #eventStream: EventStream | undefined;
  #eventGeneration = 0;
  #selectionGeneration = 0;
  #selectionPromise: Promise<OrchestrationSnapshot> | undefined;
  #observedTotalRevision = -1;
  #appliedOrchestrationRevision = -1;
  #queuedTotalRevision: number | undefined;
  #refreshRunning = false;
  #failedTotalRevision: number | undefined;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #retryResolver: ((continueRetry: boolean) => void) | undefined;
  #recoveryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  readonly #agentOutputsByRun = new Map<string, OrchestrationAgentOutput>();

  constructor(options: HttpOrchestrationRepositoryOptions) {
    createApiUrl(options.baseUrl, "/api/v1/orchestration/capabilities");
    if (!Number.isSafeInteger(options.runPageSize) || options.runPageSize <= 0) {
      throw new Error("runPageSize 必须是正整数");
    }
    if (
      !Number.isSafeInteger(options.eventRefreshMaxAttempts)
      || options.eventRefreshMaxAttempts <= 0
    ) {
      throw new Error("eventRefreshMaxAttempts 必须是正整数");
    }
    if (
      !Number.isSafeInteger(options.eventRefreshRetryDelayMs)
      || options.eventRefreshRetryDelayMs < 0
    ) {
      throw new Error("eventRefreshRetryDelayMs 必须是非负整数");
    }
    if (
      !Number.isSafeInteger(options.eventRecoveryDelayMs)
      || options.eventRecoveryDelayMs <= 0
    ) {
      throw new Error("eventRecoveryDelayMs 必须是正整数");
    }
    this.#baseUrl = options.baseUrl;
    this.#fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    this.#eventStreamFactory = options.eventStreamFactory ?? browserEventStreamFactory;
    this.#runPageSize = options.runPageSize;
    this.#eventRefreshMaxAttempts = options.eventRefreshMaxAttempts;
    this.#eventRefreshRetryDelayMs = options.eventRefreshRetryDelayMs;
    this.#eventRecoveryDelayMs = options.eventRecoveryDelayMs;
  }

  async loadCapabilities(): Promise<OrchestrationSnapshot> {
    this.#publishSync("syncing", "正在读取自动轮次能力…");
    try {
      const [capabilities, status] = await Promise.all([
        requestApiData(
          this.#fetcher,
          createApiUrl(this.#baseUrl, "/api/v1/orchestration/capabilities"),
          parseOrchestrationCapabilities,
        ),
        this.#loadStatus(),
      ]);
      this.#observedTotalRevision = status.revision;
      this.#appliedOrchestrationRevision = status.orchestration;
      this.#snapshot = {
        ...this.#snapshot,
        capabilities,
        sync: { status: "connected", label: "自动轮次 API 已连接" },
      };
      return this.#publishSnapshot();
    } catch (error: unknown) {
      this.#publishSync("offline", "自动轮次 API 暂不可用");
      throw error;
    }
  }

  async selectTopic(topicId: string): Promise<OrchestrationSnapshot> {
    const normalizedTopicId = topicId.trim();
    if (!normalizedTopicId) {
      throw new Error("topicId 不能为空");
    }
    const generation = ++this.#selectionGeneration;
    this.#publishSync("syncing", "正在校准当前议题的自动轮次…");
    const promise = this.#performSelection(normalizedTopicId, generation);
    this.#selectionPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.#selectionPromise === promise) {
        this.#selectionPromise = undefined;
      }
    }
  }

  async #performSelection(
    topicId: string,
    generation: number,
  ): Promise<OrchestrationSnapshot> {
    try {
      const [status, runs, runtimeBindings, cycle, cycleMetrics, activity, discussionGroup] = await Promise.all([
        this.#loadStatus(),
        this.#loadAllRuns(topicId),
        this.#loadRuntimeBindings(topicId),
        this.#loadCycle(topicId),
        this.#loadCycleMetrics(),
        this.#loadActivity(topicId),
        this.#discussionGroup(topicId),
      ]);
      if (generation !== this.#selectionGeneration) {
        return cloneSnapshot(this.#snapshot);
      }
      this.#observedTotalRevision = status.revision;
      this.#appliedOrchestrationRevision = status.orchestration;
      this.#pruneInactiveAgentOutputs(topicId, runs);
      this.#snapshot = {
        ...this.#snapshot,
        activeTopicId: topicId,
        runs,
        runtimeBindings,
        cycle,
        cycleMetrics, discussionGroup,
        activity,
        agentOutputs: this.#outputsForTopic(topicId),
        sync: { status: "connected", label: "自动轮次已同步" },
      };
      return this.#publishSnapshot();
    } catch (error: unknown) {
      if (generation === this.#selectionGeneration) {
        this.#publishSync("offline", "自动轮次加载失败 · 可重试");
      }
      throw error;
    }
  }

  async #discussionGroup(topicId: string, agentId?: string, patch?: import("../types/orchestration").GroupPatch) {
    return requestApiData(this.#fetcher, createApiUrl(this.#baseUrl, `/api/v1/topics/${encodeURIComponent(topicId)}/discussion-group`
      + (agentId ? "/" + encodeURIComponent(agentId) : "")), value => {
      if (!Array.isArray(value) || !value.every(row => row && typeof row.agentId === "string"
        && typeof row.member === "boolean" && Number.isSafeInteger(row.pending) && row.pending >= 0 && Number.isSafeInteger(row.threshold) && row.threshold > 0)) {
        throw new Error("群聊成员数据无效。");
      }
      return value as import("../types/orchestration").DiscussionGroupMember[];
    }, patch ? jsonRequest(patch, "PUT") : undefined);
  }
  async updateDiscussionMember(topicId: string, agentId: string, patch: import("../types/orchestration").GroupPatch) {
    const discussionGroup = await this.#discussionGroup(topicId,agentId,patch);
    if (this.#snapshot.activeTopicId === topicId) {
      this.#snapshot = { ...this.#snapshot, discussionGroup };
      this.#publishSnapshot();
    }
  }
  async getRun(runId: string): Promise<OrchestrationRun> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/runs/${encodeURIComponent(runId)}`),
      parseOrchestrationRun,
    );
  }

  async createRun(input: CreateOrchestrationRunInput): Promise<OrchestrationRun> {
    const selectionGeneration = this.#selectionGeneration;
    const activeTopicId = this.#snapshot.activeTopicId;
    const run = await this.#mutateRun(
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(input.topicId)}/runs`,
      ),
      {
        plan: input.plan,
        confirmationBeforeCompletion: input.confirmationBeforeCompletion,
      },
    );
    if (this.#canRefreshMutation(selectionGeneration, activeTopicId, run.topicId)) {
      await this.selectTopic(run.topicId);
      return this.#snapshot.runs.find((candidate) => candidate.id === run.id) ?? run;
    }
    return run;
  }

  async generateWorkItems(input: GenerateWorkItemsInput): Promise<GenerateWorkItemsResult> {
    const workItems = await requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(input.topicId)}/work-items/actions/generate`,
      ),
      parseApiWorkItems,
      jsonRequest({
        adapterId: input.adapterId,
        ...(input.decisionId ? { decisionId: input.decisionId } : {}),
      }),
    );
    return { createdCount: workItems.length };
  }

  async startRun(runId: string): Promise<OrchestrationSnapshot> {
    return this.#runAction(runId, "start");
  }

  async approveRun(input: ApproveOrchestrationRunInput): Promise<OrchestrationSnapshot> {
    const selectionGeneration = this.#selectionGeneration;
    const activeTopicId = this.#snapshot.activeTopicId;
    let result;
    try {
      result = await requestApiData(
        this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/runs/${encodeURIComponent(input.runId)}/approvals`,
      ),
        parseOrchestrationApprovalResult,
        jsonRequest({
          expectedGateId: input.expectedGateId,
          expectedVersion: input.expectedVersion,
          approvalId: input.approvalId,
        }),
      );
    } catch (error: unknown) {
      this.#publishSync("offline", "自动轮次操作失败 · 状态未假定成功");
      throw error;
    }
    return this.#canRefreshMutation(
      selectionGeneration,
      activeTopicId,
      result.run.topicId,
    )
      ? this.selectTopic(result.run.topicId)
      : cloneSnapshot(this.#snapshot);
  }

  async startCycle(input: StartCycleInput): Promise<OrchestrationSnapshot> {
    return await this.#cycleAction(
      input.topicId,
      "",
      {
        participants: input.participants,
        ...(input.roundBudget === undefined ? {} : { roundBudget: input.roundBudget }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.reviewScope === undefined ? {} : { reviewScope: input.reviewScope }),
        ...(input.taskRequirements === undefined
          ? {}
          : { taskRequirements: input.taskRequirements }),
      },
    );
  }

  async answerCycleQuestion(
    input: AnswerCycleQuestionInput,
  ): Promise<OrchestrationSnapshot> {
    return await this.#cycleAction(input.topicId, "/answers", {
      questionMessageId: input.questionMessageId,
      content: input.content,
    });
  }

  async submitFixes(input: SubmitFixesInput): Promise<OrchestrationSnapshot> {
    return await this.#cycleAction(input.topicId, "/fixes", {
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.targets === undefined ? {} : { targets: input.targets }),
    });
  }

  async abandonCycle(topicId: string): Promise<OrchestrationSnapshot> {
    const selectionGeneration = this.#selectionGeneration;
    const activeTopicId = this.#snapshot.activeTopicId;
    try {
      await requestApiData(
        this.#fetcher,
        createApiUrl(
          this.#baseUrl,
          `/api/v1/topics/${encodeURIComponent(topicId)}/cycle`,
        ),
        parseDiscussionCycleView,
        { method: "DELETE" },
      );
    } catch (error: unknown) {
      this.#publishSync("offline", "圆桌操作失败 · 状态未假定成功");
      throw error;
    }
    return this.#canRefreshMutation(selectionGeneration, activeTopicId, topicId)
      ? await this.selectTopic(topicId)
      : cloneSnapshot(this.#snapshot);
  }

  /**
   * 圆桌写操作统一走这里：成功后立刻重读该议题，让面板看到的是服务端真实状态
   * 而不是本地猜测——自动交接是异步的，乐观更新只会显示一个不存在的阶段。
   */
  async #cycleAction(
    topicId: string,
    suffix: string,
    body: Record<string, unknown>,
  ): Promise<OrchestrationSnapshot> {
    const selectionGeneration = this.#selectionGeneration;
    const activeTopicId = this.#snapshot.activeTopicId;
    try {
      await requestApiData(
        this.#fetcher,
        createApiUrl(
          this.#baseUrl,
          `/api/v1/topics/${encodeURIComponent(topicId)}/cycle${suffix}`,
        ),
        parseDiscussionCycleView,
        jsonRequest(body),
      );
    } catch (error: unknown) {
      this.#publishSync("offline", "圆桌操作失败 · 状态未假定成功");
      throw error;
    }
    return this.#canRefreshMutation(selectionGeneration, activeTopicId, topicId)
      ? await this.selectTopic(topicId)
      : cloneSnapshot(this.#snapshot);
  }

  async cancelRun(runId: string): Promise<OrchestrationSnapshot> {
    return this.#runAction(runId, "cancel");
  }

  async recoverRun(runId: string): Promise<OrchestrationSnapshot> {
    return this.#runAction(runId, "recover");
  }

  async closeRuntimeBinding(bindingId: string): Promise<RuntimeBinding> {
    return await this.#bindingAction(bindingId, "close");
  }

  async reopenRuntimeBinding(bindingId: string): Promise<RuntimeBinding> {
    return await this.#bindingAction(bindingId, "reopen");
  }

  async getModelRouter(): Promise<ModelRouterSnapshot> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/model-router"),
      parseModelRouterSnapshot,
    );
  }

  async createProvider(input: CreateProviderInput): Promise<ProviderProfile> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/providers"),
      parseProviderProfile,
      jsonRequest({
        templateId: input.templateId,
        slug: input.slug,
        displayName: input.displayName,
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        ...(input.brandAssetId ? { brandAssetId: input.brandAssetId } : {}),
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        active: input.active,
      }),
    );
  }

  async updateProvider(input: UpdateProviderInput): Promise<ProviderProfile> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/settings/providers/${encodeURIComponent(input.providerId)}`,
      ),
      parseProviderProfile,
      jsonRequest({
        displayName: input.displayName,
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
        brandAssetId: input.brandAssetId,
        active: input.active,
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        ...(input.clearApiKey ? { clearApiKey: true } : {}),
      }, "PUT"),
    );
  }

  async removeProvider(providerId: string): Promise<ProviderProfile> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/settings/providers/${encodeURIComponent(providerId)}`,
      ),
      parseProviderProfile,
      { method: "DELETE" },
    );
  }

  async createAgent(input: CreateAgentInput): Promise<AgentDefinition> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/agents"),
      parseAgentDefinition,
      jsonRequest({
        providerId: input.providerId,
        slug: input.slug,
        displayName: input.displayName,
        model: input.model,
        mentionAlias: input.mentionAlias,
        reasoningEffort: input.reasoningEffort,
        avatarId: input.avatarId,
        persona: input.persona,
        enabled: input.enabled,
        permissionProfile: input.permissionProfile,
        executionRole: input.executionRole,
      }),
    );
  }

  async updateAgent(input: UpdateAgentInput): Promise<AgentDefinition> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/settings/agents/${encodeURIComponent(input.agentId)}`,
      ),
      parseAgentDefinition,
      jsonRequest({
        displayName: input.displayName,
        model: input.model,
        mentionAlias: input.mentionAlias,
        reasoningEffort: input.reasoningEffort,
        avatarId: input.avatarId,
        persona: input.persona,
        expectedConfigRevision: input.expectedConfigRevision,
        enabled: input.enabled,
        permissionProfile: input.permissionProfile,
        executionRole: input.executionRole,
      }, "PUT"),
    );
  }

  async removeAgent(agentId: string): Promise<AgentDefinition> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/settings/agents/${encodeURIComponent(agentId)}`,
      ),
      parseAgentDefinition,
      { method: "DELETE" },
    );
  }

  async listProviderModels(providerId: string): Promise<ProviderModels> {
    return requestApiData(this.#fetcher, createApiUrl(this.#baseUrl,
      `/api/v1/settings/providers/${encodeURIComponent(providerId)}/actions/models`), parseProviderModels, jsonRequest({}));
  }

  async testAgent(agentId: string): Promise<AgentConnectionTest> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/settings/agents/${encodeURIComponent(agentId)}/actions/test`,
      ),
      parseAgentConnectionTest,
      jsonRequest({}),
    );
  }

  async listClientConfigs(): Promise<ClientConfigStatus[]> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/client-config"),
      parseClientConfigList,
    );
  }

  async applyClientConfig(client: ClientConfigClient, options: { force?: boolean } = {}): Promise<ClientConfigStatus> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/settings/client-config/${client}/actions/apply`),
      parseClientConfigStatus,
      jsonRequest(options.force ? { force: true } : {}),
    );
  }

  async restoreClientConfig(client: ClientConfigClient): Promise<ClientConfigStatus> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/settings/client-config/${client}/actions/restore`),
      parseClientConfigStatus,
      jsonRequest({}),
    );
  }

  async resumeWorkItemDelegation(id: string, expectedVersion: number, requestedPermission?: WorkItemDelegation["permissionProfile"]): Promise<WorkItemDelegation> {
    return requestApiData(this.#fetcher, createApiUrl(this.#baseUrl,
      `/api/v1/work-item-delegations/${encodeURIComponent(id)}/actions/resume`), parseWorkItemDelegation, jsonRequest({ expectedVersion, ...(requestedPermission ? { requestedPermission } : {}) }));
  }

  async listWorkAttention(topicId: string): Promise<WorkAttention[]> {
    return requestApiData(this.#fetcher, createApiUrl(this.#baseUrl,
      `/api/v1/topics/${encodeURIComponent(topicId)}/work-attention`), parseWorkAttention);
  }

  async listRuntimeAudit(input: RuntimeAuditQuery): Promise<RuntimeAuditPage> {
    const query = new URLSearchParams({ sourceKind: input.sourceKind, sourceId: input.sourceId, after: String(input.after ?? 0) });
    return requestApiData(this.#fetcher, createApiUrl(this.#baseUrl,
      `/api/v1/topics/${encodeURIComponent(input.topicId)}/runtime-audit?${query}`), parseRuntimeAuditPage);
  }

  async listWorkItemDelegations(topicId: string): Promise<WorkItemDelegation[]> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(topicId)}/work-item-delegations`,
      ),
      parseWorkItemDelegations,
    );
  }

  async startWorkItemDelegation(
    input: StartWorkItemDelegationInput,
  ): Promise<WorkItemDelegation> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(input.topicId)}/work-items/${encodeURIComponent(input.workItemId)}/delegations`,
      ),
      parseWorkItemDelegation,
      jsonRequest({
        expectedVersion: input.expectedVersion,
        supervisorAgentId: input.supervisorAgentId,
        executorAgentId: input.executorAgentId,
        requestedPermission: input.requestedPermission,
        completionPolicy: input.completionPolicy ?? "human",
        ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
        ...(input.createInitialBaseline !== undefined
          ? { createInitialBaseline: input.createInitialBaseline }
          : {}),
      }),
    );
  }

  async startWorkItemDelegationBatch(
    input: StartWorkItemDelegationBatchInput,
  ): Promise<WorkItemDelegation[]> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(input.topicId)}/work-item-delegations/actions/start-batch`,
      ),
      parseWorkItemDelegations,
      jsonRequest({
        workItems: input.workItems,
        supervisorAgentId: input.supervisorAgentId,
        executorAgentId: input.executorAgentId,
        requestedPermission: input.requestedPermission,
        completionPolicy: input.completionPolicy ?? "human",
        ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
        ...(input.createInitialBaseline !== undefined
          ? { createInitialBaseline: input.createInitialBaseline }
          : {}),
      }),
    );
  }

  async cancelWorkItemDelegation(delegationId: string): Promise<WorkItemDelegation> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/work-item-delegations/${encodeURIComponent(delegationId)}/actions/cancel`,
      ),
      parseWorkItemDelegation,
      jsonRequest({}),
    );
  }

  subscribe(listener: OrchestrationListener): () => void {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) {
      this.#openEventStream();
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.#eventStream?.close();
        this.#eventStream = undefined;
        this.#eventGeneration += 1;
        this.#agentOutputsByRun.clear();
        this.#snapshot = { ...this.#snapshot, agentOutputs: [] };
        this.#queuedTotalRevision = undefined;
        this.#failedTotalRevision = undefined;
        this.#cancelRetry();
        this.#cancelRecovery();
      }
    };
  }

  async #runAction(
    runId: string,
    action: "start" | "cancel" | "recover",
  ): Promise<OrchestrationSnapshot> {
    const selectionGeneration = this.#selectionGeneration;
    const activeTopicId = this.#snapshot.activeTopicId;
    const run = await this.#mutateRun(
      createApiUrl(
        this.#baseUrl,
        `/api/v1/runs/${encodeURIComponent(runId)}/actions/${action}`,
      ),
      {},
    );
    return this.#canRefreshMutation(selectionGeneration, activeTopicId, run.topicId)
      ? this.selectTopic(run.topicId)
      : cloneSnapshot(this.#snapshot);
  }

  #canRefreshMutation(
    selectionGeneration: number,
    activeTopicId: string | undefined,
    resultTopicId: string,
  ): boolean {
    return selectionGeneration === this.#selectionGeneration
      && activeTopicId === resultTopicId
      && this.#snapshot.activeTopicId === resultTopicId;
  }

  async #mutateRun(url: URL, body: unknown): Promise<OrchestrationRun> {
    try {
      return await requestApiData(
        this.#fetcher,
        url,
        parseOrchestrationRun,
        jsonRequest(body),
      );
    } catch (error: unknown) {
      this.#publishSync("offline", "自动轮次操作失败 · 状态未假定成功");
      throw error;
    }
  }

  async #loadStatus() {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/status"),
      parseCouncilStatusRevisions,
    );
  }

  async #loadAllRuns(topicId: string): Promise<OrchestrationRun[]> {
    const runs: OrchestrationRun[] = [];
    let offset = 0;
    let hasMore = true;
    while (hasMore) {
      const page = await requestApiData(
        this.#fetcher,
        createApiUrl(
          this.#baseUrl,
          `/api/v1/topics/${encodeURIComponent(topicId)}/runs`,
          { limit: this.#runPageSize, offset },
        ),
        parseOrchestrationRunPage,
      );
      runs.push(...page.runs);
      hasMore = page.hasMore;
      if (hasMore && page.nextOffset === undefined) {
        throw new Error("Council API runs 分页缺少 nextOffset");
      }
      if (hasMore && (page.nextOffset ?? offset) <= offset) {
        throw new Error("Council API runs 分页游标没有前进");
      }
      offset = page.nextOffset ?? offset;
    }
    return runs;
  }

  async #loadRuntimeBindings(topicId: string): Promise<RuntimeBinding[]> {
    return await requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(topicId)}/runtime-bindings`,
        { includeClosed: "true" },
      ),
      parseRuntimeBindings,
    );
  }

  async #loadCycle(topicId: string): Promise<DiscussionCycleView | null> {
    const active = await requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(topicId)}/cycle`,
      ),
      parseDiscussionCycleView,
    );
    if (active) {
      return active;
    }
    return await requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/topics/${encodeURIComponent(topicId)}/cycle/latest`,
      ),
      parseDiscussionCycleView,
    );
  }

  async #loadCycleMetrics(): Promise<CycleMetrics> {
    return await requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/orchestration/cycle-metrics"),
      parseCycleMetrics,
    );
  }

  /** 按议题所在项目汇总的活动 Agent 数与待处理议题数；图标栏徽标与状态条共用。 */
  async #loadActivity(topicId: string): Promise<ProjectActivity> {
    return await requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/topics/${encodeURIComponent(topicId)}/activity`),
      parseProjectActivity,
    );
  }

  async #bindingAction(
    bindingId: string,
    action: "close" | "reopen",
  ): Promise<RuntimeBinding> {
    const binding = await requestApiData(
      this.#fetcher,
      createApiUrl(
        this.#baseUrl,
        `/api/v1/runtime-bindings/${encodeURIComponent(bindingId)}/actions/${action}`,
      ),
      parseRuntimeBinding,
      jsonRequest({}),
    );
    if (this.#snapshot.activeTopicId === binding.topicId) {
      await this.selectTopic(binding.topicId);
    }
    return binding;
  }

  #openEventStream(): void {
    const stream = this.#eventStreamFactory(
      createApiUrl(this.#baseUrl, "/api/v1/events").toString(),
    );
    const generation = ++this.#eventGeneration;
    this.#eventStream = stream;
    stream.addEventListener("open", () => {
      if (generation !== this.#eventGeneration || this.#eventStream !== stream) {
        return;
      }
      this.#publishSync("connected", "自动轮次实时校准已连接");
      if (this.#failedTotalRevision !== undefined) {
        this.#queueRefresh(this.#failedTotalRevision);
      }
    });
    stream.addEventListener("error", () => {
      if (generation === this.#eventGeneration && this.#eventStream === stream) {
        this.#publishSync("offline", "自动轮次实时校准已断开");
      }
    });
    stream.addEventListener("council.changed", (event) => {
      if (generation !== this.#eventGeneration || this.#eventStream !== stream) {
        return;
      }
      const revision = parseCouncilChangedRevision(event);
      if (
        revision === undefined
        || (
          revision === this.#observedTotalRevision
          && revision !== this.#failedTotalRevision
        )
      ) {
        return;
      }
      this.#queueRefresh(revision);
    });
    stream.addEventListener("agent.output", (event) => {
      if (generation !== this.#eventGeneration || this.#eventStream !== stream) {
        return;
      }
      const output = parseAgentOutputEvent(event);
      if (!output) {
        return;
      }
      const previous = this.#agentOutputsByRun.get(output.runId);
      const startsNewInvocation =
        output.operation === "reset" || output.operation === "snapshot";
      if (
        previous
        && !startsNewInvocation
        && output.sequence <= previous.sequence
      ) {
        return;
      }
      if (output.operation === "complete") {
        if (previous) {
          this.#agentOutputsByRun.set(output.runId, {
            ...previous,
            sequence: output.sequence,
          });
        }
      } else {
        const baseContent = previous?.content ?? "";
        const content = output.operation === "append"
          ? baseContent + (output.content ?? "")
          : output.operation === "reset"
            ? ""
            : output.content ?? "";
        this.#agentOutputsByRun.set(output.runId, {
          runId: output.runId,
          topicId: output.topicId,
          adapterId: output.adapterId,
          sequence: output.sequence,
          content,
        });
      }
      if (this.#snapshot.activeTopicId === output.topicId) {
        this.#snapshot = {
          ...this.#snapshot,
          agentOutputs: this.#outputsForTopic(output.topicId),
        };
        this.#publishSnapshot();
      }
    });
  }

  #outputsForTopic(topicId: string): OrchestrationAgentOutput[] {
    return [...this.#agentOutputsByRun.values()]
      .filter((output) => output.topicId === topicId)
      .map((output) => ({ ...output }));
  }

  #pruneInactiveAgentOutputs(
    topicId: string,
    runs: readonly OrchestrationRun[],
  ): void {
    const activeRunIds = new Set(
      runs
        .filter((run) => run.status === "running" || run.status === "waiting_agent")
        .map((run) => run.id),
    );
    for (const output of this.#agentOutputsByRun.values()) {
      if (output.topicId === topicId && !activeRunIds.has(output.runId)) {
        this.#agentOutputsByRun.delete(output.runId);
      }
    }
  }

  #queueRefresh(totalRevision: number): void {
    this.#queuedTotalRevision = totalRevision;
    if (!this.#refreshRunning) {
      void this.#drainRefreshQueue();
    }
  }

  async #drainRefreshQueue(): Promise<void> {
    this.#refreshRunning = true;
    const generation = this.#eventGeneration;
    try {
      while (this.#queuedTotalRevision !== undefined && this.#listeners.size > 0) {
        if (generation !== this.#eventGeneration) {
          break;
        }
        const target = this.#queuedTotalRevision;
        this.#queuedTotalRevision = undefined;
        if (
          target === this.#observedTotalRevision
          && target !== this.#failedTotalRevision
        ) {
          continue;
        }
        const refreshed = await this.#refreshWithRetry(target, generation);
        if (refreshed) {
          this.#failedTotalRevision = undefined;
          this.#cancelRecovery();
        } else if (this.#listeners.size > 0 && generation === this.#eventGeneration) {
          this.#failedTotalRevision = target;
          this.#scheduleRecovery();
        }
      }
    } finally {
      this.#refreshRunning = false;
      if (this.#queuedTotalRevision !== undefined && this.#listeners.size > 0) {
        void this.#drainRefreshQueue();
      }
    }
  }

  async #refreshWithRetry(target: number, generation: number): Promise<boolean> {
    for (let attempt = 1; attempt <= this.#eventRefreshMaxAttempts; attempt += 1) {
      if (this.#listeners.size === 0 || generation !== this.#eventGeneration) {
        return false;
      }
      try {
        const pendingSelection = this.#selectionPromise;
        if (pendingSelection) {
          try {
            await pendingSelection;
          } catch {
            // 选题失败不消费 SSE；继续按当前有效议题校准目标 revision。
          }
        }
        if (this.#listeners.size === 0 || generation !== this.#eventGeneration) {
          return false;
        }
        const status = await this.#loadStatus();
        if (this.#listeners.size === 0 || generation !== this.#eventGeneration) {
          return false;
        }
        this.#observedTotalRevision = status.revision;
        const topicId = this.#snapshot.activeTopicId;
        const selectionGeneration = this.#selectionGeneration;
        const orchestrationChanged = status.orchestration !== this.#appliedOrchestrationRevision;
        // 活动计数里的「待处理」也随内容版本（拟议决策）变化，所以每次总版本变了都重读，不只盯编排版本
        const [runs, cycle, runtimeBindings, cycleMetrics, activity, discussionGroup] = await Promise.all([
          orchestrationChanged && topicId ? this.#loadAllRuns(topicId) : Promise.resolve(undefined),
          orchestrationChanged && topicId
            ? this.#loadCycle(topicId).catch(() => this.#snapshot.cycle ?? null)
            : Promise.resolve(undefined),
          orchestrationChanged && topicId
            ? this.#loadRuntimeBindings(topicId).catch(() => this.#snapshot.runtimeBindings ?? [])
            : Promise.resolve(undefined),
          orchestrationChanged && topicId
            ? this.#loadCycleMetrics().catch(() => this.#snapshot.cycleMetrics)
            : Promise.resolve(undefined),
          topicId ? this.#loadActivity(topicId) : Promise.resolve(undefined),
          topicId ? this.#discussionGroup(topicId) : Promise.resolve(undefined),
        ]);
        if (
          this.#listeners.size === 0
          || generation !== this.#eventGeneration
          || selectionGeneration !== this.#selectionGeneration
          || this.#snapshot.activeTopicId !== topicId
        ) {
          return false;
        }
        if (orchestrationChanged) {
          this.#appliedOrchestrationRevision = status.orchestration;
          if (topicId) {
            this.#pruneInactiveAgentOutputs(topicId, runs ?? []);
          }
          this.#snapshot = {
            ...this.#snapshot,
            discussionGroup,
            runs: runs ?? [],
            ...(cycle !== undefined ? { cycle } : {}),
            ...(runtimeBindings !== undefined ? { runtimeBindings } : {}),
            ...(cycleMetrics !== undefined ? { cycleMetrics } : {}),
            agentOutputs: topicId ? this.#outputsForTopic(topicId) : [],
            activity,
            sync: { status: "connected", label: "自动轮次已实时校准" },
          };
          this.#publishSnapshot();
        } else if (activity && (!sameActivity(activity, this.#snapshot.activity) || JSON.stringify(this.#snapshot.discussionGroup) !== JSON.stringify(discussionGroup))) {
          this.#snapshot = { ...this.#snapshot, activity, discussionGroup };
          this.#publishSnapshot();
        }
        return true;
      } catch {
        if (attempt >= this.#eventRefreshMaxAttempts) {
          return false;
        }
        const continueRetry = await this.#waitForRetry(
          this.#eventRefreshRetryDelayMs * attempt,
        );
        if (!continueRetry) {
          return false;
        }
      }
    }
    return false;
  }

  #waitForRetry(delayMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.#retryResolver = resolve;
      this.#retryTimer = globalThis.setTimeout(() => {
        this.#retryTimer = undefined;
        this.#retryResolver = undefined;
        resolve(this.#listeners.size > 0);
      }, delayMs);
    });
  }

  #cancelRetry(): void {
    if (this.#retryTimer !== undefined) {
      globalThis.clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
    const resolve = this.#retryResolver;
    this.#retryResolver = undefined;
    resolve?.(false);
  }

  #scheduleRecovery(): void {
    if (this.#recoveryTimer !== undefined || this.#listeners.size === 0) {
      return;
    }
    this.#recoveryTimer = globalThis.setTimeout(() => {
      this.#recoveryTimer = undefined;
      if (this.#failedTotalRevision !== undefined && this.#listeners.size > 0) {
        this.#queueRefresh(this.#failedTotalRevision);
      }
    }, this.#eventRecoveryDelayMs);
  }

  #cancelRecovery(): void {
    if (this.#recoveryTimer !== undefined) {
      globalThis.clearTimeout(this.#recoveryTimer);
      this.#recoveryTimer = undefined;
    }
  }

  #publishSync(status: OrchestrationSnapshot["sync"]["status"], label: string): void {
    this.#snapshot = { ...this.#snapshot, sync: { status, label } };
    this.#publishSnapshot();
  }

  #publishSnapshot(): OrchestrationSnapshot {
    this.#snapshot = { ...this.#snapshot, revision: this.#appliedOrchestrationRevision };
    const snapshot = cloneSnapshot(this.#snapshot);
    for (const listener of this.#listeners) {
      listener(cloneSnapshot(snapshot));
    }
    return snapshot;
  }
}
