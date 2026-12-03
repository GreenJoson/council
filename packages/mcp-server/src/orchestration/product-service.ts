/**
 * @input  依赖：SQLiteCouncilStore、CouncilOrchestrator、RunExecutionManager、CycleDriver、AgentRegistry、
 *         模型路由服务与回退路由仓库、任务委派管理器、HTTP 编排配置、决策写入器取值器与配置互斥回调
 * @output 导出：CouncilProductService —— 圆桌开局/推进/放弃、Run 创建/启动/审批/取消/恢复、
 *         单次只读 Agent 调用 invokeOneShot（任务规划与 P3 流水线 brief/review 共用）、只读任务规划、
 *         RuntimeBinding 生命周期、Model Router 设置变更联动、任务委派转发（议题入口与任务入口；图像委派先经探针确认执行者 granted 含 image_generate）
 * @pos    Composer/@Agent 产品接线的真正实现；CouncilOrchestrationService 以同名同签名方法转发到这里；
 *         同题盲答轮次（blind）在指令末尾追加可信的独立作答说明
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import {
  type CouncilOrchestrator,
  AgentTimeoutError,
  OrchestrationConfigError,
  RunNotFoundError,
  RunStateConflictError,
  type SQLiteCouncilStore,
  type ApproveGateResult,
  deriveCycleRequirements,
  type DiscussionCycleView,
  type DiscussionCycleKind,
  type CycleReviewScope,
  type EnsureRuntimeBindingInput,
  findCapabilityGaps,
  type MessageKind,
  type OrchestrationRun,
  type PaginatedRuns,
  type RoundPlan,
  type RuntimeBinding,
  type CycleTaskRequirements,
  type CouncilTopicContext,
} from "council-orchestrator";
import type {
  CreateAgentInput,
  CreateProviderInput,
  ModelRouterConnectionTest,
  ModelRouterService,
  ModelRouterSnapshot,
  PublicProviderProfile,
  UpdateAgentDefinitionInput,
  UpdateProviderInput,
} from "../model-router-service.js";
import type { AgentDefinition, ModelRouterStore } from "../model-router-store.js";
import { excerpt, foldRepeatedLines } from "../discussion-context.js";
import { MAX_INSTRUCTION_CHARS, MAX_MESSAGE_CHARS } from "../constants.js";
import { CouncilNotFoundError, CouncilValidationError } from "../errors.js";
import { logger } from "../logger.js";
import type { ProviderModels } from "../model-diagnostics.js";
import type { CouncilHttpConfig } from "../types.js";
import { withTrustedGitCommitTargets } from "../trusted-git-targets.js";
import { type AgentRegistry, transportKindForProtocol } from "./agent-registry.js";
import type { CycleDecisionWriter, CycleDriver } from "./cycle-driver.js";
import type { RunExecutionManager } from "./execution-manager.js";
import type {
  StartWorkItemDelegationBatchInput,
  StartWorkItemDelegationInput,
  WorkItemDelegationManager,
} from "./work-item-delegation-manager.js";
import type { WorkItemDelegation } from "./work-item-delegation-store.js";
import { IMAGE_EXECUTOR_REQUIRED_MESSAGE } from "./delegation-image-execution.js";

export interface PublicRoundInput {
  adapterId: string;
  messageKind: MessageKind;
  instruction: string;
  requestMessageId?: string;
  /** 同题盲答：本轮看不到同一 Run 里其他 Agent 这次的回答。 */
  blind?: boolean;
}

/** 盲答轮次追加在指令末尾的可信说明：告诉 Agent 为什么看不到别人的回答，避免它等待或假装引用。 */
const BLIND_ROUND_NOTE = "（同题独立作答：同一个问题也交给了其他 Agent。你看不到他们这次的回答，他们也看不到你的。请独立给出完整方案，不要等待、猜测或引用别人的答案。）";

export interface CreateRunOptions {
  confirmationBeforeCompletion?: boolean;
}

export interface PublicApprovalInput {
  expectedGateId: string;
  expectedVersion: number;
  approvalId: string;
}

function missingRun(error: unknown): boolean {
  return error instanceof RunNotFoundError;
}

/** 流水线默认 Agent 选择的候选快照；protocol 缺省表示 Provider 未激活。 */
export interface AgentCandidate {
  id: string;
  actorId: string;
  displayName: string;
  mentionAlias: string;
  protocol: string | undefined;
  executionRole: AgentDefinition["executionRole"];
  available: boolean;
  runtimeCapabilities: string[];
}

