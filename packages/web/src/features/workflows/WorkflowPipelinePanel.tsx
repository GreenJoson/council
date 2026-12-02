/** 在议题内复用同一份流水线选稿状态，避免生成第二份终稿。展开时才读取详情和缩略图。 */
import { useMemo, useState } from "react";
import { buildHash } from "../../app/routes";
import { createAssetRepository } from "../../data/assets/create-asset-repository";
import { createPipelineRepository } from "../../data/pipelines/create-pipeline-repository";
import { useI18n } from "../../i18n/I18nProvider";
import { FinalSelect } from "../pipelines/StageControls";
import { usePipelineDetail } from "../pipelines/use-pipeline-detail";
import { STAGE_LABELS, STAGE_STATUS_LABELS } from "../pipelines/pipeline-labels";
import type { WorkflowChoice } from "council-orchestrator/product-workflow";

function PipelineSelection({ id, revision }: { id: string; revision: unknown }) {
  const { t } = useI18n();
  const repository = useMemo(() => createPipelineRepository(), []);
  const assets = useMemo(() => createAssetRepository(), []);
  const state = usePipelineDetail(repository, id, revision, undefined);
  const detail = state.detail;
  const doc = detail?.document;
  const stage = doc?.stages.find((s) => s.id === doc.currentStageId);
  return (
    <>
      {!detail && !state.loadError && <p>{t("加载中…")}</p>}
      {state.loadError && <p role="alert">{t(state.loadError)}</p>}
      {state.actionError && <p role="alert">{t(state.actionError.message)}</p>}
      {stage && (
        <p>
          {t(STAGE_LABELS[stage.id])} ·{" "}
          {t(doc?.status === "cancelled" ? "已取消" : STAGE_STATUS_LABELS[stage.status])}
        </p>
      )}
      {detail && stage?.id === "select" && stage.status === "waiting_human" && !doc?.status && (
        <FinalSelect
          detail={detail}
          assetRepository={assets}
          busy={state.busyAction !== null}
          onSelect={state.selectFinal}
        />
      )}
      {doc?.finalAssetIds?.map((assetId) => (
        <p key={assetId}>
          <a href={buildHash({ view: "assets", assetId })}>
            {t("选用素材")} · {assetId.slice(-8)}
          </a>
        </p>
      ))}
      <a href={buildHash({ view: "pipelines", pipelineId: id })}>{t("查看流水线")}</a>
    </>
  );
}

export function WorkflowPipelinePanel({ items, revision }: { items: WorkflowChoice[]; revision: unknown }) {
  const { t } = useI18n();
  const [open, setOpen] = useState("");
  if (!items.length) return null;
  return (
    <section>
      <h3>{t("本议题的素材流水线")}</h3>
      {items.map((item) => (
        <div key={item.id}>
          <button aria-expanded={open === item.id} onClick={() => setOpen(open === item.id ? "" : item.id)}>
            {item.title}
          </button>
          {open === item.id && <PipelineSelection id={item.id} revision={revision} />}
        </div>
      ))}
    </section>
  );
}
