/**
 * @input  依赖：原委派检查点、当前项目与受控 Git 执行器
 * @output 导出：失败分类（含图像委派 image_unavailable / outputs_missing / manifest_invalid），以及提交、草稿、审核修正中断的恢复前工作区验证
 * @pos    仅显式恢复；保留原目录与历史，HEAD 必须匹配最近已记录提交或基线；
 *         原工作区的对象库在委派根目录内（非 Git 项目原型的独立 Demo 仓库）时，以该仓库为源、不再要求项目是 Git 仓库
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */
import path from "node:path";
import { realpath } from "node:fs/promises";
import { OpenAICompatibleRuntimeError } from "../openai-compatible-runtime.js";
import { AntigravityRuntimeError } from "../antigravity-runtime.js";
import { ClaudeRuntimeError } from "../claude-runtime.js";
import { CodexRuntimeError } from "../codex-runtime.js";
import { CouncilConflictError } from "../errors.js";
import type { DelegationPrivateState } from "./work-item-delegation-store.js";
import { DelegationReviewError } from "./delegation-review.js";
import { DelegationExecutionCheckpointError } from "./delegation-execution-result.js";
import { DelegationImageError } from "./delegation-image-execution.js";
import { standaloneCommonDir } from "./delegation-standalone-workspace.js";

export function delegationFailureCode(error: unknown): string {
  if (error instanceof AntigravityRuntimeError) return error.diagnosticCode;
  if (error instanceof DelegationReviewError) return error.code;
  if (error instanceof DelegationImageError) return error.code;
  if (error instanceof DelegationExecutionCheckpointError) return error.code;
  if (error instanceof Error && error.name === "AbortError") return "cancelled";
  if (error instanceof OpenAICompatibleRuntimeError) {
    if (error.diagnosticCode === "authentication") return "authentication_failed";
    if (error.diagnosticCode === "rate_limited") return "rate_limited";
    if (error.retryable) return "transient_failure";
    return error.diagnosticCode;
  }
  if (error instanceof ClaudeRuntimeError || error instanceof CodexRuntimeError) {
    if (error.diagnosticCode === "stream_output_limit" || error.diagnosticCode === "final_output_limit"
      || ["max_turns_exhausted", "budget_exhausted", "permission_denied", "invalid_result"].includes(error.diagnosticCode)) {
      return error.diagnosticCode;
    }
    if (error.diagnosticCode.startsWith("authentication")) return "authentication_failed";
    if (error.diagnosticCode.startsWith("quota")) return "quota_exhausted";
    if (error.diagnosticCode.startsWith("model_unavailable")) return "model_unavailable";
    if (error.diagnosticCode.startsWith("transient")) return "transient_failure";
    if (error.diagnosticCode.includes("timeout")) return "timeout";
  }
  return "execution_failed";
}

export async function validateRecoveryCheckpoint(input: {
  previous: DelegationPrivateState;
  projectPath: string;
  worktreeRoot: string;
  git: (cwd: string, args: string[]) => Promise<string>;
}): Promise<{
  originalRoot: string; relativeProjectPath: string; baseCommit: string; headCommit: string; oldRoot: string;
  mode: "commit" | "workspace"; standalone: boolean;
}> {
  const { previous, git } = input;
  const headCommit = previous.headCommit ?? previous.baseCommit;
  let mode: "commit" | "workspace" = previous.headCommit ? "commit" : "workspace";
  if (!previous.worktreePath || !previous.baseCommit || !headCommit
    || !/^[a-f0-9]{40,64}$/u.test(previous.baseCommit) || !/^[a-f0-9]{40,64}$/u.test(headCommit)) {
    throw new CouncilConflictError("没有可验证的原工作区，请检查后重新委派。");
  }
  const managed = await realpath(input.worktreeRoot);
  const oldRoot = await realpath(previous.worktreePath);
  const contained = path.relative(managed, oldRoot);
  if (!contained || contained.startsWith("..") || path.isAbsolute(contained)) {
    throw new CouncilConflictError("恢复工作区不在 Council 管理目录内。");
  }
  const project = await realpath(input.projectPath);
  // 独立 Demo 仓库：对象库就在委派根目录内，源仓库是它所在目录；项目本身不是 Git 仓库，不参与比对。
  const standaloneCommon = await standaloneCommonDir({ root: oldRoot, worktreeRoot: managed, git });
  if (standaloneCommon && path.basename(standaloneCommon) !== ".git") {
    throw new CouncilConflictError("恢复工作区的仓库结构无效，请检查后重新委派。");
  }
  const originalRoot = standaloneCommon
    ? path.dirname(standaloneCommon)
    : (await git(project, ["rev-parse", "--show-toplevel"])).trim();
  const originalCommon = await realpath(path.resolve(originalRoot, (await git(originalRoot, ["rev-parse", "--git-common-dir"])).trim()));
  const oldCommon = await realpath(path.resolve(oldRoot, (await git(oldRoot, ["rev-parse", "--git-common-dir"])).trim()));
  if (oldCommon !== originalCommon || (await git(oldRoot, ["rev-parse", "HEAD"])).trim() !== headCommit) {
    throw new CouncilConflictError("恢复工作区或提交已经变化，请检查后重新委派。");
  }
  if (mode === "commit" && (await git(oldRoot, ["status", "--porcelain=v1"])).trim()) {
    // 只有可证明在写入/提交阶段中断的修正草稿可以接回；审核阶段的外来改动仍拒绝。
    if (!["execution", "commit"].includes(previous.checkpoint?.progress?.phase ?? "")) {
      throw new CouncilConflictError("原工作区有未提交改动；已保留文件，请先人工检查，不能自动恢复。");
    }
    mode = "workspace";
  }
  const base = (await git(oldRoot, ["merge-base", previous.baseCommit, headCommit])).trim();
  if (base !== previous.baseCommit) throw new CouncilConflictError("恢复提交不属于原始基线。");
  return {
    originalRoot,
    relativeProjectPath: standaloneCommon ? "" : path.relative(originalRoot, project),
    baseCommit: base, headCommit, oldRoot, mode, standalone: Boolean(standaloneCommon),
  };
}
