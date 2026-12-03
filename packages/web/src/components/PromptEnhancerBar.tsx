/**
 * @input  依赖：MediaRepository.enhancePrompt、当前模态/原始提示词、可用 OrchestrationAdapter 与可选闭环上下文
 * @output 导出：PromptEnhancerBar 普通用户可直接使用的 AI 提示词专业润色栏与五维结果卡
 * @pos    生图/生视频创作台和轻量业务入口共用的提示词工程交互层；不持有生成任务
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { Check, LoaderCircle, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import type { MediaRepository } from "../data/media/media-repository";
import { getErrorMessage } from "../data/error-message";
import { useI18n } from "../i18n/I18nProvider";
import {
  PROMPT_ENHANCE_PRESETS,
  type EnhancedMediaPrompt,
  type MediaModality,
  type PromptEnhanceContextInput,
  type PromptEnhancePreset,
  type PromptOutputLanguage,
} from "../types/media-studio";
import type { OrchestrationAdapter } from "../types/orchestration";

const PRESET_LABELS: Record<PromptEnhancePreset, string> = {
  "product-hero": "产品主视觉",
  "ui-showcase": "UI 界面展示",
  "app-store-shot": "应用商店截图",
  "brand-poster": "品牌海报",
  "game-concept": "游戏概念设定",
  "cinematic-trailer": "电影感预告片",
  "feature-demo": "功能演示分镜",
  "social-ad": "社媒买量短片",
};

const BREAKDOWN_FIELDS: ReadonlyArray<{ key: keyof EnhancedMediaPrompt["breakdown"]; label: string }> = [
  { key: "subject", label: "主体" },
  { key: "composition", label: "构图" },
  { key: "lighting", label: "光影" },
  { key: "cameraOrMotion", label: "镜头 / 运镜" },
  { key: "style", label: "风格" },
];

export interface PromptEnhancerBarProps {
  repository: MediaRepository;
  modality: MediaModality;
  rawPrompt: string;
  agents?: readonly OrchestrationAdapter[];
  context?: PromptEnhanceContextInput;
  initialLanguage?: PromptOutputLanguage;
  initialAgentId?: string;
  aspectRatio?: string;
  durationSeconds?: number;
  onApplyPrompt: (prompt: string, negativePrompt: string) => void;
}

export function PromptEnhancerBar({
  repository,
  modality,
  rawPrompt,
  agents = [],
  context,
  initialLanguage = "bilingual",
  initialAgentId = "",
  aspectRatio,
  durationSeconds,
  onApplyPrompt,
}: PromptEnhancerBarProps) {
  const { t } = useI18n();
  const [preset, setPreset] = useState<PromptEnhancePreset>(
    modality === "video" ? "cinematic-trailer" : "product-hero",
  );
  const [language, setLanguage] = useState<PromptOutputLanguage>(initialLanguage);
  const [agentId, setAgentId] = useState(initialAgentId);
  const [result, setResult] = useState<EnhancedMediaPrompt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const availableAgents = agents.filter((agent) => agent.available);

  useEffect(() => setLanguage(initialLanguage), [initialLanguage]);
  useEffect(() => setAgentId(initialAgentId), [initialAgentId]);

  async function enhance(): Promise<void> {
    const prompt = rawPrompt.trim();
    if (!prompt || busy) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await repository.enhancePrompt({
        modality,
        rawPrompt: prompt,
        preset,
        language,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(durationSeconds ? { durationSeconds } : {}),
        ...(agentId ? { agentId } : {}),
        ...(context ? { context } : {}),
      }));
    } catch (reason: unknown) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="prompt-enhancer" aria-label={t("AI 提示词专业润色")}>
      <header className="prompt-enhancer-head">
        <div>
          <span className="media-kicker">PROMPT CRAFT</span>
          <strong>{t("AI 提示词专业润色")}</strong>
          <small>{t("把一句普通想法拆成可控、可复用的专业提示词。")}</small>
        </div>
        <button
          className="primary-button"
          type="button"
          disabled={!rawPrompt.trim() || busy}
          onClick={() => void enhance()}
        >
          {busy ? <LoaderCircle className="spinner" size={15} /> : <Sparkles size={15} />}
          {busy ? t("正在专业润色…") : t("AI 专业润色")}
        </button>
      </header>

      <div className="prompt-preset-rail" aria-label={t("场景预设")}>
        {PROMPT_ENHANCE_PRESETS.map((value) => (
          <button
            key={value}
            type="button"
            className={preset === value ? "is-active" : ""}
            aria-pressed={preset === value}
            onClick={() => setPreset(value)}
          >
            {t(PRESET_LABELS[value])}
          </button>
        ))}
      </div>

      <div className="prompt-enhancer-options">
        <label>
          <span>{t("输出语言")}</span>
          <select value={language} onChange={(event) => setLanguage(event.target.value as PromptOutputLanguage)}>
            <option value="zh">{t("中文")}</option>
            <option value="en">{t("英文")}</option>
            <option value="bilingual">{t("中英双语")}</option>
          </select>
        </label>
        <label>
          <span>{t("润色 Agent")}</span>
          <select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
            <option value="">{t("自动选择在线 Agent / 专家模板兜底")}</option>
            {availableAgents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.label}</option>
            ))}
          </select>
        </label>
      </div>

      {error ? <p className="media-notice is-danger" role="alert">{t(error)}</p> : null}
      {result ? (
        <div className="prompt-enhancer-result" role="status">
          <div className="prompt-breakdown-grid">
            {BREAKDOWN_FIELDS.map((field) => (
              <article key={field.key}>
                <span>{t(field.label)}</span>
                <p>{result.breakdown[field.key]}</p>
              </article>
            ))}
          </div>
          <div className="prompt-result-copy">
            <article>
              <header>
                <strong>{t("中文精修提示词")}</strong>
                <button type="button" onClick={() => onApplyPrompt(result.polishedPrompt, result.negativePrompt)}>
                  <Check size={13} />{t("填入中文提示词")}
                </button>
              </header>
              <p>{result.polishedPrompt}</p>
            </article>
            <article>
              <header>
                <strong>{t("英文专业提示词")}</strong>
                <button type="button" onClick={() => onApplyPrompt(result.englishPrompt, result.negativePrompt)}>
                  <Check size={13} />{t("填入英文提示词")}
                </button>
              </header>
              <p lang="en">{result.englishPrompt}</p>
            </article>
            <article className="is-negative">
              <strong>{t("推荐负面提示词")}</strong>
              <p>{result.negativePrompt}</p>
            </article>
          </div>
        </div>
      ) : null}
    </section>
  );
}
