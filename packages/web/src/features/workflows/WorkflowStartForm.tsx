import { useState } from "react";
import type { WorkflowBoard, WorkflowCandidate } from "council-orchestrator/product-workflow";
import { useI18n } from "../../i18n/I18nProvider";
import { field, type ApplyWorkflow } from "./WorkflowEntryForm";

export function WorkflowStartForm({
  board,
  topicId,
  candidate,
  apply,
  onDone,
  onCancel,
  decisionId,
}: {
  board: WorkflowBoard;
  topicId?: string;
  candidate?: WorkflowCandidate;
  apply: ApplyWorkflow;
  onDone: (id: string) => void;
  onCancel: () => void;
  decisionId?: string;
}) {
  const { t } = useI18n();
  const [id] = useState(() => crypto.randomUUID());
  const topics = board.choices.filter((c) => c.kind === "topic");
  const mock = (import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock") === "mock";
  const [topic, setTopic] = useState(topicId ?? (mock ? topics[0]?.id : "") ?? "");
  return (
    <form
      className="wf-form"
      onSubmit={async (event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const decision = field(data, "decision");
        if (
          await apply({
            type: "start",
            id,
            product: field(data, "product"),
            edition: field(data, "edition"),
            owner: field(data, "owner"),
            topicId: topic,
            question: field(data, "question"),
            criteria: field(data, "criteria"),
            decisionId: decision || undefined,
            candidateId: candidate?.id,
          })
        )
          onDone(id);
      }}
    >
      <label>
        {t("产品名称")}
        <input name="product" required maxLength={240} defaultValue={candidate?.title} />
      </label>
      <label>
        {t("目标版本")}
        <input name="edition" required maxLength={240} />
      </label>
      <label>
        {t("负责人")}
        <input name="owner" required maxLength={240} />
      </label>
      <label>
        {t("关联议题")}
        <select
          value={topic}
          required={mock}
          disabled={Boolean(topicId)}
          onChange={(e) => setTopic(e.target.value)}
        >
          {!mock && <option value="">{t("立项时新建议题")}</option>}
          {topics.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title}
            </option>
          ))}
        </select>
      </label>
      <label className="wf-wide">
        {t("本轮验证")}
        <input name="question" required maxLength={8000} defaultValue={candidate?.source} />
      </label>
      <label className="wf-wide">
        {t("通过条件与观察窗口")}
        <input name="criteria" required maxLength={8000} />
      </label>
      <label>
        {t("已接受决策")}
        <select key={topic} name="decision" defaultValue={decisionId ?? ""}>
          <option value="">{t("先进入讨论")}</option>
          {board.choices
            .filter((c) => c.kind === "decision" && c.status !== "superseded" && c.topicId === topic)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
        </select>
      </label>
      <div className="wf-actions wf-wide">
        <button type="submit" className="primary-button">
          {t("创建版本")}
        </button>
        <button type="button" onClick={onCancel}>
          {t("取消")}
        </button>
      </div>
    </form>
  );
}
