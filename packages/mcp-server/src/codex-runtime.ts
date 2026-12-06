/**
 * @input  依赖：公开 prompt、隔离用户配置的 Codex CLI JSONL 增量传输、可选 AbortSignal 与 Codex 生图配置
 * @output 导出：CodexRuntime（讨论/委派 generate、可用性与生图探针 checkAvailability、生图 generateImages）、
 *         CodexAvailability/CodexImageCapability、生图输入输出类型、独立事件流/最终回复限额、脱敏失败分类（生图超时点名 COUNCIL_CODEX_IMAGE_TIMEOUT_MS、事件流静默超过 COUNCIL_CODEX_IMAGE_IDLE_TIMEOUT_MS 判定卡住，分别以诊断码 IMAGE_TIMEOUT_DIAGNOSTIC / IMAGE_STALLED_DIAGNOSTIC 与其它失败区分）
 * @pos    分离公开消息/过程事件与最终正文上限、讨论强制只读、显式委派才可写、生图走独立 workspace-write 沙箱的 Codex 运行边界；
 *         --ignore-user-config 之后只追加 Worker 团队 Lead 委派显式传入的 mcpServers（exec 与 resume 都带）；
 *         讨论区引用的图片以逐个 `--image <绝对路径>` 附带（exec 与 resume 都支持）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 * 早期会话和去重工具进度回调，不依赖保留输出窗口
 */

import { NativeRuntimeProgressTracker, type NativeRuntimeProgressListener } from "./native-runtime-progress.js";
import { codexMcpConfigArgs, type RuntimeMcpServers } from "./runtime-mcp-servers.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import {
  buildCodexImageArgs,
  evaluateCodexImageFeature,
  overridesModelProvider,
  validateCodexImageInput,
  type CodexImageCapability,
  type CodexImageGenerationInput,
  type CodexImageGenerationResult,
} from "./codex-image-runtime.js";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertRuntimeTimers,
  makeAbortError,
  normalizeCliOption,
  ProcessOutputLimitError,
  ProcessTimeoutError,
  runBoundedProcess,
  type BoundedProcessMessages,
  type ProcessResult,
} from "./process-utils.js";
import {
  JsonLineDecoder,
  type RuntimeTextListener,
} from "./runtime-stream.js";
import type { CodexResponse, CouncilConfig } from "./types.js";
import type { AgentPermissionProfile } from "./agent-execution-policy.js";
import { logger } from "./logger.js";

export type {
  CodexImageCapability,
  CodexImageGenerationInput,
  CodexImageGenerationResult,
} from "./codex-image-runtime.js";

type CodexRuntimeConfig = Pick<
  CouncilConfig,
  | "codexCommand"
  | "codexArgs"
  | "codexSandboxMode"
  | "codexTimeoutMs"
  | "codexKillGraceMs"
  | "maxOutputChars"
  | "cliMaxStreamChars"
  | "codexImageEnabled"
  | "codexImageSandboxMode"
>;

export interface CodexRuntimeInput {
  reasoningEffort?: string;
  prompt: string;
  cwd: string;
  sessionId?: string;
  model?: string;
  signal?: AbortSignal;
  onActivity?: () => void;
  onProgress?: NativeRuntimeProgressListener;
  onTextEvent?: RuntimeTextListener;
  /** 仅显式任务委派传入；普通讨论省略后固定为 read_only。 */
  permissionProfile?: AgentPermissionProfile;
  /** 仅 Worker 团队 Lead 委派传入；省略时不注入任何 MCP。 */
  mcpServers?: RuntimeMcpServers;
  /** 随提示词附带的本机图片绝对路径（讨论区 council-asset 引用解析而来）；exec 与 exec resume 都用 `--image`。 */
  imagePaths?: readonly string[];
}

export interface CodexAvailability {
  available: boolean;
  authenticated: boolean;
  version?: string;
  authMethod?: string;
  error?: string;
  /** 生图探针结论；随可用性检查一起缓存，失败只给诊断码不抛出。 */
  imageGeneration: CodexImageCapability;
}

