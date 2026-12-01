// PR 证据只来自项目 origin 对应的 GitHub 仓库。客户端只提交链接与目标分支。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logger } from "../logger.js";
import { z } from "zod/v4";
import type { CouncilDatabase } from "../database.js";
import { CouncilConflictError, CouncilValidationError } from "../errors.js";
import type { TaskDelivery, WorkItem } from "../types.js";

const run = promisify(execFile);
const linkPattern = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/iu;
const responseSchema = z.object({
  url: z.string(), state: z.enum(["OPEN", "MERGED", "CLOSED"]), isDraft: z.boolean(),
  baseRefName: z.string().min(1), mergedAt: z.string().datetime().nullable(),
  reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED", ""]).nullable(),
});
export interface PullRequestConfig { command: string; timeoutMs: number; intervalMs: number }
export interface DeliverySelection { mode: TaskDelivery["mode"]; target: string; urls: string[] }

export async function saveTaskDelivery(db: CouncilDatabase, id: string, version: number,
  selection: DeliverySelection, config?: PullRequestConfig, signal?: AbortSignal): Promise<WorkItem> {
  const task = db.getWorkItem(id);
  if (task.version !== version) throw new CouncilConflictError("任务已更新，请刷新后重试。");
  if (db.workItemHasChildren(id)) throw new CouncilValidationError("父任务由子任务汇总，请关联到具体子任务。");
  if (task.kind !== "code" || task.source === "pipeline") throw new CouncilValidationError("只有代码任务支持 PR 验收。");
  const delivery: TaskDelivery = { mode: selection.mode, target: selection.target.trim(), prs: [] };
  if (selection.urls.length) {
    if (!config || !task.projectPath) throw new CouncilValidationError("项目缺少 GitHub PR 同步配置。");
    if (!delivery.target) throw new CouncilValidationError("请填写目标分支。");
    const options = { cwd: task.projectPath, timeout: config.timeoutMs, signal, maxBuffer: 65536 };
    let remote: string;
    try { remote = (await run("git", ["remote", "get-url", "origin"], options)).stdout.trim(); }
    catch { throw new CouncilValidationError("无法读取项目的 Git origin。"); }
    const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/iu.exec(remote)?.[1]?.replace(/\.git$/iu, "");
    const seen = new Set<string>();
    for (const url of selection.urls) {
      const match = linkPattern.exec(url);
      if (!repo || match?.[1]?.toLowerCase() !== repo.toLowerCase() || !match?.[2]) {
        throw new CouncilValidationError("PR 必须属于当前项目 origin 对应的 GitHub 仓库。");
      }
      const number = match[2];
      if (seen.has(number)) continue;
      seen.add(number);
      let pr;
      try {
        const result = await run(config.command, ["pr", "view", number, "--repo", "github.com/" + repo,
          "--json", "url,state,isDraft,baseRefName,mergedAt,reviewDecision"], options);
        pr = responseSchema.parse(JSON.parse(result.stdout));
      } catch { throw new CouncilValidationError("无法核实 PR，请检查链接、网络和 GitHub CLI 的仓库读取权限。"); }
      if (pr.url.toLowerCase() !== ("https://github.com/" + repo + "/pull/" + number).toLowerCase()
        || (pr.state === "MERGED" && !pr.mergedAt)) throw new CouncilValidationError("GitHub 返回的 PR 信息不完整。");
      const state = pr.baseRefName !== delivery.target ? "wrong_base" : pr.state === "MERGED" ? "merged"
        : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : pr.reviewDecision === "CHANGES_REQUESTED"
          ? "changes_requested" : pr.reviewDecision === "APPROVED" ? "approved" : "open";
      delivery.prs.push({ url: pr.url, state, base: pr.baseRefName, ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}) });
    }
  }
  const merged = delivery.prs.length > 0 && delivery.prs.every(pr => pr.state === "merged");
  if (task.status === "completed" && (!merged && (delivery.mode === "pr" || delivery.prs.length))) {
    throw new CouncilConflictError("请先重新打开任务，再更改未合并的 PR。");
  }
  const complete = merged && delivery.mode === "pr";
  const status = complete ? "completed" : task.status;
  // 核实结束后重新检查版本，即使证据相同，也不能回传过时的绑定。
  if (db.getWorkItem(id).version !== version) throw new CouncilConflictError("任务已更新，请刷新后重试。");
  if (status === task.status && JSON.stringify(task.delivery) === JSON.stringify(delivery)) return task;
  return db.updateWorkItemAsActor({ workItemId: id, expectedVersion: version, status,
    actorId: complete || signal ? "council" : "human", verifiedDelivery: delivery,
    ...(complete ? { statusNote: "GitHub 已确认全部关联 PR 合入 " + delivery.target + "。" } : {}) });
}

export function startPullRequestSync(db: CouncilDatabase, config: PullRequestConfig) {
  let active: Promise<void> | undefined;
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (active) return;
    active = (async () => {
      for (const id of db.pendingPullRequestTasks()) {
        if (controller.signal.aborted) return;
        try {
          const task = db.getWorkItem(id);
          if (task.delivery) await saveTaskDelivery(db, id, task.version, {
            ...task.delivery, urls: task.delivery.prs.map(pr => pr.url),
          }, config, controller.signal);
        } catch { /* 保留上次成功核实的状态，下次同步重试。手动刷新提供具体错误。 */ }
      }
    })().catch(() => logger.warn("pull-requests", "读取待同步任务失败，将在下次同步时重试。"))
      .finally(() => { active = undefined; });
  }, config.intervalMs);
  timer.unref();
  return async () => { clearInterval(timer); controller.abort(); await active; };
}
