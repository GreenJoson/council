/**
 * @input  依赖：types/assets 的 Asset DTO 与 AssetLinkTargetKind
 * @output 导出：多模态生图/生视频供应商模板、设置快照与更新输入、连接诊断、AI 提示词精修预设与请求/结果、
 *         闭环关联目标、生图/生视频异步任务状态与创建请求类型
 * @pos    前后端共用的多模态视觉工坊（生图 API + 生视频 API + AI 提示词专业润色 + 闭环自动挂接）稳定契约
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { Asset, AssetLinkRole, AssetLinkTargetKind } from "./assets";

export const IMAGE_PROVIDER_TEMPLATE_IDS = [
  "openai-compatible",
  "volcengine-seedream",
  "openai-official",
  "siliconflow",
  "codex-cli",
] as const;
export type ImageProviderTemplateId = (typeof IMAGE_PROVIDER_TEMPLATE_IDS)[number];

export const VIDEO_PROVIDER_TEMPLATE_IDS = [
  "openai-compatible-video",
  "volcengine-seedance",
  "openai-sora",
  "siliconflow-video",
  "kling",
  "minimax",
] as const;
export type VideoProviderTemplateId = (typeof VIDEO_PROVIDER_TEMPLATE_IDS)[number];

export const MEDIA_MODALITY_KINDS = ["image", "video"] as const;
export type MediaModality = (typeof MEDIA_MODALITY_KINDS)[number];

export const PROMPT_ENHANCE_PRESETS = [
  "product-hero",
  "ui-showcase",
  "app-store-shot",
  "brand-poster",
  "game-concept",
  "cinematic-trailer",
  "feature-demo",
  "social-ad",
] as const;
export type PromptEnhancePreset = (typeof PROMPT_ENHANCE_PRESETS)[number];

export const PROMPT_OUTPUT_LANGUAGES = ["zh", "en", "bilingual"] as const;
export type PromptOutputLanguage = (typeof PROMPT_OUTPUT_LANGUAGES)[number];

export interface ImageProviderTemplate {
  id: ImageProviderTemplateId;
  displayName: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  modelCandidates: readonly string[];
  requiresApiKey: boolean;
  supportedSizes: readonly string[];
}

export interface VideoProviderTemplate {
  id: VideoProviderTemplateId;
  displayName: string;
  description: string;
  defaultBaseUrl: string;
  defaultModel: string;
  modelCandidates: readonly string[];
  requiresApiKey: boolean;
  supportedAspectRatios: readonly string[];
  supportedResolutions: readonly string[];
  supportedDurations: readonly number[];
}

export interface ImageGenerationSettings {
  enabled: boolean;
  templateId: ImageProviderTemplateId;
  baseUrl: string;
  model: string;
  defaultSize: string;
  quality: "standard" | "hd" | "high";
  transparentBackground: boolean;
  hasApiKey: boolean;
}

export interface VideoGenerationSettings {
  enabled: boolean;
  templateId: VideoProviderTemplateId;
  baseUrl: string;
  model: string;
  aspectRatio: "16:9" | "9:16" | "1:1";
  resolution: "720p" | "1080p";
  durationSeconds: number;
  hasApiKey: boolean;
}

export interface PromptAssistantSettings {
  /** 留空表示自动挑选当前就绪的 Council Agent，若无在线 Agent 则走内置结构化专家规则兜底。 */
  preferredAgentId: string;
  defaultLanguage: PromptOutputLanguage;
}

export interface MediaSettingsSnapshot {
  image: ImageGenerationSettings;
  video: VideoGenerationSettings;
  promptAssistant: PromptAssistantSettings;
  catalog: {
    imageTemplates: readonly ImageProviderTemplate[];
    videoTemplates: readonly VideoProviderTemplate[];
  };
  updatedAt?: string;
}

export interface UpdateMediaSettingsInput {
  image?: {
    enabled?: boolean;
    templateId?: ImageProviderTemplateId;
    baseUrl?: string;
    model?: string;
    defaultSize?: string;
    quality?: "standard" | "hd" | "high";
    transparentBackground?: boolean;
    apiKey?: string;
    clearApiKey?: boolean;
  };
  video?: {
    enabled?: boolean;
    templateId?: VideoProviderTemplateId;
    baseUrl?: string;
    model?: string;
    aspectRatio?: "16:9" | "9:16" | "1:1";
    resolution?: "720p" | "1080p";
    durationSeconds?: number;
    apiKey?: string;
    clearApiKey?: boolean;
  };
  promptAssistant?: {
    preferredAgentId?: string;
    defaultLanguage?: PromptOutputLanguage;
  };
}

export interface MediaConnectionTestResult {
  modality: MediaModality;
  ok: boolean;
  summary: string;
  latencyMs: number;
}

export interface PromptEnhanceContextInput {
  topicId?: string;
  decisionId?: string;
  workflowRoundId?: string;
}

export interface EnhanceMediaPromptInput {
  modality: MediaModality;
  rawPrompt: string;
  preset?: PromptEnhancePreset;
  language?: PromptOutputLanguage;
  aspectRatio?: string;
  durationSeconds?: number;
  agentId?: string;
  context?: PromptEnhanceContextInput;
}

export interface PromptBreakdown {
  subject: string;
  composition: string;
  lighting: string;
  cameraOrMotion: string;
  style: string;
}

export interface EnhancedMediaPrompt {
  modality: MediaModality;
  polishedPrompt: string;
  englishPrompt: string;
  negativePrompt: string;
  breakdown: PromptBreakdown;
  recommendedAspectRatio: string;
  recommendedDurationSeconds?: number;
  source: "agent" | "expert-template";
  agentId?: string;
}

/** 生成产物的闭环自动挂接目标（可选：同时挂资产链接和/或写入产品工作流轮次记录）。 */
export interface MediaClosedLoopBinding {
  assetLink?: {
    targetKind: AssetLinkTargetKind;
    targetId: string;
    role?: AssetLinkRole;
  };
  workflowRound?: {
    roundId: string;
    entryTitle?: string;
  };
}

export interface GenerateMediaInput {
  modality: MediaModality;
  prompt: string;
  negativePrompt?: string;
  /** 可选覆盖默认尺寸（图像，如 1024x1024 / 1536x1024）。 */
  size?: string;
  /** 可选覆盖默认画幅（视频，如 16:9 / 9:16 / 1:1）。 */
  aspectRatio?: "16:9" | "9:16" | "1:1";
  resolution?: "720p" | "1080p";
  durationSeconds?: number;
  transparentBackground?: boolean;
  /** 可选参考图资产 ID（图生图 / 首帧图生视频）。 */
  referenceAssetIds?: readonly string[];
  binding?: MediaClosedLoopBinding;
}

export type MediaJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface MediaGenerationJob {
  id: string;
  projectPath: string;
  modality: MediaModality;
  providerTemplateId: ImageProviderTemplateId | VideoProviderTemplateId;
  model: string;
  prompt: string;
  status: MediaJobStatus;
  progressText?: string;
  outputAssets: readonly Asset[];
  workflowRoundAttached?: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
