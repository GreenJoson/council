import { useState } from "react";
import type { CouncilWorkItem } from "../../types/council";
import type { UpdateTaskInput } from "../../types/tasks";
import { useI18n } from "../../i18n/I18nProvider";

const labels = { draft: "草稿", open: "待审核", approved: "审核通过", changes_requested: "审核退回",
  closed: "已关闭未合并", merged: "已合并", wrong_base: "目标分支不符" };

export function TaskDeliverySection({ task, disabled, onSubmit }: { task: CouncilWorkItem; disabled: boolean;
  onSubmit: (input: Omit<UpdateTaskInput, "taskId" | "expectedVersion">) => Promise<boolean> }) {
  const { t } = useI18n();
  const saved = task.delivery;
  const [draft, setDraft] = useState<{mode: "pr" | "acceptance"; target: string; links: string}>();
  const values = draft ?? { mode: saved?.mode ?? "pr", target: saved?.target ?? "", links: saved?.prs.map(pr => pr.url).join("\n") ?? "" };
  const urls = values.links.split(/\s+/u).filter(Boolean);
  return <form className="task-status-form task-delivery-form" onSubmit={async event => {
    event.preventDefault();
    if (await onSubmit({ status: task.status, delivery: { mode: values.mode, target: values.target, urls } })) setDraft(undefined);
  }}>
    <label><span>{t("完成依据")}</span><select value={values.mode} disabled={disabled}
      onChange={e => setDraft({ ...values, mode: e.target.value as typeof values.mode })}>
      <option value="pr">{t("全部 PR 合并")}</option><option value="acceptance">{t("人工验收并填写证据")}</option>
    </select></label>
    <label><span>{t("目标分支")}</span><input required={urls.length > 0} value={values.target} disabled={disabled}
      onChange={e => setDraft({ ...values, target: e.target.value })} /></label>
    <label className="task-status-note"><span>{t("关联 PR（每行一个 GitHub 链接）")}</span>
      <textarea rows={2} value={values.links} disabled={disabled} onChange={e => setDraft({ ...values, links: e.target.value })} /></label>
    {saved?.prs.map(pr => <div key={pr.url}><a href={pr.url} target="_blank" rel="noreferrer">PR #{pr.url.split("/").pop()}</a>
      {" · "}{t(labels[pr.state])} · {pr.base}</div>)}
    <div className="task-status-actions"><button className="secondary-button" disabled={disabled || (!draft && !urls.length)}>
      {t(draft ? "保存验收设置" : "同步 PR 状态")}</button></div>
  </form>;
}
