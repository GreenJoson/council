/**
 * @input  CLI/兼容 API Runtime、当前阶段、私有委派仓储与可选 mcpServers（仅 Worker 团队 Lead 执行阶段传入）
 * @output 持久进度、会话与准确终止原因
 * @pos    仅只读瞬态失败重试，写入与预算暂停不自动重放
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */
import { personaContext } from "../agent-persona.js";
import type { AntigravityRuntime } from "../antigravity-runtime.js";
import { setTimeout as retryDelay } from "node:timers/promises";
import type { AgentPermissionProfile } from "../agent-execution-policy.js";
import type { CompatibleDelegationRuntime } from "./compatible-delegation-runtime.js";
import type { ClaudeRuntime } from "../claude-runtime.js";
import type { CodexRuntime } from "../codex-runtime.js";
import type { AgentDefinition, ProviderProfile } from "../model-router-store.js";
import type { NativeRuntimeProgress } from "../native-runtime-progress.js";
import type { RuntimeMcpServers } from "../runtime-mcp-servers.js";
import { checkpointProgress, type DelegationPhase } from "./delegation-checkpoint.js";
import { delegationFailureCode } from "./delegation-recovery.js";
import type { WorkItemDelegationStore } from "./work-item-delegation-store.js";

export interface DelegationRuntimeInput {
  delegationId: string;
  stage: Exclude<DelegationPhase, "commit">;
  transportAttempt?: number;
  agent: AgentDefinition;
  prompt: string;
  cwd: string;
  sessionId?: string;
  permissionProfile: AgentPermissionProfile;
  signal: AbortSignal;
  /** 仅 Worker 团队 Lead 的执行阶段传入；其余阶段与委派保持无 MCP。 */
  mcpServers?: RuntimeMcpServers;
}
interface Dependencies {
  remote?: CompatibleDelegationRuntime;
  harness?: (input: DelegationRuntimeInput, onProgress: (event: NativeRuntimeProgress) => void) => Promise<{ content: string; sessionId: string }>;
  antigravity?: AntigravityRuntime;
  claude: ClaudeRuntime;
  codex: CodexRuntime;
  store: WorkItemDelegationStore;
  provider: ProviderProfile;
  maxContextChars: number;
  maxAttempts: number;
  retryDelayMs: number;
  record: (id: string, kind: string, data: Record<string, string | number>) => void;
  failureMessage: (error: unknown) => string;
}
export async function runDelegationRuntimeStage(input: DelegationRuntimeInput, deps: Dependencies): Promise<{ content: string; sessionId?: string }> {
  const { delegationId: id, stage } = input;
  const persona = personaContext(input.agent.persona, Math.min(2000, deps.maxContextChars - input.prompt.length - 2));
  const invocation = persona ? { ...input, prompt: input.prompt + "\n\n" + persona } : input;
  const now = new Date().toISOString();
  const initial = deps.store.getPrivate(id);
  if (!initial) throw new Error("任务委派不存在。");
  deps.store.update(id, { checkpoint: { ...initial.checkpoint, version: 1,
    progress: { phase: stage, phaseStartedAt: now, lastActivityAt: now } }, now });
  let observed: NativeRuntimeProgress = { toolCalls: 0 };
  let firstProgressMs: number | undefined;
  let savedSession: string | undefined;
  const onProgress = (progress: NativeRuntimeProgress) => {
    observed = progress;
    const current = deps.store.getPrivate(id);
    // 迟到事件不能覆盖取消或终结状态。
    if (!current || input.signal.aborted || ["failed", "cancelled", "approved"].includes(current.status)) return;
    const stamp = new Date().toISOString();
    deps.store.update(id, {
      checkpoint: { ...current.checkpoint, version: 1,
        progress: { ...checkpointProgress(stage, current.checkpoint?.progress, progress, stamp), firstProgressMs } },
      ...(progress.sessionId ? stage === "execution" ? { executorSessionId: progress.sessionId } : { supervisorSessionId: progress.sessionId } : {}), now: stamp,
    });
    if (progress.sessionId && savedSession !== progress.sessionId) {
      savedSession = progress.sessionId;
      deps.record(id, "session.checkpoint", { stage, sessionSaved: 1 });
    }
  };
  const startedAt = Date.now();
  const reportRuntimeProgress = (progress: NativeRuntimeProgress) => {
    if (input.signal.aborted) return;
    if (firstProgressMs === undefined) {
      firstProgressMs = Date.now() - startedAt;
      deps.record(id, "runtime.first_progress", { stage, firstProgressMs });
    }
    onProgress(progress);
  };
  deps.record(id, `${stage}.started`, { agentId: input.agent.id, model: input.agent.model,
    agentRevision: input.agent.configRevision, providerRevision: deps.provider.configRevision,
    promptBytes: Buffer.byteLength(invocation.prompt), permission: input.permissionProfile, transportAttempt: input.transportAttempt ?? 1 });
  try {
    const common = { prompt: invocation.prompt, cwd: input.cwd, signal: input.signal,
      permissionProfile: input.permissionProfile, onProgress: reportRuntimeProgress,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.agent.model ? { model: input.agent.model } : {}),
      ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}) };
    let result: { content: string; sessionId?: string };
    switch (deps.provider.protocol) {
      case "claude-cli":
        result = await deps.claude.generate({ ...common, purpose: stage,
          onCompaction: () => deps.record(id, "session.compacted", { stage }),
        });
        break;
      case "codex-cli": result = await deps.codex.generate({ ...common, reasoningEffort: input.agent.reasoningEffort }); break;
      case "acp":
        if (deps.provider.runtimeDefinitionId === "deepseek-harness" && deps.harness) {
          result = await deps.harness(invocation, reportRuntimeProgress);
          break;
        }
        if (deps.provider.runtimeDefinitionId !== "antigravity" || !deps.antigravity) throw new Error("当前 ACP Provider 不支持代码委派。");
        result = await deps.antigravity.generate(invocation, reportRuntimeProgress);
        break;
      case "openai-compatible":
        if (!deps.remote) throw new Error("Provider 的代码执行运行时未配置。");
        result = await deps.remote.generate(invocation, deps.provider, deps.store, reportRuntimeProgress,
          bodyBytes => deps.record(id, "model.request", { stage, bodyBytes }));
        break;
      default: throw new Error("Provider 不支持代码委派。");
    }
    // 兼容未在初始化事件提供 session 的旧 CLI。
    onProgress({ ...observed, ...(result.sessionId ? { sessionId: result.sessionId } : {}), stopReason: "success" });
    deps.record(id, `${stage}.completed`, { summary: result.content, elapsedMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    const code = delegationFailureCode(error);
    onProgress({ ...observed, stopReason: code });
    deps.record(id, `${stage}.failed`, { summary: deps.failureMessage(error), failureCode: code,
      elapsedMs: Date.now() - startedAt, toolCalls: observed.toolCalls,
      ...(observed.turnsUsed !== undefined ? { turnsUsed: observed.turnsUsed } : {}),
      ...(observed.turnLimit !== undefined ? { turnLimit: observed.turnLimit } : {}) });
    const attempt = input.transportAttempt ?? 1;
    if (input.permissionProfile === "read_only" && code === "transient_failure" && attempt < deps.maxAttempts && !input.signal.aborted) {
      await retryDelay(deps.retryDelayMs, undefined, { signal: input.signal });
      const { sessionId: _session, ...fresh } = input;
      return runDelegationRuntimeStage({ ...fresh, transportAttempt: attempt + 1 }, deps);
    }
    throw error;
  }
}