export class CodexRuntimeError extends Error {
  override readonly name = "CodexRuntimeError";

  constructor(
    message: string,
    readonly retryable: boolean,
    readonly diagnosticCode: string,
  ) {
    super(message);
  }
}

const ABORT_MESSAGE = "Codex 调用已取消。";

const PROCESS_MESSAGES: BoundedProcessMessages = {
  aborted: ABORT_MESSAGE,
  timeout: "Codex 调用超时，请缩小议题或调整 COUNCIL_CODEX_TIMEOUT_MS。",
  outputLimit: "Codex 输出超过配置上限，请缩小问题或提高 COUNCIL_MAX_OUTPUT_CHARS。",
  commandNotFound: "找不到 Codex 可执行程序，请安装 CLI 或设置 COUNCIL_CODEX_COMMAND。",
  spawnFailed: "无法启动 Codex，请检查可执行权限和项目目录配置。",
};

/** 生图超过 COUNCIL_CODEX_IMAGE_TIMEOUT_MS 被终止时 CodexRuntimeError 的诊断码。 */
export const IMAGE_TIMEOUT_DIAGNOSTIC = "image_timeout";
/** 生图事件流静默超过 COUNCIL_CODEX_IMAGE_IDLE_TIMEOUT_MS（上游请求挂住）被终止时的诊断码。 */
export const IMAGE_STALLED_DIAGNOSTIC = "image_stalled";

/** 生图走 COUNCIL_CODEX_IMAGE_TIMEOUT_MS，超时文案要点名它而不是普通调用的超时项；真实生图每张约需 1 分钟。 */
const IMAGE_PROCESS_MESSAGES: BoundedProcessMessages = {
  ...PROCESS_MESSAGES,
  timeout: "Codex 生图超时（COUNCIL_CODEX_IMAGE_TIMEOUT_MS），请减少交付物张数或调大该超时。",
  idle: "Codex 生图长时间没有任何输出（COUNCIL_CODEX_IMAGE_IDLE_TIMEOUT_MS），判定卡住已终止，可直接恢复重试。",
};

// 实测（codex-cli 0.144.6）：--json 事件流首行为
// {"type":"thread.started","thread_id":"<uuid>"}，最终回复出现在
// {"type":"item.completed","item":{"type":"agent_message","text":"..."}}。
interface CodexEventItem {
  type?: unknown;
  text?: unknown;
}

interface CodexEvent {
  type?: unknown;
  thread_id?: unknown;
  item?: CodexEventItem;
  delta?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEvents(stdout: string): CodexEvent[] {
  const events: CodexEvent[] = [];
  for (const line of stdout.split("\n")) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        events.push(parsed as CodexEvent);
      }
    } catch {
      // 忽略被输出上限截断或混入提示文本的行，其余事件仍然可用。
    }
  }
  return events;
}

function extractSessionId(events: CodexEvent[]): string | undefined {
  for (const event of events) {
    if (event.type === "thread.started" && typeof event.thread_id === "string") {
      const threadId = event.thread_id;
      if (/^[A-Za-z0-9._:-]{1,200}$/.test(threadId)) {
        return threadId;
      }
    }
  }
  return undefined;
}

function extractLastAgentMessage(events: CodexEvent[]): string {
  let latest = "";
  for (const event of events) {
    if (
      event.type === "item.completed" &&
      isRecord(event.item) &&
      event.item.type === "agent_message" &&
      typeof event.item.text === "string" &&
      event.item.text.trim()
    ) {
      latest = event.item.text.trim();
    }
  }
  return latest;
}

function observeCodexEvent(value: unknown, listener: RuntimeTextListener): void {
  if (!isRecord(value)) {
    return;
  }
  if (
    value.type === "item.started"
    && isRecord(value.item)
    && value.item.type === "agent_message"
  ) {
    listener({ operation: "reset" });
    return;
  }
  if (
    (value.type === "item.agent_message.delta" || value.type === "agent_message_delta")
    && typeof value.delta === "string"
    && value.delta
  ) {
    listener({ operation: "append", content: value.delta });
    return;
  }
  if (
    value.type === "item.completed"
    && isRecord(value.item)
    && value.item.type === "agent_message"
    && typeof value.item.text === "string"
    && value.item.text.trim()
  ) {
    listener({ operation: "replace", content: value.item.text });
  }
}