export interface CouncilProductServiceDependencies {
  config: CouncilHttpConfig;
  store: SQLiteCouncilStore;
  orchestrator: CouncilOrchestrator;
  manager: RunExecutionManager;
  cycles: CycleDriver;
  registry: AgentRegistry;
  processInstanceId: string;
  modelRouter?: ModelRouterService;
  fallbackRouterStore?: ModelRouterStore;
  delegationManager?: WorkItemDelegationManager;
  /** 决策写入器晚于聚合根构造才挂载，开局时再取当前值。 */
  decisionWriter: () => CycleDecisionWriter | undefined;
  /** 配置互斥由聚合根持有：Run 创建、持久会话重开与模型路由变更在此串行化。 */
  withConfigurationLock: <T>(operation: () => Promise<T> | T) => Promise<T>;
}

export class CouncilProductService {
  readonly #config: CouncilHttpConfig;
  readonly #store: SQLiteCouncilStore;
  readonly #orchestrator: CouncilOrchestrator;
  readonly #manager: RunExecutionManager;
  readonly #cycles: CycleDriver;
  readonly #registry: AgentRegistry;
  readonly #processInstanceId: string;
  readonly #modelRouter: ModelRouterService | undefined;
  readonly #fallbackRouterStore: ModelRouterStore | undefined;
  readonly #delegationManager: WorkItemDelegationManager | undefined;
  readonly #decisionWriter: () => CycleDecisionWriter | undefined;
  readonly #withConfigurationLock: <T>(operation: () => Promise<T> | T) => Promise<T>;

  constructor(dependencies: CouncilProductServiceDependencies) {
    this.#config = dependencies.config;
    this.#store = dependencies.store;
    this.#orchestrator = dependencies.orchestrator;
    this.#manager = dependencies.manager;
    this.#cycles = dependencies.cycles;
    this.#registry = dependencies.registry;
    this.#processInstanceId = dependencies.processInstanceId;
    this.#modelRouter = dependencies.modelRouter;
    this.#fallbackRouterStore = dependencies.fallbackRouterStore;
    this.#delegationManager = dependencies.delegationManager;
    this.#decisionWriter = dependencies.decisionWriter;
    this.#withConfigurationLock = dependencies.withConfigurationLock;
  }

  // ---- 圆桌讨论 ----

