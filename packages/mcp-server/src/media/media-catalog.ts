/**
 * @input  依赖：types.ts 的 Asset DTO 与资产链接枚举
 * @output 导出：多模态生图/生视频供应商模板目录、配置 DTO、提示词精修 DTO 与任务模型
 * @pos    后端 media 领域的纯类型与内置供应商目录正本，与前端 types/media-studio.ts 一一对齐
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { Asset, AssetLinkRole, AssetLinkTargetKind } from "../types.js";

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
  projectPath?: string;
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
  projectPath: string;
  modality: MediaModality;
  prompt: string;
  negativePrompt?: string;
  size?: string;
  aspectRatio?: "16:9" | "9:16" | "1:1";
  resolution?: "720p" | "1080p";
  durationSeconds?: number;
  transparentBackground?: boolean;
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

export const IMAGE_PROVIDER_TEMPLATES: readonly ImageProviderTemplate[] = [
  {
    id: "openai-compatible",
    displayName: "通用 OpenAI 兼容中转（NewAPI / OneAPI）",
    description: "兼容标准 /v1/images/generations 接口，适配各类聚合网关。",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-image-1",
    modelCandidates: ["gpt-image-1", "dall-e-3", "flux-1.1-pro", "doubao-seedream-4-0-250828"],
    requiresApiKey: true,
    supportedSizes: ["1024x1024", "1536x1024", "1024x1536"],
  },
  {
    id: "volcengine-seedream",
    displayName: "火山方舟 · 豆包 Seedream",
    description: "字节跳动火山方舟 /api/v3/images/generations 高清中文语义生图。",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seedream-4-0-250828",
    modelCandidates: ["doubao-seedream-4-0-250828", "doubao-seedream-3-0-t2i-250415"],
    requiresApiKey: true,
    supportedSizes: ["1024x1024", "1280x720", "720x1280", "2048x2048"],
  },
  {
    id: "openai-official",
    displayName: "OpenAI 官方 Images",
    description: "OpenAI 官方 gpt-image-1（支持透明背景）与 dall-e-3。",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-image-1",
    modelCandidates: ["gpt-image-1", "dall-e-3"],
    requiresApiKey: true,
    supportedSizes: ["1024x1024", "1536x1024", "1024x1536"],
  },
  {
    id: "siliconflow",
    displayName: "硅基流动 SiliconFlow",
    description: "支持 Kolors、FLUX.1、Qwen-Image 等生图模型。",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "Kwai-Kolors/Kolors",
    modelCandidates: ["Kwai-Kolors/Kolors", "Qwen/Qwen-Image", "black-forest-labs/FLUX.1-schnell"],
    requiresApiKey: true,
    supportedSizes: ["1024x1024", "1024x576", "576x1024"],
  },
  {
    id: "codex-cli",
    displayName: "本机 Codex CLI 生图",
    description: "直接复用本机已登录 ChatGPT 的 Codex CLI 原生生图能力，免填 API Key。",
    defaultBaseUrl: "",
    defaultModel: "",
    modelCandidates: [],
    requiresApiKey: false,
    supportedSizes: ["1024x1024", "1536x1024", "1024x1536"],
  },
];

export const VIDEO_PROVIDER_TEMPLATES: readonly VideoProviderTemplate[] = [
  {
    id: "volcengine-seedance",
    displayName: "火山方舟 · 豆包 Seedance",
    description: "火山方舟异步视频任务（/contents/generations/tasks），支持文生视频与首帧图生视频。",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seedance-1-0-pro-250528",
    modelCandidates: [
      "doubao-seedance-1-0-pro-250528",
      "doubao-seedance-1-0-lite-t2v-250428",
      "doubao-seedance-1-0-lite-i2v-250428",
    ],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p", "1080p"],
    supportedDurations: [5, 10],
  },
  {
    id: "openai-compatible-video",
    displayName: "通用 OpenAI 兼容视频接口（NewAPI / OneAPI）",
    description: "兼容 /v1/videos 异步任务提交、状态轮询与结果下载。",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "sora-2",
    modelCandidates: ["sora-2", "sora-2-pro", "veo-3", "kling-v2-master"],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p", "1080p"],
    supportedDurations: [5, 8, 10],
  },
  {
    id: "openai-sora",
    displayName: "OpenAI 官方 Sora",
    description: "OpenAI /v1/videos 官方视频生成接口。",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "sora-2",
    modelCandidates: ["sora-2", "sora-2-pro"],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p", "1080p"],
    supportedDurations: [4, 8, 12],
  },
  {
    id: "siliconflow-video",
    displayName: "硅基流动 · Wan2.1 视频",
    description: "硅基流动 /v1/video/submit + /v1/video/status 异步视频生成。",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "Wan-AI/Wan2.1-T2V-14B",
    modelCandidates: ["Wan-AI/Wan2.1-T2V-14B", "Wan-AI/Wan2.1-I2V-14B-720P"],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p"],
    supportedDurations: [5],
  },
  {
    id: "kling",
    displayName: "可灵 Kling 视频",
    description: "可灵 /v1/videos/text2video 与 image2video 异步分镜视频接口。",
    defaultBaseUrl: "https://api.klingai.com",
    defaultModel: "kling-v2-master",
    modelCandidates: ["kling-v2-master", "kling-v1-6"],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p", "1080p"],
    supportedDurations: [5, 10],
  },
  {
    id: "minimax",
    displayName: "MiniMax 海螺视频",
    description: "MiniMax /v1/video_generation 导演级镜头控制视频接口。",
    defaultBaseUrl: "https://api.minimax.chat/v1",
    defaultModel: "T2V-01-Director",
    modelCandidates: ["T2V-01-Director", "I2V-01-Director", "S2V-01"],
    requiresApiKey: true,
    supportedAspectRatios: ["16:9", "9:16", "1:1"],
    supportedResolutions: ["720p", "1080p"],
    supportedDurations: [6],
  },
];

export function findImageTemplate(id: ImageProviderTemplateId): ImageProviderTemplate {
  const found = IMAGE_PROVIDER_TEMPLATES.find((item) => item.id === id);
  if (!found) {
    throw new Error(`未知生图模板：${id}`);
  }
  return found;
}

export function findVideoTemplate(id: VideoProviderTemplateId): VideoProviderTemplate {
  const found = VIDEO_PROVIDER_TEMPLATES.find((item) => item.id === id);
  if (!found) {
    throw new Error(`未知生视频模板：${id}`);
  }
  return found;
}
