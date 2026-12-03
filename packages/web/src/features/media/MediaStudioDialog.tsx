/**
 * @input  依赖：MediaRepository 异步生成任务、AssetRepository 参考图/产物 URL、提示词润色栏、可用 Agent 与可选闭环绑定
 * @output 导出：MediaStudioDialog 统一 AI 生图/生视频原生 dialog 创作台（轮询、取消、预览、资产跳转）
 * @pos    产品工作流、资产库和议题决策共用的多模态生成入口；1200ms 轮询在切换、关闭与卸载时可靠清理
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { ExternalLink, Image as ImageIcon, LoaderCircle, Play, Sparkles, Video, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { buildHash } from "../../app/routes";
import { PromptEnhancerBar } from "../../components/PromptEnhancerBar";
import { createAssetRepository } from "../../data/assets/create-asset-repository";
import type { AssetRepository } from "../../data/assets/asset-repository";
import { getErrorMessage } from "../../data/error-message";
import { createMediaRepository } from "../../data/media/create-media-repository";
import type { MediaRepository } from "../../data/media/media-repository";
import { useI18n } from "../../i18n/I18nProvider";
import type { Asset } from "../../types/assets";
import type {
  MediaClosedLoopBinding,
  MediaGenerationJob,
  MediaModality,
  PromptEnhanceContextInput,
  PromptOutputLanguage,
} from "../../types/media-studio";
import type { OrchestrationAdapter } from "../../types/orchestration";
import { AssetThumbnail } from "../assets/AssetThumbnail";

const MAX_REFERENCES = 4;
const POLL_INTERVAL_MS = 1200;
const IMAGE_SIZE_OPTIONS = [
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "1280x720",
  "720x1280",
  "2048x2048",
  "1024x576",
  "576x1024",
] as const;

export interface MediaStudioDialogProps {
  isOpen: boolean;
  initialMode?: MediaModality;
  initialPrompt?: string;
  context?: PromptEnhanceContextInput;
  binding?: MediaClosedLoopBinding;
  agents?: readonly OrchestrationAdapter[];
  repository?: MediaRepository;
  assetRepository?: AssetRepository;
  onClose: () => void;
  onCompleted?: (job: MediaGenerationJob) => void;
}

export function MediaStudioDialog({
  isOpen,
  initialMode = "image",
  initialPrompt = "",
  context,
  binding,
  agents = [],
  repository: suppliedRepository,
  assetRepository: suppliedAssetRepository,
  onClose,
  onCompleted,
}: MediaStudioDialogProps) {
  const { t } = useI18n();
  const repository = useMemo(() => suppliedRepository ?? createMediaRepository(), [suppliedRepository]);
  const assetRepository = useMemo(() => suppliedAssetRepository ?? createAssetRepository(), [suppliedAssetRepository]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const completionRef = useRef<string | null>(null);
  const [modality, setModality] = useState<MediaModality>(initialMode);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [negativePrompt, setNegativePrompt] = useState("");
  const [size, setSize] = useState("1024x1024");
  const [aspectRatio, setAspectRatio] = useState<"16:9" | "9:16" | "1:1">("16:9");
  const [resolution, setResolution] = useState<"720p" | "1080p">("720p");
  const [durationSeconds, setDurationSeconds] = useState(5);
  const [transparentBackground, setTransparentBackground] = useState(false);
  const [defaultLanguage, setDefaultLanguage] = useState<PromptOutputLanguage>("bilingual");
  const [preferredAgentId, setPreferredAgentId] = useState("");
  const [references, setReferences] = useState<string[]>([]);
  const [referenceAssets, setReferenceAssets] = useState<Asset[]>([]);
  const [job, setJob] = useState<MediaGenerationJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      setModality(initialMode);
      setPrompt(initialPrompt);
      setNegativePrompt("");
      setReferences([]);
      setJob(null);
      setError(null);
      completionRef.current = null;
      dialog.showModal();
    }
    if (!isOpen && dialog.open) dialog.close();
  }, [initialMode, initialPrompt, isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    let active = true;
    void Promise.all([
      repository.getSettings(),
      assetRepository.listAssets({ kind: "image", limit: Math.min(assetRepository.pageSize, 60), offset: 0 }),
    ]).then(([settings, page]) => {
      if (!active) return;
      setSize(settings.image.defaultSize);
      setTransparentBackground(settings.image.transparentBackground);
      setAspectRatio(settings.video.aspectRatio);
      setResolution(settings.video.resolution);
      setDurationSeconds(settings.video.durationSeconds);
      setDefaultLanguage(settings.promptAssistant.defaultLanguage);
      setPreferredAgentId(settings.promptAssistant.preferredAgentId);
      setReferenceAssets(page.items.filter((asset) => !asset.deletedAt));
    }).catch((reason: unknown) => active && setError(getErrorMessage(reason)));
    return () => { active = false; };
  }, [assetRepository, isOpen, repository]);

  useEffect(() => {
    if (!isOpen || !job || (job.status !== "queued" && job.status !== "running")) return undefined;
    let active = true;
    const timer = window.setTimeout(() => {
      void repository.getJob(job.id)
        .then((next) => { if (active) setJob(next); })
        .catch((reason: unknown) => { if (active) setError(getErrorMessage(reason)); });
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [isOpen, job, repository]);

  useEffect(() => {
    if (job?.status !== "succeeded" || completionRef.current === job.id) return;
    completionRef.current = job.id;
    onCompleted?.(job);
  }, [job, onCompleted]);

  function switchModality(next: MediaModality): void {
    if (next === modality) return;
    setModality(next);
    setJob(null);
    setError(null);
    completionRef.current = null;
  }

  function toggleReference(assetId: string, checked: boolean): void {
    setReferences((current) => checked
      ? [...current.filter((id) => id !== assetId), assetId].slice(0, MAX_REFERENCES)
      : current.filter((id) => id !== assetId));
  }

  async function generate(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!prompt.trim() || busy) return;
    setBusy(true);
    setError(null);
    completionRef.current = null;
    try {
      setJob(await repository.startGeneration({
        modality,
        prompt: prompt.trim(),
        ...(negativePrompt.trim() ? { negativePrompt: negativePrompt.trim() } : {}),
        ...(modality === "image" ? { size, transparentBackground } : {
          aspectRatio,
          resolution,
          durationSeconds,
        }),
        ...(references.length > 0 ? { referenceAssetIds: references } : {}),
        ...(binding ? { binding } : {}),
      }));
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  async function cancel(): Promise<void> {
    if (!job || busy) return;
    setBusy(true);
    setError(null);
    try {
      setJob(await repository.cancelJob(job.id));
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  const isActive = job?.status === "queued" || job?.status === "running";
  const output = job?.status === "succeeded" ? job.outputAssets[0] : undefined;
  const outputUrl = output ? assetRepository.contentUrl(output) : undefined;

  return (
    <dialog
      ref={dialogRef}
      className="media-studio-dialog"
      aria-labelledby="media-studio-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClose={onClose}
    >
      <form onSubmit={(event) => void generate(event)}>
        <header className="media-studio-header">
          <div>
            <span className="media-kicker">MEDIA STUDIO</span>
            <h2 id="media-studio-title">{t("AI 视觉创作台")}</h2>
            <p>{t("从普通想法到专业提示词，再到可追溯的资产产物。")}</p>
          </div>
          <button className="icon-button" type="button" aria-label={t("关闭")} onClick={onClose}><X size={19} /></button>
        </header>

        <div className="media-mode-switch" role="tablist" aria-label={t("生成类型")}>
          <button type="button" role="tab" aria-selected={modality === "image"} className={modality === "image" ? "is-active" : ""} onClick={() => switchModality("image")}><ImageIcon size={16} />{t("AI 生图")}</button>
          <button type="button" role="tab" aria-selected={modality === "video"} className={modality === "video" ? "is-active" : ""} onClick={() => switchModality("video")}><Video size={16} />{t("AI 生视频")}</button>
        </div>

        <div className="media-studio-scroll">
          <label className="media-prompt-field">
            <span>{t("原始想法 / 提示词")}</span>
            <textarea rows={4} maxLength={12000} autoFocus value={prompt} disabled={isActive} onChange={(event) => setPrompt(event.target.value)} placeholder={t("描述你想看到的主体、场景、氛围或动作，剩下的交给 AI 润色。")}/>
          </label>

          <PromptEnhancerBar
            key={modality}
            repository={repository}
            modality={modality}
            rawPrompt={prompt}
            agents={agents}
            context={context}
            initialLanguage={defaultLanguage}
            initialAgentId={preferredAgentId}
            aspectRatio={modality === "video" ? aspectRatio : size}
            durationSeconds={modality === "video" ? durationSeconds : undefined}
            onApplyPrompt={(nextPrompt, nextNegative) => { setPrompt(nextPrompt); setNegativePrompt(nextNegative); }}
          />

          <details className="media-negative-disclosure" open={Boolean(negativePrompt)}>
            <summary>{t("负面提示词（可选）")}</summary>
            <textarea rows={2} value={negativePrompt} disabled={isActive} onChange={(event) => setNegativePrompt(event.target.value)} placeholder={t("例如：模糊、水印、畸变、低清晰度")}/>
          </details>

          <fieldset className="media-parameter-panel" disabled={isActive}>
            <legend>{t("生成参数")}</legend>
            {modality === "image" ? (
              <>
                <label>
                  <span>{t("尺寸")}</span>
                  <select value={size} onChange={(event) => setSize(event.target.value)}>
                    {(IMAGE_SIZE_OPTIONS.includes(size as (typeof IMAGE_SIZE_OPTIONS)[number])
                      ? IMAGE_SIZE_OPTIONS
                      : [size, ...IMAGE_SIZE_OPTIONS]
                    ).map((option) => <option key={option} value={option}>{option}</option>)}
                  </select>
                </label>
                <label className="media-inline-check"><input type="checkbox" checked={transparentBackground} onChange={(event) => setTransparentBackground(event.target.checked)} /><span>{t("透明背景")}</span></label>
              </>
            ) : (
              <>
                <label><span>{t("画幅")}</span><select value={aspectRatio} onChange={(event) => setAspectRatio(event.target.value as typeof aspectRatio)}><option>16:9</option><option>9:16</option><option>1:1</option></select></label>
                <label><span>{t("清晰度")}</span><select value={resolution} onChange={(event) => setResolution(event.target.value as typeof resolution)}><option>720p</option><option>1080p</option></select></label>
                <label><span>{t("时长")}</span><select value={durationSeconds} onChange={(event) => setDurationSeconds(Number(event.target.value))}><option value={4}>4s</option><option value={5}>5s</option><option value={6}>6s</option><option value={8}>8s</option><option value={10}>10s</option><option value={12}>12s</option></select></label>
              </>
            )}
          </fieldset>

          <fieldset className="media-reference-panel" disabled={isActive}>
            <legend>{t("资产库参考图（可选，最多 {max} 张）", { max: MAX_REFERENCES })}</legend>
            {referenceAssets.length === 0 ? <p>{t("资产库里还没有可用参考图。")}</p> : (
              <div className="media-reference-grid">
                {referenceAssets.map((asset) => (
                  <label key={asset.id} className={references.includes(asset.id) ? "is-selected" : ""}>
                    <AssetThumbnail repository={assetRepository} asset={asset} />
                    <span><input type="checkbox" checked={references.includes(asset.id)} disabled={!references.includes(asset.id) && references.length >= MAX_REFERENCES} onChange={(event) => toggleReference(asset.id, event.target.checked)} />{asset.id.slice(-8)}</span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>

          {job ? (
            <section className={`media-job-card is-${job.status}`} aria-live="polite">
              <header><strong>{t(modality === "image" ? "生图任务" : "视频生成任务")}</strong><span>{t(job.status)}</span></header>
              {isActive ? <p><LoaderCircle className="spinner" size={15} />{t(job.progressText ?? "正在生成，请稍候…")}</p> : null}
              {job.status === "failed" ? <p className="media-notice is-danger">{t(job.error ?? "生成失败")}</p> : null}
              {job.status === "cancelled" ? <p>{t("生成任务已取消")}</p> : null}
              {output ? (
                <div className="media-output-preview">
                  {outputUrl ? (
                    output.kind === "video"
                      ? <video controls playsInline preload="metadata" src={outputUrl} />
                      : <img src={outputUrl} alt={output.prompt ?? t("AI 生成图像")} />
                  ) : <p>{t("产物已入库，当前环境暂不能内联预览。")}</p>}
                  <a href={buildHash({ view: "assets", assetId: output.id })}><ExternalLink size={14} />{t("在资产库查看")}</a>
                </div>
              ) : null}
            </section>
          ) : null}
          {error ? <p className="media-notice is-danger" role="alert">{t(error)}</p> : null}
        </div>

        <footer className="media-studio-footer">
          <button className="secondary-button" type="button" onClick={onClose}>{t("关闭")}</button>
          {isActive ? (
            <button className="secondary-button is-danger" type="button" disabled={busy} onClick={() => void cancel()}>{t("取消生成")}</button>
          ) : (
            <button className="primary-button" type="submit" disabled={!prompt.trim() || busy}>
              {busy ? <LoaderCircle className="spinner" size={16} /> : modality === "video" ? <Play size={16} /> : <Sparkles size={16} />}
              {t(modality === "image" ? "开始 AI 生图" : "开始 AI 生视频")}
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
