/** 创建生图流水线后挂回当前轮次。关联失败时保留已建对象，允许只重试关联。 */
import { useMemo, useState } from "react";
import type { WorkflowRound } from "council-orchestrator/product-workflow";
import type { PipelineDetail } from "../../types/pipelines";
import type { OrchestrationAdapter } from "../../types/orchestration";
import { createAssetRepository } from "../../data/assets/create-asset-repository";
import { createPipelineRepository } from "../../data/pipelines/create-pipeline-repository";
import { useI18n } from "../../i18n/I18nProvider";
import { buildHash } from "../../app/routes";
import { PipelineCreateDialog } from "../pipelines/PipelineCreateDialog";
import type { ApplyWorkflow } from "./WorkflowEntryForm";

export function WorkflowImageAction({
  round,
  agents,
  apply,
}: {
  round: WorkflowRound;
  agents: OrchestrationAdapter[];
  apply: ApplyWorkflow;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<PipelineDetail>();
  const assets = useMemo(() => createAssetRepository(), []);
  const pipelines = useMemo(() => createPipelineRepository(), []);
  async function attach(detail: PipelineDetail) {
    setPending(detail);
    const now = new Date();
    const localDate = `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const ok = await apply({
      type: "entry",
      roundId: round.id,
      expectedVersion: round.version,
      entry: {
        id: detail.task.id,
        reference: detail.task.id,
        kind: "pipeline",
        title: detail.task.title,
        evidence: detail.document.request.goal,
        date: localDate,
      },
    });
    if (ok) setPending(undefined);
  }
  return (
    <>
      {pending ? (
        <>
          <a href={buildHash({ view: "pipelines", pipelineId: pending.task.id })}>{t("打开已创建的流水线")}</a>
          <button onClick={() => void attach(pending)}>{t("重试关联")}</button>
        </>
      ) : (
        <button onClick={() => setOpen(true)}>{t("发起生图")}</button>
      )}
      {open && (
        <PipelineCreateDialog
          isOpen
          repository={pipelines}
          assetRepository={assets}
          agents={agents}
          initialGoal={round.product + " · " + round.edition}
          onClose={() => setOpen(false)}
          onCreated={(detail) => {
            setOpen(false);
            void attach(detail);
          }}
        />
      )}
    </>
  );
}