function loginError(): CodexRuntimeError {
  return new CodexRuntimeError(
    "Codex CLI 未登录。请先运行一次 codex login，再重试自动顾问调用。",
    false,
    "authentication_failed",
  );
}

function looksLikeLoginFailure(result: ProcessResult): boolean {
  return /not\s+logged\s+in|codex\s+login|unauthorized|401/i.test(
    `${result.stdout}\n${result.stderr}`,
  );
}

function classifyProcessFailure(result: ProcessResult): CodexRuntimeError {
  if (looksLikeLoginFailure(result)) {
    return loginError();
  }
  const output = `${result.stdout}\n${result.stderr}`;
  if (
    /(?:429|rate.?limit|temporar(?:y|ily)|overloaded|try again|service unavailable|connection|network|timed?\s*out)/i
      .test(output)
  ) {
    return new CodexRuntimeError(
      "Codex 服务暂时不可用或请求受限，可使用“恢复”稍后重试。",
      true,
      `transient_exit_${String(result.exitCode ?? "signal")}`,
    );
  }
  if (
    /(?:model[^\n]*(?:not found|unsupported|unavailable|permission|access)|does not have access[^\n]*model)/i
      .test(output)
  ) {
    return new CodexRuntimeError(
      "Codex 模型不可用或当前账号无权限，请检查 COUNCIL_CODEX_MODEL。",
      false,
      `model_unavailable_${String(result.exitCode ?? "signal")}`,
    );
  }
  return new CodexRuntimeError(
    "Codex 进程异常退出，可使用“恢复”重试。",
    true,
    `unknown_exit_${String(result.exitCode ?? "signal")}`,
  );
}

function normalizeSessionId(sessionId: string | undefined): string | undefined {
  return normalizeCliOption(
    sessionId,
    /^[A-Za-z0-9._:-]+$/,
    () => new Error("Codex session ID 格式无效。"),
  );
}

function normalizeModel(model: string | undefined): string | undefined {
  return normalizeCliOption(
    model,
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/,
    () => new Error("Codex model 格式无效。"),
  );
}

export class CodexRuntime {
  constructor(private readonly config: CodexRuntimeConfig) {
    if (config.codexSandboxMode !== "read-only") {
      throw new Error("CodexRuntime 只允许 read-only 沙箱模式。");
    }
    assertRuntimeTimers(
      config.codexTimeoutMs,
      config.codexKillGraceMs,
      "CodexRuntime 定时器配置无效。",
    );
  }

  #lastImageDiagnostic: string | undefined;

