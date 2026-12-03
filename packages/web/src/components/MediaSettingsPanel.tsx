/**
 * @input  依赖：MediaRepository 设置/保存/连接诊断、可用 OrchestrationAdapter 列表与界面语言
 * @output 导出：MediaSettingsPanel 多模态生图、生视频与提示词助手配置面板
 * @pos    ModelRouterDialog 的独立配置分区；密钥只接受覆盖/清除指令，绝不回显已保存明文
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { Check, Image, LoaderCircle, PlugZap, Save, Sparkles, Video } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getErrorMessage } from "../data/error-message";
import { createMediaRepository } from "../data/media/create-media-repository";
import type { MediaRepository } from "../data/media/media-repository";
import { useI18n } from "../i18n/I18nProvider";
import type {
  ImageGenerationSettings,
  ImageProviderTemplate,
  MediaConnectionTestResult,
  MediaSettingsSnapshot,
  PromptOutputLanguage,
  UpdateMediaSettingsInput,
  VideoGenerationSettings,
  VideoProviderTemplate,
} from "../types/media-studio";
import type { OrchestrationAdapter } from "../types/orchestration";

export interface MediaSettingsPanelProps {
  repository?: MediaRepository;
  agents?: readonly OrchestrationAdapter[];
}

interface SecretDraft {
  apiKey: string;
  clearApiKey: boolean;
}

function ConnectionResult({ result }: { result: MediaConnectionTestResult }) {
  const { t } = useI18n();
  return (
    <p className={`media-connection-result ${result.ok ? "is-ok" : "is-error"}`} role="status">
      <span>{result.ok ? "OK" : "ERROR"}</span>
      {t(result.summary)} · {result.latencyMs}ms
    </p>
  );
}

function SecretField({
  id,
  hasApiKey,
  draft,
  disabled,
  onChange,
}: {
  id: string;
  hasApiKey: boolean;
  draft: SecretDraft;
  disabled?: boolean;
  onChange: (next: SecretDraft) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="media-secret-field">
      <label htmlFor={id}>
        <span>API Key</span>
        <input
          id={id}
          type="password"
          autoComplete="new-password"
          value={draft.apiKey}
          disabled={disabled}
          placeholder={hasApiKey ? t("输入新密钥以覆盖") : t("输入 API Key")}
          onChange={(event) => onChange({ apiKey: event.target.value, clearApiKey: false })}
        />
      </label>
      {hasApiKey && !draft.clearApiKey ? <small className="media-secret-saved"><Check size={12} />{t("已保存密钥")}</small> : null}
      {hasApiKey ? (
        <label className="media-inline-check">
          <input
            type="checkbox"
            checked={draft.clearApiKey}
            disabled={disabled}
            onChange={(event) => onChange({ apiKey: "", clearApiKey: event.target.checked })}
          />
          <span>{t("清除已存密钥")}</span>
        </label>
      ) : null}
    </div>
  );
}

export function MediaSettingsPanel({ repository: suppliedRepository, agents = [] }: MediaSettingsPanelProps) {
  const { t } = useI18n();
  const repository = useMemo(() => suppliedRepository ?? createMediaRepository(), [suppliedRepository]);
  const [snapshot, setSnapshot] = useState<MediaSettingsSnapshot | null>(null);
  const [image, setImage] = useState<ImageGenerationSettings | null>(null);
  const [video, setVideo] = useState<VideoGenerationSettings | null>(null);
  const [preferredAgentId, setPreferredAgentId] = useState("");
  const [language, setLanguage] = useState<PromptOutputLanguage>("bilingual");
  const [imageSecret, setImageSecret] = useState<SecretDraft>({ apiKey: "", clearApiKey: false });
  const [videoSecret, setVideoSecret] = useState<SecretDraft>({ apiKey: "", clearApiKey: false });
  const [imageTouched, setImageTouched] = useState({ baseUrl: false, model: false });
  const [videoTouched, setVideoTouched] = useState({ baseUrl: false, model: false });
  const [busy, setBusy] = useState<"save" | "image-test" | "video-test" | null>(null);
  const [testResult, setTestResult] = useState<Partial<Record<"image" | "video", MediaConnectionTestResult>>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    void repository.getSettings()
      .then((next) => {
        if (!active) return;
        setSnapshot(next);
        setImage(next.image);
        setVideo(next.video);
        setPreferredAgentId(next.promptAssistant.preferredAgentId);
        setLanguage(next.promptAssistant.defaultLanguage);
        setError(null);
      })
      .catch((reason: unknown) => active && setError(getErrorMessage(reason)));
    return () => { active = false; };
  }, [repository]);

  const imageTemplate = snapshot?.catalog.imageTemplates.find((item) => item.id === image?.templateId);
  const videoTemplate = snapshot?.catalog.videoTemplates.find((item) => item.id === video?.templateId);
  const availableAgents = agents.filter((agent) => agent.available);

  function useImageTemplate(template: ImageProviderTemplate, force = false): void {
    setImage((current) => current ? {
      ...current,
      templateId: template.id,
      baseUrl: force || !imageTouched.baseUrl ? template.defaultBaseUrl : current.baseUrl,
      model: force || !imageTouched.model ? template.defaultModel : current.model,
      defaultSize: template.supportedSizes.includes(current.defaultSize)
        ? current.defaultSize
        : template.supportedSizes[0] ?? current.defaultSize,
    } : current);
    if (force) setImageTouched({ baseUrl: false, model: false });
  }

  function useVideoTemplate(template: VideoProviderTemplate, force = false): void {
    setVideo((current) => current ? {
      ...current,
      templateId: template.id,
      baseUrl: force || !videoTouched.baseUrl ? template.defaultBaseUrl : current.baseUrl,
      model: force || !videoTouched.model ? template.defaultModel : current.model,
      aspectRatio: template.supportedAspectRatios.includes(current.aspectRatio)
        ? current.aspectRatio
        : (template.supportedAspectRatios[0] as VideoGenerationSettings["aspectRatio"] | undefined) ?? current.aspectRatio,
      resolution: template.supportedResolutions.includes(current.resolution)
        ? current.resolution
        : (template.supportedResolutions[0] as VideoGenerationSettings["resolution"] | undefined) ?? current.resolution,
      durationSeconds: template.supportedDurations.includes(current.durationSeconds)
        ? current.durationSeconds
        : template.supportedDurations[0] ?? current.durationSeconds,
    } : current);
    if (force) setVideoTouched({ baseUrl: false, model: false });
  }

  async function save(): Promise<void> {
    if (!image || !video || busy) return;
    setBusy("save");
    setError(null);
    setSaved(false);
    const input: UpdateMediaSettingsInput = {
      image: {
        enabled: image.enabled,
        templateId: image.templateId,
        baseUrl: image.baseUrl,
        model: image.model,
        defaultSize: image.defaultSize,
        quality: image.quality,
        transparentBackground: image.transparentBackground,
        ...(imageSecret.apiKey ? { apiKey: imageSecret.apiKey } : {}),
        ...(imageSecret.clearApiKey ? { clearApiKey: true } : {}),
      },
      video: {
        enabled: video.enabled,
        templateId: video.templateId,
        baseUrl: video.baseUrl,
        model: video.model,
        aspectRatio: video.aspectRatio,
        resolution: video.resolution,
        durationSeconds: video.durationSeconds,
        ...(videoSecret.apiKey ? { apiKey: videoSecret.apiKey } : {}),
        ...(videoSecret.clearApiKey ? { clearApiKey: true } : {}),
      },
      promptAssistant: { preferredAgentId, defaultLanguage: language },
    };
    try {
      const next = await repository.updateSettings(input);
      setSnapshot(next);
      setImage(next.image);
      setVideo(next.video);
      setImageSecret({ apiKey: "", clearApiKey: false });
      setVideoSecret({ apiKey: "", clearApiKey: false });
      setSaved(true);
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }

  async function test(modality: "image" | "video"): Promise<void> {
    if (!snapshot || !image || !video || busy) return;
    setBusy(modality === "image" ? "image-test" : "video-test");
    setError(null);
    try {
      const imageDirty = modality === "image" && (
        Boolean(imageSecret.apiKey)
        || imageSecret.clearApiKey
        || image.enabled !== snapshot.image.enabled
        || image.templateId !== snapshot.image.templateId
        || image.baseUrl !== snapshot.image.baseUrl
        || image.model !== snapshot.image.model
      );
      const videoDirty = modality === "video" && (
        Boolean(videoSecret.apiKey)
        || videoSecret.clearApiKey
        || video.enabled !== snapshot.video.enabled
        || video.templateId !== snapshot.video.templateId
        || video.baseUrl !== snapshot.video.baseUrl
        || video.model !== snapshot.video.model
      );
      if (imageDirty || videoDirty) {
        const next = await repository.updateSettings(
          modality === "image"
            ? {
                image: {
                  enabled: image.enabled,
                  templateId: image.templateId,
                  baseUrl: image.baseUrl,
                  model: image.model,
                  defaultSize: image.defaultSize,
                  quality: image.quality,
                  transparentBackground: image.transparentBackground,
                  ...(imageSecret.apiKey ? { apiKey: imageSecret.apiKey } : {}),
                  ...(imageSecret.clearApiKey ? { clearApiKey: true } : {}),
                },
              }
            : {
                video: {
                  enabled: video.enabled,
                  templateId: video.templateId,
                  baseUrl: video.baseUrl,
                  model: video.model,
                  aspectRatio: video.aspectRatio,
                  resolution: video.resolution,
                  durationSeconds: video.durationSeconds,
                  ...(videoSecret.apiKey ? { apiKey: videoSecret.apiKey } : {}),
                  ...(videoSecret.clearApiKey ? { clearApiKey: true } : {}),
                },
              },
        );
        setSnapshot(next);
        setImage(next.image);
        setVideo(next.video);
        if (modality === "image") setImageSecret({ apiKey: "", clearApiKey: false });
        else setVideoSecret({ apiKey: "", clearApiKey: false });
      }
      const result = await repository.testConnection(modality);
      setTestResult((current) => ({ ...current, [modality]: result }));
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }

  if (!snapshot || !image || !video) {
    return (
      <section className="media-settings-panel">
        {error ? <p className="media-notice is-danger" role="alert">{t(error)}</p> : (
          <div className="settings-loading"><LoaderCircle className="spinner" size={20} />{t("正在读取多模态配置…")}</div>
        )}
      </section>
    );
  }

  return (
    <section className="media-settings-panel" aria-label={t("多模态生图 / 生视频")}>
      <header className="media-settings-intro">
        <div>
          <span className="settings-kicker">MEDIA STUDIO</span>
          <h3>{t("多模态生图 / 生视频")}</h3>
          <p>{t("统一配置图像、视频生成服务与 AI 提示词精修助手。密钥只保存到安全存储。")}</p>
        </div>
        <button className="primary-button" type="button" disabled={busy !== null} onClick={() => void save()}>
          {busy === "save" ? <LoaderCircle className="spinner" size={15} /> : <Save size={15} />}
          {busy === "save" ? t("保存中…") : t("保存多模态配置")}
        </button>
      </header>

      <div className="media-settings-stack">
        <fieldset className="media-settings-card">
          <legend><Image size={16} />{t("生图 API 配置")}</legend>
          <label className="media-switch-row">
            <span><strong>{t("启用 AI 生图")}</strong><small>{t("关闭后创作台仍可润色提示词，但不能发起生图。")}</small></span>
            <input type="checkbox" checked={image.enabled} onChange={(event) => setImage({ ...image, enabled: event.target.checked })} />
          </label>
          <div className="media-settings-grid">
            <label className="is-wide">
              <span>{t("供应商模板")}</span>
              <select
                value={image.templateId}
                onChange={(event) => {
                  const template = snapshot.catalog.imageTemplates.find((item) => item.id === event.target.value);
                  if (template) useImageTemplate(template);
                }}
              >
                {snapshot.catalog.imageTemplates.map((template) => <option key={template.id} value={template.id}>{template.displayName}</option>)}
              </select>
              <small>{imageTemplate?.description}</small>
            </label>
            {image.templateId !== "codex-cli" ? (
              <label className="is-wide">
                <span>Base URL</span>
                <input value={image.baseUrl} onChange={(event) => { setImage({ ...image, baseUrl: event.target.value }); setImageTouched((current) => ({ ...current, baseUrl: true })); }} />
              </label>
            ) : null}
            <label>
              <span>{t("模型名")}</span>
              <input
                list="media-image-models"
                value={image.model}
                disabled={image.templateId === "codex-cli"}
                placeholder={image.templateId === "codex-cli" ? t("跟随 CLI 默认模型") : undefined}
                onChange={(event) => { setImage({ ...image, model: event.target.value }); setImageTouched((current) => ({ ...current, model: true })); }}
              />
              <datalist id="media-image-models">{imageTemplate?.modelCandidates.map((model) => <option key={model} value={model} />)}</datalist>
            </label>
            <label>
              <span>{t("默认尺寸")}</span>
              <select value={image.defaultSize} onChange={(event) => setImage({ ...image, defaultSize: event.target.value })}>
                {(imageTemplate?.supportedSizes ?? [image.defaultSize]).map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
            </label>
            <label>
              <span>{t("画质")}</span>
              <select value={image.quality} onChange={(event) => setImage({ ...image, quality: event.target.value as ImageGenerationSettings["quality"] })}>
                <option value="standard">standard</option><option value="hd">hd</option><option value="high">high</option>
              </select>
            </label>
            <label className="media-inline-check media-parameter-check">
              <input type="checkbox" checked={image.transparentBackground} onChange={(event) => setImage({ ...image, transparentBackground: event.target.checked })} />
              <span>{t("默认透明背景")}</span>
            </label>
          </div>
          {image.templateId !== "codex-cli" ? <SecretField id="media-image-api-key" hasApiKey={image.hasApiKey} draft={imageSecret} onChange={setImageSecret} /> : null}
          <div className="media-settings-actions">
            <button type="button" onClick={() => imageTemplate && useImageTemplate(imageTemplate, true)}>{t("填充模板默认地址与模型")}</button>
            <button type="button" disabled={busy !== null} onClick={() => void test("image")}>
              {busy === "image-test" ? <LoaderCircle className="spinner" size={14} /> : <PlugZap size={14} />}{t("测试生图连接")}
            </button>
          </div>
          {testResult.image ? <ConnectionResult result={testResult.image} /> : null}
        </fieldset>

        <fieldset className="media-settings-card">
          <legend><Video size={16} />{t("视频生成 API 配置")}</legend>
          <label className="media-switch-row">
            <span><strong>{t("启用 AI 生视频")}</strong><small>{t("视频任务在后台异步运行，完成后自动写入资产库。")}</small></span>
            <input type="checkbox" checked={video.enabled} onChange={(event) => setVideo({ ...video, enabled: event.target.checked })} />
          </label>
          <div className="media-settings-grid">
            <label className="is-wide">
              <span>{t("供应商模板")}</span>
              <select
                value={video.templateId}
                onChange={(event) => {
                  const template = snapshot.catalog.videoTemplates.find((item) => item.id === event.target.value);
                  if (template) useVideoTemplate(template);
                }}
              >
                {snapshot.catalog.videoTemplates.map((template) => <option key={template.id} value={template.id}>{template.displayName}</option>)}
              </select>
              <small>{videoTemplate?.description}</small>
            </label>
            <label className="is-wide"><span>Base URL</span><input value={video.baseUrl} onChange={(event) => { setVideo({ ...video, baseUrl: event.target.value }); setVideoTouched((current) => ({ ...current, baseUrl: true })); }} /></label>
            <label>
              <span>{t("模型名")}</span>
              <input list="media-video-models" value={video.model} onChange={(event) => { setVideo({ ...video, model: event.target.value }); setVideoTouched((current) => ({ ...current, model: true })); }} />
              <datalist id="media-video-models">{videoTemplate?.modelCandidates.map((model) => <option key={model} value={model} />)}</datalist>
            </label>
            <label><span>{t("默认画幅")}</span><select value={video.aspectRatio} onChange={(event) => setVideo({ ...video, aspectRatio: event.target.value as VideoGenerationSettings["aspectRatio"] })}>{["16:9", "9:16", "1:1"].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label><span>{t("分辨率")}</span><select value={video.resolution} onChange={(event) => setVideo({ ...video, resolution: event.target.value as VideoGenerationSettings["resolution"] })}><option value="720p">720p</option><option value="1080p">1080p</option></select></label>
            <label><span>{t("默认时长")}</span><select value={video.durationSeconds} onChange={(event) => setVideo({ ...video, durationSeconds: Number(event.target.value) })}>{(videoTemplate?.supportedDurations ?? [video.durationSeconds]).map((value) => <option key={value} value={value}>{value}s</option>)}</select></label>
          </div>
          <SecretField id="media-video-api-key" hasApiKey={video.hasApiKey} draft={videoSecret} onChange={setVideoSecret} />
          <div className="media-settings-actions">
            <button type="button" onClick={() => videoTemplate && useVideoTemplate(videoTemplate, true)}>{t("填充模板默认地址与模型")}</button>
            <button type="button" disabled={busy !== null} onClick={() => void test("video")}>
              {busy === "video-test" ? <LoaderCircle className="spinner" size={14} /> : <PlugZap size={14} />}{t("测试视频连接")}
            </button>
          </div>
          {testResult.video ? <ConnectionResult result={testResult.video} /> : null}
        </fieldset>

        <fieldset className="media-settings-card is-assistant">
          <legend><Sparkles size={16} />{t("AI 提示词精修助手配置")}</legend>
          <div className="media-settings-grid">
            <label className="is-wide"><span>{t("首选润色 Agent")}</span><select value={preferredAgentId} onChange={(event) => setPreferredAgentId(event.target.value)}><option value="">{t("自动选择在线 Agent / 专家模板兜底")}</option>{availableAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}</select></label>
            <label><span>{t("默认输出语言")}</span><select value={language} onChange={(event) => setLanguage(event.target.value as PromptOutputLanguage)}><option value="zh">{t("中文")}</option><option value="en">{t("英文")}</option><option value="bilingual">{t("中英双语")}</option></select></label>
          </div>
        </fieldset>
      </div>
      {error ? <p className="media-notice is-danger" role="alert">{t(error)}</p> : null}
      {saved ? <p className="media-notice is-success" role="status"><Check size={14} />{t("多模态配置已保存")}</p> : null}
    </section>
  );
}
