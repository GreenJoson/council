/** 已完成任务与议题共用的人工确认入口。展示逐分支保留原因，允许合并后重试。 */
import { useMemo, useState } from "react";
import { createTaskRepository } from "../../data/tasks/create-task-repository";
import type { TaskRepository, WorktreeCleanupResult, WorktreeCleanupScope } from "../../data/tasks/task-repository";
import { useI18n } from "../../i18n/I18nProvider";
export function WorktreeCleanup({ scope, repository }: { scope: WorktreeCleanupScope; repository?: TaskRepository }) {
  const { t } = useI18n();
  const repo = useMemo(() => repository ?? createTaskRepository(), [repository]);
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<WorktreeCleanupResult>();
  const [error, setError] = useState("");
  async function clean() {
    setPending(true); setError(""); setResult(undefined);
    try { setResult(await repo.cleanupWorktrees(scope)); }
    catch (e) { setError(e instanceof Error ? e.message : "工作树清理失败。"); }
    finally { setPending(false); setConfirm(false); }
  }
  return <div className="worktree-cleanup">
    {confirm && <p>{t("确认任务已完成？将移除已合并的工作树及其中的 node_modules，保留提交、分支和任务记录。")}</p>}
    <button className="secondary-button compact-button" type="button" disabled={pending}
      onClick={() => confirm ? void clean() : setConfirm(true)}>
      {t(pending ? "正在清理…" : confirm ? "确认清理" : "清理已合并工作树")}
    </button>
    {confirm && <button className="secondary-button compact-button" type="button" disabled={pending} onClick={() => setConfirm(false)}>{t("取消")}</button>}
    {result && <div role="status"><p>{t("已清理 {count} 个工作树。", { count: result.removed })}</p>
      {result.retained.map(row => <p key={row.branch}><code>{row.branch}</code> · {t(row.reason)}</p>)}</div>}
    {error && <p role="alert">{t(error)}</p>}
  </div>;
}