  async #run(
    args: string[],
    input: string,
    cwd?: string,
    signal?: AbortSignal,
    onStdoutChunk?: (chunk: string) => void,
    maxTotalOutputChars?: number,
    timeoutMs: number = this.config.codexTimeoutMs,
    messages: BoundedProcessMessages = PROCESS_MESSAGES,
    idleTimeoutMs?: number,
  ): Promise<ProcessResult> {
    try {
      return await runBoundedProcess({
        command: this.config.codexCommand,
        args: [...this.config.codexArgs, ...args],
        input,
        ...(cwd ? { cwd } : {}),
        ...(signal ? { signal } : {}),
        timeoutMs,
        ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
        killGraceMs: this.config.codexKillGraceMs,
        maxOutputChars: this.config.maxOutputChars,
        stdoutOverflow: "truncate",
        ...(onStdoutChunk ? { onStdoutChunk } : {}),
        ...(maxTotalOutputChars ? { maxTotalOutputChars } : {}),
        messages,
      });
    } catch (error) {
      if (error instanceof ProcessOutputLimitError && maxTotalOutputChars !== undefined) {
        throw new CodexRuntimeError(
          `Codex 执行事件流超过配置上限（已接收 ${error.receivedChars} 字符，上限 ${error.limitChars}）。请调整 COUNCIL_CLI_MAX_STREAM_CHARS。`,
          false,
          "stream_output_limit",
        );
      }
      throw error;
    }
  }

  async checkAvailability(): Promise<CodexAvailability> {
    const probeTimeoutMs = Math.min(10_000, this.config.codexTimeoutMs);
    try {
      const versionResult = await this.#run(
        ["--version"],
        "",
        undefined,
        undefined,
        undefined,
        undefined,
        probeTimeoutMs,
      );
      if (versionResult.exitCode !== 0) {
        throw new Error("Codex 版本检查失败。");
      }
      // 实测：已登录时 `codex login status` 以 0 退出，并把 "Logged in using ..."
      // 写到 stderr；未登录时以非零码退出。据此判定认证状态，不解析内部细节。
      const loginResult = await this.#run(
        ["login", "status"],
        "",
        undefined,
        undefined,
        undefined,
        undefined,
        probeTimeoutMs,
      );
      const authenticated = loginResult.exitCode === 0;
      const authMethod = /logged in using (.+)/i
        .exec(`${loginResult.stdout}\n${loginResult.stderr}`)?.[1]
        ?.trim();
      const imageGeneration = authenticated
        ? await this.#probeImageGeneration()
        : { available: false, diagnosticCode: "not_authenticated" };
      this.#recordImageDiagnostic(imageGeneration);
      return {
        available: true,
        authenticated,
        imageGeneration,
        version: versionResult.stdout.trim() || "unknown",
        ...(authenticated && authMethod ? { authMethod } : {}),
        ...(!authenticated
          ? { error: "Codex CLI 尚未登录；自动顾问模式需要先运行一次 codex login。" }
          : {}),
      };
    } catch (error) {
      return {
        available: false,
        authenticated: false,
        imageGeneration: { available: false, diagnosticCode: "runtime_unavailable" },
        error: error instanceof Error ? error.message : "Codex 可用性检查失败。",
      };
    }
  }

  /**
   * 生图探针：配置开关 → Council 传参是否改写 Provider → `codex features list`。
   * 只有本机登录的 OpenAI Provider 才挂 image 工具，指向自建中转时生图会静默消失，
   * 所以宁可判不可用也不假设可用。任何异常都折叠成诊断码，绝不影响讨论可用性。
   */
  async #probeImageGeneration(): Promise<CodexImageCapability> {
    if (this.config.codexImageEnabled !== true) {
      return { available: false, diagnosticCode: "disabled" };
    }
    if (overridesModelProvider(this.config.codexArgs)) {
      return { available: false, diagnosticCode: "provider_overridden" };
    }
    try {
      const result = await this.#run(
        ["features", "list"],
        "",
        undefined,
        undefined,
        undefined,
        undefined,
        Math.min(10_000, this.config.codexTimeoutMs),
      );
      if (result.exitCode !== 0) {
        return { available: false, diagnosticCode: "features_failed" };
      }
      return evaluateCodexImageFeature(result.stdout);
    } catch {
      return { available: false, diagnosticCode: "features_failed" };
    }
  }

  /** 探针结论按 TTL 反复刷新；只在结论变化时记一条诊断，避免日志被轮询刷屏。 */
  #recordImageDiagnostic(capability: CodexImageCapability): void {
    const code = capability.available ? "available" : capability.diagnosticCode ?? "unknown";
    if (code === this.#lastImageDiagnostic) {
      return;
    }
    this.#lastImageDiagnostic = code;
    logger.info("codex-runtime", `Codex 生图探针：image_generate=${code}`);
  }

  /**
   * 生图调用：独立 workspace-write 沙箱、显式 `--enable image_generation`、`--output-schema`
   * 约束最终清单、`-o` 落最终消息、`-i` 附参考图。调用方（图像委派）负责准备 worktree、
   * schema 文件与参考图拷贝，并在调用前确认执行者 granted 含 image_generate。
   */
  async generateImages(input: CodexImageGenerationInput): Promise<CodexImageGenerationResult> {
    if (this.config.codexImageEnabled !== true) {
      throw new CodexRuntimeError(
        "Codex 生图已被 COUNCIL_CODEX_IMAGE_ENABLED 关闭。",
        false,
        "image_disabled",
      );
    }
    if (this.config.codexImageSandboxMode !== "workspace-write") {
      throw new CodexRuntimeError(
        "Codex 生图沙箱必须为 workspace-write。",
        false,
        "image_sandbox_invalid",
      );
    }
    try {
      validateCodexImageInput(input);
    } catch (error) {
      throw new CodexRuntimeError(
        error instanceof Error ? error.message : "Codex 生图输入无效。",
        false,
        "image_input_invalid",
      );
    }
    const model = normalizeModel(input.model);
    const args = buildCodexImageArgs({ ...input, ...(model ? { model } : {}) });
    let threadId: string | undefined;
    const progress = new NativeRuntimeProgressTracker("codex", input.onEvent);
    const decoder = new JsonLineDecoder((value) => {
      // thread_id 在流里直接捕获：stdout 只保留首尾窗口，长事件流里首行可能被截掉。
      if (
        !threadId
        && isRecord(value)
        && value.type === "thread.started"
        && typeof value.thread_id === "string"
        && /^[A-Za-z0-9._:-]{1,200}$/.test(value.thread_id)
      ) {
        threadId = value.thread_id;
      }
      progress.observe(value);
      input.onActivity?.();
    });
    let result: ProcessResult;
    try {
      result = await this.#run(
        args,
        input.prompt,
        input.worktreeDir,
        input.signal,
        (chunk) => decoder.push(chunk),
        this.config.cliMaxStreamChars,
        input.timeoutMs,
        IMAGE_PROCESS_MESSAGES,
        input.idleTimeoutMs,
      );
    } catch (error) {
      // 超时与卡住单独标码：图像执行据此收回输出目录里已画好的产物（卡住且一张没有时先重试），而不是整轮作废。
      if (error instanceof ProcessTimeoutError) {
        throw new CodexRuntimeError(
          error.message,
          true,
          error.kind === "idle" ? IMAGE_STALLED_DIAGNOSTIC : IMAGE_TIMEOUT_DIAGNOSTIC,
        );
      }
      throw error;
    }
    decoder.flush();
    if (input.signal?.aborted) {
      throw makeAbortError(ABORT_MESSAGE);
    }
    if (result.exitCode !== 0) {
      throw classifyProcessFailure(result);
    }
    const events = parseEvents(result.stdout);
    threadId ??= extractSessionId(events);
    if (!threadId) {
      throw new CodexRuntimeError(
        "Codex 生图没有返回会话标识，无法定位产物，可使用“恢复”重试。",
        true,
        "missing_thread_id",
      );
    }
    const lastMessage =
      (await readFile(input.lastMessagePath, "utf8").catch(() => "")).trim()
      || extractLastAgentMessage(events);
    if (!lastMessage) {
      throw new CodexRuntimeError(
        "Codex 生图没有返回最终清单，可使用“恢复”重试。",
        true,
        "empty_response",
      );
    }
    if (lastMessage.length > this.config.maxOutputChars) {
      throw new CodexRuntimeError(
        `Codex 生图清单超过 ${this.config.maxOutputChars} 字符，请减少单次交付数量或调整 COUNCIL_MAX_OUTPUT_CHARS。`,
        false,
        "final_output_limit",
      );
    }
    return { threadId, lastMessage };
  }

  async generate(input: CodexRuntimeInput): Promise<CodexResponse> {
    const model = normalizeModel(input.model);
    const sessionId = normalizeSessionId(input.sessionId);
    const permissionProfile = input.permissionProfile ?? "read_only";
    const sandboxMode = permissionProfile === "read_only" ? "read-only" : "workspace-write";
    const dangerArgs = permissionProfile === "danger_full_access"
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : [];
    const scratchDir = await mkdtemp(path.join(tmpdir(), "council-codex-"));
    const lastMessageFile = path.join(scratchDir, "last-message.txt");
    try {
      // resume 子命令没有 --sandbox/--cd 选项，只读沙箱改由 --config 覆盖强制；
      // 新会话则直接用 --sandbox，两条路径均不允许写盘。
      const args = sessionId
        ? [
            "exec",
            "resume",
            sessionId,
            ...dangerArgs,
            ...(permissionProfile === "danger_full_access"
              ? []
              : ["--config", `sandbox_mode="${sandboxMode}"`]),
          ]
        : [
            "exec",
            ...dangerArgs,
            ...(permissionProfile === "danger_full_access" ? [] : ["--sandbox", sandboxMode]),
            "--cd",
            input.cwd,
          ];
      // 只读沙箱管不到 MCP 工具的外部副作用。`mcp_servers={}` 只是 TOML 深合并，
      // 不会删除用户已有的 Council MCP；实测会让后台 Codex 自行发帖，随后编排器
      // 再提交最终正文，形成同轮双写。Codex CLI 0.149.1 的此开关保留 CODEX_HOME
      // 认证，但完全跳过用户 config.toml，新会话与 resume 都必须带上。
      args.push("--ignore-user-config");
      if (input.reasoningEffort) args.push("--config", `model_reasoning_effort=${JSON.stringify(input.reasoningEffort)}`);
      // 用户配置已整体跳过；团队 Lead 需要的 Council MCP 以 --config 覆盖逐项注入。
      args.push(...codexMcpConfigArgs(input.mcpServers));
      // `codex exec -i` 附带首轮图片、`codex exec resume -i` 附带续轮图片（Codex CLI 0.173 两者均支持）。
      // 每张图单独一个 --image，且紧跟其后的是旗标，避免多值参数吞掉后续位置参数。
      for (const imagePath of input.imagePaths ?? []) {
        if (!path.isAbsolute(imagePath)) throw new Error("Codex 附图路径必须是绝对路径。");
        args.push("--image", imagePath);
      }
      args.push(
        "--skip-git-repo-check",
        "--json",
        "--output-last-message",
        lastMessageFile,
        ...(model ? ["--model", model] : []),
        "-",
      );
      const progress = new NativeRuntimeProgressTracker("codex", input.onProgress);
      const decoder = new JsonLineDecoder((value) => {
        progress.observe(value);
        input.onActivity?.();
        if (input.onTextEvent) observeCodexEvent(value, input.onTextEvent);
      });
      const result = await this.#run(
        args,
        input.prompt,
        input.cwd,
        input.signal,
        decoder ? (chunk) => decoder.push(chunk) : undefined,
        this.config.cliMaxStreamChars,
      );
      decoder?.flush();
      if (input.signal?.aborted) {
        throw makeAbortError(ABORT_MESSAGE);
      }
      if (result.exitCode !== 0) {
        throw classifyProcessFailure(result);
      }
      const events = parseEvents(result.stdout);
      const content =
        (await readFile(lastMessageFile, "utf8").catch(() => "")).trim() ||
        extractLastAgentMessage(events);
      if (!content) {
        throw new CodexRuntimeError(
          "Codex 没有返回可用内容，可使用“恢复”重试。",
          true,
          "empty_response",
        );
      }
      if (content.length > this.config.maxOutputChars) {
        throw new CodexRuntimeError(
          `Codex 最终回复超过 ${this.config.maxOutputChars} 字符，请缩短交付摘要或调整 COUNCIL_MAX_OUTPUT_CHARS。`,
          false,
          "final_output_limit",
        );
      }
      const threadId = progress.snapshot.sessionId ?? extractSessionId(events);
      return {
        content,
        ...(threadId ? { sessionId: threadId } : {}),
      };
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {
        // 临时目录清理失败不得覆盖生成结果或原始错误。
      });
    }
  }
}
