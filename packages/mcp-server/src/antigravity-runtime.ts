/** 显式委派走 Google 官方 agy 的无头协议。只记录工具计数、会话 ID 和脱敏错误。 */
import { EXECUTION_DEFAULTS } from "./config.js";
import { nativeSessionId, type NativeRuntimeProgressListener } from "./native-runtime-progress.js";
import { normalizeCliOption, ProcessTimeoutError, runBoundedProcess } from "./process-utils.js";
import { JsonLineDecoder } from "./runtime-stream.js";
import type { DelegationRuntimeInput } from "./orchestration/delegation-runtime-stage.js";
import type { CouncilConfig } from "./types.js";

export class AntigravityRuntimeError extends Error {
  constructor(readonly diagnosticCode: string, message: string) { super(message); }
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function failure(result: Record<string, unknown> | undefined, stderr: string) {
  // 上游信息只用于分类；拒绝的命令可能含路径或凭据，不能返回给调用方。
  const reason = [result?.status, result?.error, stderr].filter(v => typeof v === "string").join(" ");
  if (/quota|resource_exhausted|insufficient credits/i.test(reason))
    return new AntigravityRuntimeError("quota_exhausted", "Antigravity 账号配额已用尽。");
  if (/unauthenticated|unauthorized|not logged in|sign in|\b401\b/i.test(reason))
    return new AntigravityRuntimeError("authentication_failed", "Antigravity 需要通过官方 CLI 登录。");
  if (/model.{0,50}(unavailable|not found|not supported)|invalid model/i.test(reason))
    return new AntigravityRuntimeError("model_unavailable", "Antigravity 当前账号无法使用所选模型。");
  if (Array.isArray(result?.denied_actions) && result.denied_actions.length)
    return new AntigravityRuntimeError("permission_denied", "Antigravity 拒绝了任务要求的工具操作，请检查任务和工作区权限。");
  return new AntigravityRuntimeError("invalid_result", "Antigravity 未返回有效的任务结果。");
}

export class AntigravityRuntime {
  constructor(private readonly config: CouncilConfig) {}

  async generate(input: DelegationRuntimeInput, onProgress: NativeRuntimeProgressListener) {
    if (input.mcpServers || input.permissionProfile === "danger_full_access") {
      throw new AntigravityRuntimeError("permission_denied", "Antigravity 委派支持工作区执行和只读审核。");
    }
    const option = (value?: string) => normalizeCliOption(value, /^[a-zA-Z0-9._:-]{1,200}$/u,
      () => new Error("Antigravity 模型或会话 ID 无效。"));
    const model = option(input.agent.model);
    const session = option(input.sessionId);
    const write = input.stage === "execution" && input.permissionProfile === "workspace_write";
    const settings = { allowNonWorkspaceAccess: false, toolPermission: write ? "proceed-in-sandbox" : "strict" };
    const args = ["--sandbox", "--mode", write ? "accept-edits" : "plan", "--settings", JSON.stringify(settings),
      "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json",
      ...(model ? ["--model", model] : []), ...(session ? ["--conversation", session] : [])];
    let result: Record<string, unknown> | undefined;
    const toolSteps = new Set<number>();
    const decoder = new JsonLineDecoder(value => {
      if (!record(value)) return;
      if (value.event === "init") onProgress({ toolCalls: 0 });
      const step = value.step_update;
      if (value.event === "step_update" && record(step) && step.step_type === "tool"
        && typeof step.step_index === "number" && !toolSteps.has(step.step_index)) {
        toolSteps.add(step.step_index);
        const lastTool = nativeSessionId(step.tool_name);
        onProgress({ toolCalls: toolSteps.size, ...(lastTool ? { lastTool } : {}) });
      }
      if (value.event === "result" && record(value.result)) result = value.result;
    });
    // 无头调用不能弹窗确认。优先使用原生文件工具，终端只用于需要沙箱的验证。
    const prompt = write ? input.prompt + "\n请优先用工作区文件工具读取和编辑相对路径，验证只能在当前工作区沙箱内执行。"
      : input.prompt;
    const completed = await runBoundedProcess({
      command: this.config.antigravityCommand ?? "agy", args, cwd: input.cwd, signal: input.signal,
      input: JSON.stringify({ event: "user", message: { content: prompt } }) + "\n",
      timeoutMs: this.config.delegationExecutionTimeoutMs ?? EXECUTION_DEFAULTS.timeoutMs, killGraceMs: this.config.acpKillGraceMs,
      maxOutputChars: this.config.maxOutputChars, stdoutOverflow: "truncate",
      maxTotalOutputChars: this.config.cliMaxStreamChars, onStdoutChunk: chunk => decoder.push(chunk),
      messages: { aborted: "Antigravity 已取消。", timeout: "Antigravity 调用超时。", outputLimit: "Antigravity 输出超过上限。",
        commandNotFound: "Antigravity 官方 agy 命令未安装。", spawnFailed: "Antigravity 无法启动。" },
    }).catch((error: unknown) => {
      if (error instanceof ProcessTimeoutError) throw new AntigravityRuntimeError("timeout", error.message);
      throw error;
    });
    decoder.flush();
    if (completed.exitCode !== 0 || result?.status !== "SUCCESS" || typeof result.response !== "string" || !result.response.trim()) {
      throw failure(result, completed.stderr);
    }
    if (result.response.length > this.config.maxOutputChars)
      throw new AntigravityRuntimeError("final_output_limit", "Antigravity 最终回复超过上限。");
    const sessionId = nativeSessionId(result.conversation_id);
    onProgress({ toolCalls: toolSteps.size, ...(sessionId ? { sessionId } : {}),
      ...(Number.isSafeInteger(result.num_turns) ? { turnsUsed: Number(result.num_turns) } : {}) });
    return { content: result.response, ...(sessionId ? { sessionId } : {}) };
  }
}
