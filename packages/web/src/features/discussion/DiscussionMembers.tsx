import { useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import type { GroupPatch, OrchestrationSnapshot } from "../../types/orchestration";

export function DiscussionMembers({ snapshot, update }: {
  snapshot: OrchestrationSnapshot | null;
  update: (agentId: string, patch: GroupPatch) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(id: string, patch: GroupPatch) {
    setBusy(true);
    setError("");
    try {
      await update(id, patch);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const group = snapshot?.discussionGroup ?? [];
  return <section className="decision-card discussion-members">
    <h3>{t("群聊成员")}</h3>
    <small>{t("普通消息按勾选顺序各答一次。点名时按 @ 顺序回答，后发言的成员能看到前面的回复。")}</small>
    <small>{t("按议题消息的字符数计量，达到阈值后在该成员下次发言前压缩。")}</small>
    {group.map((row, index) => {
      const adapter = snapshot?.capabilities?.adapters.find(a => a.id === row.agentId);
      if (!adapter && !row.member) return null;
      return <div className="discussion-member" key={row.agentId}>
        <label><input type="checkbox" checked={row.member} disabled={busy || (!adapter?.available && !row.member)}
          onChange={e => void save(row.agentId, { member: e.target.checked })} />
          {row.member ? (index + 1) + ". " : ""}{adapter?.label ?? row.agentId}</label>
        <progress aria-label={t("议题上下文")} value={Math.min(row.pending,row.threshold)} max={row.threshold}/>
        <small>{row.pending.toLocaleString(locale)} / {row.threshold.toLocaleString(locale)} {t("字符")}</small>
        <div className="discussion-member-actions"><select aria-label={t("自动压缩阈值")} value={row.threshold} disabled={busy}
          onChange={e => void save(row.agentId,{threshold:Number(e.target.value)})}>
          {[...new Set([100_000,200_000,300_000,row.threshold])].sort((a,b)=>a-b).map(n =>
            <option key={n} value={n}>{n / 1000}K · {t("自动压缩")}</option>)}</select>
          <button type="button" className="secondary-button" disabled={busy || !row.pending}
            onClick={() => void save(row.agentId,{compact:true})}>{t("立即压缩")}</button></div>
        {row.compactedAt && <small>{t("最近压缩")} · {new Date(row.compactedAt).toLocaleString(locale)}</small>}
      </div>;
    })}
    {error && <p role="alert">{error}</p>}
  </section>;
}
