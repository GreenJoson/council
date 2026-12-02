import { useState } from "react";
import {
  entryKinds,
  monetaryMetric,
  type Metric,
  type EntryKind,
  type WorkflowBoard,
  type WorkflowCommand,
  type WorkflowEntry,
  type WorkflowRound,
} from "council-orchestrator/product-workflow";
import { useI18n } from "../../i18n/I18nProvider";
import { entryLabels, metricLabels, verdictLabels } from "./workflow-labels";

export type ApplyWorkflow = (command: WorkflowCommand) => Promise<boolean>;
export function field(data: FormData, name: string) {
  return String(data.get(name) ?? "").trim();
}

const parentKind: Partial<Record<EntryKind, EntryKind>> = {
  package: "build",
  video: "build",
  submitted: "build",
  reviewing: "build",
  unconfirmed: "build",
  published: "build",
  campaign: "published",
  feedback: "campaign",
};
const defaultKinds: Record<WorkflowRound["stage"], EntryKind> = {
  plan: "task",
  make: "build",
  release: "package",
  growth: "campaign",
  closed: "review",
};

export function WorkflowEntryForm({
  round,
  board,
  apply,
  onDone,
}: {
  round: WorkflowRound;
  board: WorkflowBoard;
  apply: ApplyWorkflow;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const [entryId] = useState(() => crypto.randomUUID());
  const [metric, setMetric] = useState<Metric>("visits");
  const [kind, setKind] = useState<EntryKind>(defaultKinds[round.stage]);
  const parent = parentKind[kind];
  const objectLink = kind === "asset" || kind === "task" || kind === "pipeline";
  const options = objectLink
    ? board.choices.filter((c) => c.kind === kind)
    : round.entries.filter((e) => e.kind === parent);
  const needsReference = Boolean(parent || objectLink);
  const url = kind === "published" || kind === "campaign";
  const today = new Date();
  const localDate = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return (
    <form
      className="wf-form"
      onSubmit={async (event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const reference = field(data, "reference");
        const title = objectLink
          ? (options.find((o) => o.id === reference)?.title ?? "")
          : field(data, "title");
        const entry: WorkflowEntry = {
          id: entryId,
          kind,
          title,
          evidence: field(data, "evidence"),
          date: field(data, "date"),
        };
        if (reference) entry.reference = reference;
        if (kind === "build") entry.fingerprint = field(data, "fingerprint");
        if (kind === "build" && field(data, "commit")) entry.commit = field(data, "commit");
        if (kind === "campaign") {
          entry.channel = field(data, "channel");
          entry.destination = field(data, "destination");
          entry.reviewDate = field(data, "reviewDate");
        }
        if (kind === "review") entry.verdict = field(data, "verdict") as WorkflowEntry["verdict"];
        if (kind === "metrics") {
          entry.metric = field(data, "metric") as WorkflowEntry["metric"];
          if (monetaryMetric(entry.metric)) {
            entry.amount = field(data, "amount");
            entry.currency = field(data, "currency").toUpperCase();
          } else entry.value = Number(field(data, "value"));
        }
        if (await apply({ type: "entry", roundId: round.id, expectedVersion: round.version, entry })) onDone();
      }}
    >
      <label>
        {t("记录类型")}
        <select value={kind} onChange={(e) => setKind(e.target.value as EntryKind)}>
          {entryKinds.map((k) => (
            <option key={k} value={k}>
              {t(entryLabels[k])}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("记录日期")}
        <input required name="date" type="date" defaultValue={localDate} />
      </label>
      <div key={kind} className="wf-fields">
        {needsReference && (
          <label>
            {t(parent ? entryLabels[parent] : "关联对象")}
            <select required name="reference" defaultValue="">
              <option disabled value="">
                {t("请选择")}
              </option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.title}
                </option>
              ))}
            </select>
          </label>
        )}
        {!objectLink && (
          <label>
            {t(kind === "feedback" ? "需求摘要" : "记录标题")}
            <input name="title" required maxLength={240} />
          </label>
        )}
        {kind === "build" && (
          <label>
            {t("构建文件 SHA-256")}
            <input name="fingerprint" required pattern="[A-Fa-f0-9]{64}" maxLength={64} />
          </label>
        )}
        {kind === "build" && (
          <label>
            {t("代码提交")}
            <input name="commit" pattern="[A-Fa-f0-9]{7,64}" />
          </label>
        )}
        {kind === "campaign" && (
          <>
            <label>
              {t("渠道")}
              <input required name="channel" maxLength={240} />
            </label>
            <label>
              {t("下载入口")}
              <input required name="destination" type="url" />
            </label>
            <label>
              {t("复盘日期")}
              <input required name="reviewDate" type="date" defaultValue={localDate} />
            </label>
          </>
        )}
        {kind === "metrics" && (
          <>
            <label>
              {t("指标")}
              <select name="metric" value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
                {Object.entries(metricLabels).map(([k, v]) => (
                  <option key={k} value={k}>
                    {t(v)}
                  </option>
                ))}
              </select>
            </label>
            {monetaryMetric(metric) ? (
              <>
                <label>
                  {t("金额")}
                  <input required name="amount" inputMode="decimal" pattern="[0-9]{1,15}([.][0-9]{1,4})?" />
                </label>
                <label>
                  {t("币种代码")}
                  <input required name="currency" placeholder="CNY" maxLength={3} pattern="[A-Za-z]{3}" />
                </label>
              </>
            ) : (
              <label>
                {t("数量")}
                <input name="value" type="number" min="0" step="1" required />
              </label>
            )}
          </>
        )}
        {kind === "review" && (
          <label>
            {t("复盘决定")}
            <select name="verdict">
              {Object.entries(verdictLabels).map(([k, v]) => (
                <option key={k} value={k}>
                  {t(v)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="wf-wide">
          {t(url ? "公开链接" : kind === "metrics" ? "统计窗口、口径与来源" : "证据或产物位置")}
          {url ? (
            <input required name="evidence" type="url" maxLength={8000} />
          ) : (
            <textarea name="evidence" required maxLength={8000} rows={2} />
          )}
        </label>
      </div>
      <div className="wf-actions">
        <button className="primary-button" type="submit">
          {t("保存记录")}
        </button>
        <button type="button" onClick={onDone}>
          {t("取消")}
        </button>
      </div>
    </form>
  );
}
