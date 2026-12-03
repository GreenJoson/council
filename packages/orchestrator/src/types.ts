/**
 * @input  依赖：编排协议枚举
 * @output 导出：轮次策略（含同题盲答标记）、运行快照（支持同事务 ensureRuntimeBindings）、Run/RuntimeBinding lease、共享上下文（含盲答屏蔽条件）与 Agent 调用类型
 * @pos    编排核心和外部适配器之间的严格类型契约
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type {
  FAILURE_CODES,
  MESSAGE_KINDS,
  RUN_STATUSES,
  STOP_REASONS,
} from "./constants.js";

export type RunStatus = (typeof RUN_STATUSES)[number];
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export type ActorId = string;
export type StopReason = (typeof STOP_REASONS)[number];
export type FailureCode = (typeof FAILURE_CODES)[number];

export interface RoundPlan {
  adapterId: string;
  actorId: ActorId;
  /** v3 Run 必须冻结；仅旧 v1/v2 快照可缺省并进入只读/可取消兼容态。 */
  bindingRevision?: string;
  /** v4 Run 必须冻结；旧 v1-v3 快照缺失时只能读取或取消。 */
  runtimeBindingId?: string;
  /** Composer 直召冻结已落库的人类请求；手动 Run 不设置并使用 instruction。 */
  requestMessageId?: string;
  messageKind: MessageKind;
  instruction: string;
  /**
   * 同题盲答：本轮构建上下文时，屏蔽同一 Run 里其他轮次的 Agent 在 Run 创建之后发的消息，
   * 让几位 Agent 互相看不到对方这次的回答；被屏蔽的消息留在会话游标之后，下一次调用照常读到。
   */
  blind?: boolean;
}

export interface ConfirmationPolicy {
  beforeRounds: readonly number[];
  beforeCompletion: boolean;
}

export interface OrchestrationPolicy {
  maxRounds: number;
  allowedAgents: readonly string[];
  /** 连续没有任何 Runtime 活动时中止；工具、协议和文本事件都会刷新。 */
  agentIdleTimeoutMs: number;
  /** 单次 Agent 调用的绝对时长上限；不会被活动刷新。 */
  agentTimeoutMs: number;
  agentCleanupTimeoutMs: number;
  maxAttemptsPerRound: number;
  maxManualRecoveries: number;
  confirmation: ConfirmationPolicy;
}

export interface RunFailure {
  code: FailureCode;
  message: string;
  retryable: boolean;
}