  /** 用户点「开始圆桌」：发起人入选时冻结为提案人并跳过首轮，随后自动交接。 */
  async startCycle(input: {
    topicId: string;
    participants: readonly string[];
    roundBudget?: number;
    kind?: DiscussionCycleKind;
    reviewScope?: CycleReviewScope;
    taskRequirements?: CycleTaskRequirements;
  }): Promise<DiscussionCycleView> {
    if (!this.#decisionWriter()) {
      throw new OrchestrationConfigError("决策写入器未挂载，无法开始圆桌讨论。");
    }
    await this.#registry.syncDynamicAgents();
    await this.#registry.ensureFreshAvailability();
    const topicSeed = this.#store.readTopicProposalSeed(input.topicId);
    const initiatorAdapterId = input.participants.find(
      (participant) => this.#registry.actorId(participant) === topicSeed?.actorId,
    );
    const participants = initiatorAdapterId
      ? [
          initiatorAdapterId,
          ...input.participants.filter((participant) => participant !== initiatorAdapterId),
        ]
      : [...input.participants];
    for (const participant of participants) {
      if (!this.#registry.hasAdapter(participant)) {
        throw new OrchestrationConfigError("参与名册包含未注册的 Agent 适配器。");
      }
      const publicCapability = this.#registry.capability(participant);
      if (!publicCapability?.available) {
        throw new OrchestrationConfigError(
          `参与者 ${participant} 当前不可用，圆桌尚未启动。`,
        );
      }
    }
    const reviewScope = input.reviewScope
      ?? (input.kind === "fix_review" ? "commit" : "discussion");
    const kind = input.kind
      ?? (reviewScope === "commit" ? "fix_review" : "discussion");
    if (
      (kind === "fix_review" && reviewScope !== "commit")
      || (kind === "discussion" && reviewScope === "commit")
    ) {
      throw new OrchestrationConfigError("圆桌类型与审查范围冲突。");
    }
    const requirements = deriveCycleRequirements({
      kind,
      reviewScope,
      participants,
      ...(input.taskRequirements ? { task: input.taskRequirements } : {}),
    });
    const runtimeCapabilities = participants.map((participant) =>
      this.#registry.freezeRuntimeCapabilities(participant));
    const gaps = findCapabilityGaps(requirements, runtimeCapabilities);
    if (gaps.length > 0) {
      const summary = gaps
        .map((gap) => `${gap.adapterId}: ${gap.missing.join(", ")}`)
        .join("；");
      throw new OrchestrationConfigError(
        `圆桌尚未启动：Runtime 能力不足（${summary}）。请更换具备所需能力的 Agent，或调整审查范围。`,
      );
    }
    return await this.#cycles.start({
      topicId: input.topicId,
      participants,
      ...(input.roundBudget === undefined ? {} : { roundBudget: input.roundBudget }),
      kind,
      requirements,
      runtimeCapabilities,
    });
  }

  readCycle(topicId: string): DiscussionCycleView | undefined {
    return this.#store.readActiveDiscussionCycle(topicId);
  }

  readLatestCycle(topicId: string): DiscussionCycleView | undefined {
    return this.#store.readLatestDiscussionCycle(topicId);
  }

  /**
   * 用户回答了阻塞提问：记账后立刻续跑，接着上次停住的阶段往下走。
   * `answerMessageId` 必须是已公开的用户消息——回答要留在讨论流里可被复查。
   */
  async answerCycleQuestion(input: {
    topicId: string;
    questionMessageId: string;
    answerMessageId: string;
  }): Promise<DiscussionCycleView | undefined> {
    this.#store.answerBlockingQuestion({
      questionMessageId: input.questionMessageId,
      answerMessageId: input.answerMessageId,
      now: new Date().toISOString(),
    });
    return await this.#cycles.advance(input.topicId);
  }

  /**
   * 外部 Agent 提交了一批修复，开一轮复审。
   *
   * 提交动作本身不改任何条目状态：条目是「修好了没有」的账本，
   * 判定权在复审者手里。这里只负责把轮次推进一格并重新召唤评审。
   */
  async submitFixes(input: {
    topicId: string;
  }): Promise<DiscussionCycleView | undefined> {
    const current = this.#store.readActiveDiscussionCycle(input.topicId);
    if (!current) {
      throw new OrchestrationConfigError("该议题没有进行中的圆桌，无法提交复审。");
    }
    this.#store.resumeDiscussionCycleAfterFixes({
      cycleId: current.cycle.id,
      expectedVersion: current.cycle.stateVersion,
      now: new Date().toISOString(),
    });
    return await this.#cycles.advance(input.topicId);
  }

  /** 用户主动放弃当前圆桌；Run 失败卡住时靠它把议题解锁。 */
  abandonCycle(topicId: string): DiscussionCycleView | undefined {
    return this.#cycles.abandon(topicId);
  }

  /**
   * Run 落地后接着推进对应议题；这一步失败只记日志，不能反过来打断执行面。
   * 由聚合根在 RunExecutionManager.onRunSettled 里回调，因此必须是公开方法。
   */
  advanceCycleAfterRun(runId: string): void {
    void (async () => {
      try {
        const run = await this.#orchestrator.getRun(runId);
        if (run.status === "failed" || run.status === "cancelled") {
          // 失败的 Run 没有提交发言，状态机看到的还是"轮到同一个人"。此时继续推进
          // 就是对同一阶段无限重召唤——真实 Provider 上等于无上限烧钱。
          // 停在这里，把 cycle 留成活动状态：用户可以恢复该 Run 接着走，也可以放弃圆桌。
          logger.warn(
            "orchestration",
            `圆桌暂停：run=${runId} 以 ${run.status} 结束，等待人工恢复或放弃`,
          );
          return;
        }
        await this.#cycles.advance(run.topicId);
      } catch (error) {
        if (!missingRun(error)) {
          logger.error("orchestration", "圆桌自动交接失败", error);
        }
      }
    })();
  }

  // ---- Run 生命周期 ----

  async createRun(
    topicId: string,
    plan: readonly PublicRoundInput[],
    options: CreateRunOptions = {},
  ): Promise<OrchestrationRun> {
    return await this.#withConfigurationLock(async () =>
      await this.#createRunLocked(topicId, plan, options));
  }

  async #createRunLocked(
    topicId: string,
    plan: readonly PublicRoundInput[],
    options: CreateRunOptions,
  ): Promise<OrchestrationRun> {
    await this.#registry.syncDynamicAgents();
    const hasUnavailableTarget = plan.some((round) => {
      const capability = this.#registry.capability(round.adapterId);
      return capability !== undefined && !capability.available;
    });
    if (hasUnavailableTarget) {
      // 用户明确点名了被标记不可用的适配器：强制复检而非等 TTL，让 CLI 刚登录立即可用
      await this.#registry.ensureFreshAvailability(true);
    }
    const commitTargets = plan.some((round) => Boolean(round.requestMessageId))
      ? (this.#store.readTopicProposalSeed(topicId)?.commitTargets ?? [])
      : [];
    const rounds: RoundPlan[] = [];
    const ensureRuntimeBindings: EnsureRuntimeBindingInput[] = [];
    for (const round of plan) {
      const actorId = this.#registry.actorId(round.adapterId);
      if (!actorId) {
        throw new OrchestrationConfigError("计划包含未注册的 Agent 适配器。");
      }
      const capability = this.#registry.capability(round.adapterId);
      if (!capability?.available) {
        throw new OrchestrationConfigError("计划包含当前不可用的 Agent 适配器。");
      }
      const agent =
        this.#modelRouter?.getAgent(round.adapterId)
        ?? this.#fallbackRouterStore?.getAgent(round.adapterId)
        ?? this.#fallbackRouterStore?.getAgent(actorId);
      const provider = agent
        ? this.#modelRouter?.getProvider(agent.providerId)
          ?? this.#fallbackRouterStore?.getProvider(agent.providerId)
        : undefined;
      const bindingRevision = this.#orchestrator.adapterBindingRevision(round.adapterId);
      if (!agent || !provider || !bindingRevision) {
        throw new OrchestrationConfigError(
          "计划 Agent 缺少可冻结的模型路由或适配器配置。",
        );
      }
      const transportKind = transportKindForProtocol(provider.protocol);
      ensureRuntimeBindings.push({
        topicId,
        agentId: agent.id,
        actorId,
        providerId: provider.id,
        bindingRevision,
        agentConfigRevision: agent.configRevision,
        providerConfigRevision: provider.configRevision,
        transportKind,
        processInstanceId: this.#processInstanceId,
      });
      const maxInstructionChars = Math.min(
        24_000,
        Math.max(MAX_INSTRUCTION_CHARS, Math.floor((this.#config.maxContextChars ?? 100_000) * 2 / 5)),
      );
      const foldedInstruction = round.requestMessageId
        ? foldRepeatedLines(round.instruction)
        : round.instruction;
      const baseInstruction = round.requestMessageId
        ? withTrustedGitCommitTargets(
            foldedInstruction.length > maxInstructionChars
              ? excerpt(foldedInstruction, maxInstructionChars) : foldedInstruction,
            commitTargets,
          )
        : round.instruction;
      const { blind: requestedBlind, ...rest } = round;
      const blind = requestedBlind === true;
      const instruction = blind ? `${baseInstruction}\n\n${BLIND_ROUND_NOTE}` : baseInstruction;
      rounds.push({
        ...rest,
        ...(blind ? { blind: true } : {}),
        instruction,
        actorId,
        bindingRevision,
      });
    }
    // 一条用户消息点名的每个成员都应回答一次。结构化圆桌沿用自己的轮数预算。
    const requestId = plan[0]?.requestMessageId;
    const sharedRequest = requestId && plan.every(round => round.requestMessageId === requestId && !round.blind)
      && new Set(plan.map(round => round.adapterId)).size === plan.length;
    return await this.#orchestrator.createRun({
      topicId,
      plan: rounds,
      ensureRuntimeBindings,
      policy: {
        maxRounds: sharedRequest ? rounds.length : this.#config.orchestrationDefaultMaxRounds,
        allowedAgents: this.#registry.adapterIds(),
        agentIdleTimeoutMs: this.#config.orchestrationDefaultAgentIdleTimeoutMs,
        agentTimeoutMs: this.#config.orchestrationDefaultAgentTimeoutMs,
        agentCleanupTimeoutMs: this.#config.orchestrationAgentCleanupTimeoutMs,
        maxAttemptsPerRound: this.#config.orchestrationDefaultMaxAttempts,
        maxManualRecoveries: this.#config.orchestrationDefaultMaxRecoveries,
        confirmation: {
          beforeRounds: [],
          beforeCompletion:
            options.confirmationBeforeCompletion
            ?? this.#config.orchestrationConfirmCompletion,
        },
      },
    });
  }

  async getRun(runId: string): Promise<OrchestrationRun> {
    try {
      return await this.#orchestrator.getRun(runId);
    } catch (error) {
      if (missingRun(error)) {
        throw new CouncilNotFoundError("编排运行不存在。");
      }
      throw error;
    }
  }

  async listRuns(topicId: string, limit: number, offset: number): Promise<PaginatedRuns> {
    return await this.#orchestrator.listRunsForTopic({ topicId, limit, offset });
  }

  async start(runId: string): Promise<OrchestrationRun> {
    await this.#registry.syncDynamicAgents();
    await this.#assertRunAgentsConfigured(runId);
    return await this.#manager.start(runId);
  }

  /**
   * 直接执行一次只读任务规划，不创建通用 Run，因此已决议题也能补充实施任务。
   * 模型输出只作为草案返回；调用方必须严格解析并通过 CouncilDatabase 写入。
   */
  async generateWorkItemPlan(input: {
    topicId: string;
    adapterId: string;
    instruction: string;
    contextMessage: string;
    signal?: AbortSignal;
  }): Promise<{ actorId: string; content: string }> {
    const context = await this.#store.getTopicContext(input.topicId);
    return await this.invokeOneShot({
      adapterId: input.adapterId,
      instruction: input.instruction,
      context,
      contextMessage: input.contextMessage,
      invocationPrefix: "planner",
      purpose: "任务规划",
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  /**
   * 单次只读 Agent 调用的共同骨架（任务规划与 P3 流水线 brief/review 共用）：
   * 锁内同步注册表与可用性 → adapter.invoke（上下文末尾追加一条 human note）→ 硬超时 → 关闭一次性会话。
   * 不创建 Run；context 由调用方给出（流水线用父任务合成的上下文，不需要真实议题）。
   */
  async invokeOneShot(input: {
    adapterId: string;
    instruction: string;
    context: CouncilTopicContext;
    contextMessage: string;
    /** 一次性 runId 前缀，只用于区分审计来源。 */
    invocationPrefix: string;
    /** 出现在错误文案里的用途名，例如「任务规划」。 */
    purpose: string;
    signal?: AbortSignal;
  }): Promise<{ actorId: string; content: string }> {
    const target = await this.#withConfigurationLock(async () => {
      await this.#registry.syncDynamicAgents();
      await this.#registry.ensureFreshAvailability(true);
      const capability = this.#registry.capability(input.adapterId);
      const adapter = this.#registry.adapter(input.adapterId);
      const actorId = this.#registry.actorId(input.adapterId);
      if (!capability || !adapter || !actorId) {
        throw new OrchestrationConfigError(`${input.purpose} Agent 不存在或已停用。`);
      }
      if (!capability.available) {
        throw new OrchestrationConfigError(
          capability.limitation ?? `${input.purpose} Agent 当前不可用。`,
        );
      }
      return { adapter, actorId };
    });

    const context = input.context;
    const invocationId = `${input.invocationPrefix}_${randomUUID()}`;
    const runtimeBindingId = `binding_${randomUUID()}`;
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort(input.signal?.reason);
    input.signal?.addEventListener("abort", abortFromCaller, { once: true });
    if (input.signal?.aborted) {
      abortFromCaller();
    }
    const timeout = globalThis.setTimeout(
      () => controller.abort(new AgentTimeoutError("hard")),
      this.#config.orchestrationDefaultAgentTimeoutMs
        + this.#config.orchestrationAgentCleanupTimeoutMs,
    );
    timeout.unref();
    try {
      const result = await target.adapter.invoke({
        runId: invocationId,
        topicId: context.topicId,
        roundNumber: 1,
        attempt: 1,
        adapterId: input.adapterId,
        actorId: target.actorId,
        runtimeBindingId,
        firstTurn: true,
        instruction: input.instruction,
        messageKind: "note",
        context: {
          ...context,
          messages: [
            ...context.messages,
            {
              id: `message_${randomUUID()}`,
              topicId: context.topicId,
              actorId: this.#store.resolveActorAlias("human"),
              kind: "note",
              content: input.contextMessage,
              createdAt: new Date().toISOString(),
            },
          ],
        },
      }, {
        signal: controller.signal,
        notifyActivity: () => undefined,
        notifyStreaming: () => undefined,
      });
      const content = result.content.trim();
      if (!content) {
        throw new OrchestrationConfigError(`AI 返回了空的${input.purpose}结果。`);
      }
      if (content.length > MAX_MESSAGE_CHARS) {
        throw new OrchestrationConfigError(`AI 返回的${input.purpose}结果超过长度上限。`);
      }
      return { actorId: target.actorId, content };
    } finally {
      globalThis.clearTimeout(timeout);
      input.signal?.removeEventListener("abort", abortFromCaller);
      await target.adapter.closeBinding?.(runtimeBindingId).catch((error: unknown) => {
        logger.warn("one-shot-invocation", `一次性${input.purpose}会话清理失败`, error);
      });
    }
  }

  async approve(runId: string, input: PublicApprovalInput): Promise<ApproveGateResult> {
    return await this.#manager.approve({
      runId,
      expectedGateId: input.expectedGateId,
      expectedVersion: input.expectedVersion,
      approvalId: input.approvalId,
      approvedByActorId: this.#store.resolveActorAlias("human"),
    });
  }

  async cancel(runId: string): Promise<OrchestrationRun> {
    return await this.#manager.cancel(runId);
  }

  async recover(runId: string): Promise<OrchestrationRun> {
    return await this.#withConfigurationLock(async () => {
      await this.#registry.syncDynamicAgents();
      await this.#assertRunAgentsConfigured(runId);
      return await this.#manager.recover(runId);
    });
  }

  async #assertRunAgentsConfigured(runId: string): Promise<void> {
    const run = await this.getRun(runId);
    const unavailable = run.plan.find(
      (round) =>
        !this.#registry.hasAdapter(round.adapterId) ||
        !this.#orchestrator.isAdapterBindingCurrent(
          round.adapterId,
          round.bindingRevision,
        ),
    );
    if (unavailable) {
      throw new RunStateConflictError(
        "运行引用的 Agent 已停用或删除，不能继续启动或恢复。",
      );
    }
  }

  // ---- RuntimeBinding 生命周期 ----

  async listRuntimeBindings(
    topicId: string,
    includeClosed = false,
  ): Promise<readonly RuntimeBinding[]> {
    return await this.#store.listRuntimeBindings({ topicId, includeClosed });
  }

  async closeRuntimeBinding(
    bindingId: string,
    reason = "manual-close",
  ): Promise<RuntimeBinding> {
    this.#orchestrator.abortActiveBinding(
      bindingId,
      new Error("RuntimeBinding 已关闭，活动调用停止。"),
    );
    const closing = await this.#store.requestRuntimeBindingClose(bindingId, reason);
    await this.#orchestrator.closeAdapterBinding(closing.agentId, closing.id);
    if (closing.status === "closed") {
      return closing;
    }
    return await this.#store.finalizeRuntimeBindingClose({
      bindingId,
      expectedStateVersion: closing.stateVersion,
      closeReason: reason,
    });
  }

  async closeIdleAgentRuntimeBindings(
    topicId: string,
    agentId: string,
    reason = "manual-compaction",
  ): Promise<readonly RuntimeBinding[]> {
    const closed = await this.#store.closeIdleAgentRuntimeBindings(topicId, agentId, reason);
    await Promise.all(
      closed.map(async (binding) =>
        await this.#orchestrator.closeAdapterBinding(binding.agentId, binding.id)),
    );
    return closed;
  }

  async updateDiscussionMember(
    topicId: string,
    agentId: string,
    patch: { member?: boolean; threshold?: number; compact?: boolean },
  ) {
    const { members, closedBindings } = await this.#store.updateDiscussionGroupMember(
      topicId,
      agentId,
      patch,
    );
    await Promise.all(
      closedBindings.map(async (binding) =>
        await this.#orchestrator.closeAdapterBinding(binding.agentId, binding.id)),
    );
    return members;
  }

  async closeTopicRuntimeBindings(
    topicId: string,
    reason = "decision-accepted",
  ): Promise<readonly RuntimeBinding[]> {
    const bindings = await this.#store.listRuntimeBindings({
      topicId,
      includeClosed: false,
    });
    const closed: RuntimeBinding[] = [];
    for (const binding of bindings) {
      closed.push(await this.closeRuntimeBinding(binding.id, reason));
    }
    return closed;
  }

  async closeAllRuntimeBindings(
    reason = "configuration-changed",
  ): Promise<readonly RuntimeBinding[]> {
    const bindings = await this.#store.listOpenRuntimeBindings();
    const closed: RuntimeBinding[] = [];
    for (const binding of bindings) {
      closed.push(await this.closeRuntimeBinding(binding.id, reason));
    }
    return closed;
  }

  async reopenRuntimeBinding(bindingId: string): Promise<RuntimeBinding> {
    return await this.#withConfigurationLock(async () => {
      await this.#registry.syncDynamicAgents();
      const previous = await this.#store.getRuntimeBinding(bindingId);
      if (previous.status !== "closed") {
        return previous;
      }
      const agent =
        this.#modelRouter?.getAgent(previous.agentId)
        ?? this.#fallbackRouterStore?.getAgent(previous.agentId);
      const provider = agent
        ? this.#modelRouter?.getProvider(agent.providerId)
          ?? this.#fallbackRouterStore?.getProvider(agent.providerId)
        : undefined;
      const bindingRevision = this.#orchestrator.adapterBindingRevision(previous.agentId);
      if (!agent || !provider || !bindingRevision) {
        throw new OrchestrationConfigError(
          "原 Agent 配置已删除或停用，不能重新打开持久会话。",
        );
      }
      const transportKind = transportKindForProtocol(provider.protocol);
      return await this.#store.ensureRuntimeBinding({
        topicId: previous.topicId,
        agentId: agent.id,
        actorId: agent.actorId,
        providerId: provider.id,
        bindingRevision,
        agentConfigRevision: agent.configRevision,
        providerConfigRevision: provider.configRevision,
        transportKind,
        processInstanceId: this.#processInstanceId,
      });
    });
  }

  // ---- Model Router 设置 ----

  async getModelRouter(): Promise<ModelRouterSnapshot> {
    if (!this.#modelRouter) {
      return { providers: [], agents: [], brands: [], catalog: { providers: [] } };
    }
    return await this.#modelRouter.snapshot();
  }

  async createProvider(input: CreateProviderInput): Promise<PublicProviderProfile> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const provider = await this.#modelRouter?.createProvider(input);
      if (!provider) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      await this.#settingsChanged();
      return provider;
    });
  }

  async updateProvider(id: string, input: UpdateProviderInput): Promise<PublicProviderProfile> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const provider = await this.#modelRouter?.updateProvider(id, input);
      if (!provider) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      await this.#settingsChanged();
      return provider;
    });
  }

  async removeProvider(id: string): Promise<PublicProviderProfile> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const provider = await this.#modelRouter?.removeProvider(id);
      if (!provider) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      await this.#settingsChanged();
      return provider;
    });
  }

  async createAgent(input: CreateAgentInput): Promise<AgentDefinition> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const agent = this.#modelRouter?.createAgent(input);
      if (!agent) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      await this.#settingsChanged();
      return agent;
    });
  }

  async updateAgent(id: string, input: UpdateAgentDefinitionInput): Promise<AgentDefinition> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const previousRevision = this.#modelRouter?.getAgent(id)?.configRevision;
      const agent = this.#modelRouter?.updateAgent(id, input);
      if (!agent) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      if (agent.configRevision === previousRevision) {
        // 头像不改变运行配置。沿用已有绑定，只刷新公开展示信息。
        await this.#registry.syncDynamicAgents();
      } else {
        await this.#settingsChanged();
      }
      return agent;
    });
  }

  async removeAgent(id: string): Promise<AgentDefinition> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#withConfigurationLock(async () => {
      const agent = this.#modelRouter?.removeAgent(id);
      if (!agent) {
        throw new OrchestrationConfigError("模型路由服务未启用。");
      }
      await this.#settingsChanged();
      return agent;
    });
  }

  async #settingsChanged(): Promise<void> {
    this.#registry.invalidateAvailability();
    await this.closeAllRuntimeBindings();
    await this.#registry.syncDynamicAgents();
    await this.#registry.ensureFreshAvailability(true);
  }

  async testAgent(id: string): Promise<ModelRouterConnectionTest> {
    if (!this.#modelRouter) {
      throw new OrchestrationConfigError("模型路由服务未启用。");
    }
    return await this.#modelRouter.testAgent(id);
  }

  async listProviderModels(id: string): Promise<ProviderModels> {
    if (!this.#modelRouter) throw new OrchestrationConfigError("模型路由服务未启用。");
    return this.#modelRouter.listModels(id);
  }

  /**
   * 流水线默认 Agent 选择用的候选清单：启用未删除的 Agent + Provider 协议 + 当前可用性与已授予能力。
   * 只读快照，不改注册状态；同步与刷新沿用 invokeOneShot 的锁内顺序。
   */
  async listAgentCandidates(): Promise<AgentCandidate[]> {
    if (!this.#modelRouter) return [];
    const router = this.#modelRouter;
    return await this.#withConfigurationLock(async () => {
      await this.#registry.syncDynamicAgents();
      await this.#registry.ensureFreshAvailability();
      return router.listAgents()
        .filter((agent) => agent.enabled && !agent.deletedAt)
        .map((agent) => {
          const provider = router.getProvider(agent.providerId);
          const capability = this.#registry.capability(agent.id);
          return {
            id: agent.id,
            actorId: agent.actorId,
            displayName: agent.displayName,
            mentionAlias: agent.mentionAlias,
            protocol: provider?.status === "active" ? provider.protocol : undefined,
            executionRole: agent.executionRole,
            available: capability?.available === true,
            runtimeCapabilities: [...(capability?.runtimeCapabilities ?? [])],
          };
        });
    });
  }

  // ---- 任务委派转发 ----

  listWorkItemDelegations(topicId: string): WorkItemDelegation[] {
    if (!this.#delegationManager) {
      throw new OrchestrationConfigError("任务委派服务未启用。");
    }
    return this.#delegationManager.list(topicId);
  }

  /** 任务入口：单个任务（含无议题直接任务）的委派列表。 */
  listTaskDelegations(workItemId: string): WorkItemDelegation[] {
    if (!this.#delegationManager) throw new OrchestrationConfigError("任务委派服务未启用。");
    return this.#delegationManager.listForWorkItem(workItemId);
  }

  async startWorkItemDelegation(input: StartWorkItemDelegationInput): Promise<WorkItemDelegation> {
    if (!this.#delegationManager) {
      throw new OrchestrationConfigError("任务委派服务未启用。");
    }
    if (input.kind === "image") await this.#assertImageExecutor(input.executorAgentId);
    return this.#delegationManager.start(input);
  }

  /** 生图执行者必须经探针确认 granted 含 image_generate；缓存未命中时强制重探一次。 */
  async #assertImageExecutor(executorAgentId: string): Promise<void> {
    const granted = (): boolean => {
      const capability = this.#registry.capability(executorAgentId);
      return capability?.available === true
        && capability.runtimeCapabilities?.includes("image_generate") === true;
    };
    await this.#registry.syncDynamicAgents();
    await this.#registry.ensureFreshAvailability();
    if (granted()) return;
    await this.#registry.ensureFreshAvailability(true);
    if (!granted()) throw new CouncilValidationError(IMAGE_EXECUTOR_REQUIRED_MESSAGE);
  }

  startWorkItemDelegationBatch(
    input: StartWorkItemDelegationBatchInput,
  ): WorkItemDelegation[] {
    if (!this.#delegationManager) {
      throw new OrchestrationConfigError("任务委派服务未启用。");
    }
    return this.#delegationManager.startBatch(input);
  }

  async resumeWorkItemDelegation(id: string, expectedVersion: number, requestedPermission?: WorkItemDelegation["permissionProfile"]): Promise<WorkItemDelegation> {
    if (!this.#delegationManager) throw new OrchestrationConfigError("任务委派服务未启用。");
    return this.#delegationManager.resume(id, expectedVersion, requestedPermission);
  }

  cancelWorkItemDelegation(id: string): WorkItemDelegation {
    if (!this.#delegationManager) {
      throw new OrchestrationConfigError("任务委派服务未启用。");
    }
    return this.#delegationManager.cancel(id);
  }
}