export interface OrchestrationRun {
  id: string;
  topicId: string;
  status: RunStatus;
  plan: readonly RoundPlan[];
  policy: OrchestrationPolicy;
  nextRoundIndex: number;
  currentAttempt: number;
  manualRecoveriesUsed: number;
  confirmedGates: readonly string[];
  pendingGateId?: string;
  activeAgentId?: string;
  stopReason?: StopReason;
  failure?: RunFailure;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRunInput {
  topicId: string;
  plan: readonly RoundPlan[];
  policy: OrchestrationPolicy;
  /**
   * 可选：由存储在插入 Run 的同一事务内按轮次原子 ensure 并回填 runtimeBindingId，
   * 彻底消除跨连接并发压缩关闭 idle Binding 与插入 Run 之间的窗口。
   */
  ensureRuntimeBindings?: readonly EnsureRuntimeBindingInput[];
}

export interface CouncilPublicMessage {
  id: string;
  topicId: string;
  actorId: ActorId;
  kind: MessageKind;
  content: string;
  memoryExcerpt?: true;
  batchReply?: true;
  createdAt: string;
}

export interface CouncilTopicContext {
  topicId: string;
  title: string;
  question: string;
  constraints: readonly string[];
  projectPath?: string;
  messages: readonly CouncilPublicMessage[];
  compaction?: { beforeChars: number; afterChars: number };
}

export type RuntimeBindingStatus =
  | "starting"
  | "ready"
  | "thinking"
  | "streaming"
  | "idle"
  | "interrupted"
  | "closing"
  | "closed";

export type RuntimeTransportKind =
  | "claude-resume"
  | "codex-resume"
  | "acp"
  | "openai-tool-loop"
  | "openai-sessionless";

export interface RuntimeBindingCursor {
  createdAt: string;
  messageId: string;
}

export interface RuntimeBinding {
  id: string;
  topicId: string;
  agentId: string;
  actorId: ActorId;
  providerId: string;
  bindingRevision: string;
  agentConfigRevision: number;
  providerConfigRevision: number;
  projectPath?: string;
  transportKind: RuntimeTransportKind;
  sessionId?: string;
  cursor?: RuntimeBindingCursor;
  status: RuntimeBindingStatus;
  stateVersion: number;
  epoch: number;
  processInstanceId?: string;
  lastActivityAt: string;
  closeReason?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface EnsureRuntimeBindingInput {
  topicId: string;
  agentId: string;
  actorId: ActorId;
  providerId: string;
  bindingRevision: string;
  agentConfigRevision: number;
  providerConfigRevision: number;
  transportKind: RuntimeTransportKind;
  processInstanceId: string;
}

export interface ListRuntimeBindingsInput {
  topicId: string;
  includeClosed?: boolean;
}

export interface RuntimeBindingLease {
  bindingId: string;
  ownerId: string;
  token: string;
  epoch: number;
  expiresAtMs: number;
}

export interface ClaimRuntimeBindingLeaseInput {
  bindingId: string;
  ownerId: string;
  ttlMs: number;
  processInstanceId: string;
}

export interface RenewRuntimeBindingLeaseInput {
  lease: RuntimeBindingLease;
  ttlMs: number;
}

export interface TransitionRuntimeBindingInput {
  lease: RuntimeBindingLease;
  expectedStateVersion: number;
  status: RuntimeBindingStatus;
  processInstanceId?: string;
  sessionId?: string;
  clearSession?: boolean;
  closeReason?: string;
}

/** 同题盲答的上下文屏蔽条件：since（Run 创建时间）之后由 actorIds 发出的消息不进本次上下文。 */
export interface BlindContextFilter {
  since: string;
  actorIds: readonly string[];
}

export interface RuntimeBindingInvocationContext {
  binding: RuntimeBinding;
  topic: CouncilTopicContext;
  firstTurn: boolean;
  consumedCursor?: RuntimeBindingCursor;
}

export interface FinalizeRuntimeBindingCloseInput {
  bindingId: string;
  expectedStateVersion: number;
  processInstanceId?: string;
  closeReason?: string;
}

export interface ListRunsForTopicInput {
  topicId: string;
  limit: number;
  offset: number;
}

export interface ListRestartCandidatesInput {
  limit: number;
  offset: number;
}

export interface PaginatedRuns {
  total: number;
  count: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  runs: readonly OrchestrationRun[];
}

/** 只包含执行所有权凭据；不得通过 REST 或日志公开。 */
export interface RunLease {
  runId: string;
  ownerId: string;
  token: string;
  epoch: number;
  expiresAtMs: number;
}

export interface ClaimRunLeaseInput {
  runId: string;
  ownerId: string;
  ttlMs: number;
}

export interface RenewRunLeaseInput {
  lease: RunLease;
  ttlMs: number;
}

export interface ExecutionLeaseRequest {
  ownerId: string;
  ttlMs: number;
  renewIntervalMs: number;
}

export type RestartDisposition =
  | "resume_running"
  | "fail_interrupted_agent"
  | "await_user"
  | "ignore";

export interface AgentInvocation {
  /** 仅注入当前适配器的个人档案，不参与工具授权和提交目标解析。 */
  personaContext?: (availableChars: number) => string;
  runId: string;
  topicId: string;
  roundNumber: number;
  attempt: number;
  adapterId: string;
  actorId: ActorId;
  runtimeBindingId: string;
  requestMessageId?: string;
  sessionId?: string;
  firstTurn: boolean;
  instruction: string;
  messageKind: MessageKind;
  context: CouncilTopicContext;
}

export interface AgentInvocationOptions {
  signal: AbortSignal;
  /** 不公开内容，只通知编排器本地 Runtime 仍有进展。 */
  notifyActivity?: () => void;
  notifyStreaming?: () => void;
  runtimeEvents?: import("./runtime/contracts.js").RuntimeEventSink;
}

export interface AgentResult {
  content: string;
  sessionId?: string;
}

export interface RoundCommitInput {
  expectedVersion: number;
  lease: RunLease;
  bindingLease: RuntimeBindingLease;
  run: OrchestrationRun;
  bindingSessionId?: string;
  consumedCursor?: RuntimeBindingCursor;
  message: {
    topicId: string;
    actorId: ActorId;
    kind: MessageKind;
    content: string;
  };
}

export interface RoundCommitResult {
  run: OrchestrationRun;
  message: CouncilPublicMessage;
}

export interface ApproveGateInput {
  runId: string;
  expectedGateId: string;
  expectedVersion: number;
  approvalId: string;
  approvedByActorId: ActorId;
}

export interface ApproveGateResult {
  run: OrchestrationRun;
  applied: boolean;
}
