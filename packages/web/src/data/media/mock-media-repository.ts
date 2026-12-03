/**
 * @input  依赖：MediaRepository 契约、types/media-studio 与 types/assets
 * @output 导出：MockMediaRepository（浏览器离线演示与单元测试使用的完整内存多模态实现）
 * @pos    mock 模式下的多模态配置、AI 提示词精修与生图/生视频模拟实现
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { Asset } from "../../types/assets";
import type {
  EnhanceMediaPromptInput,
  EnhancedMediaPrompt,
  GenerateMediaInput,
  ImageProviderTemplate,
  MediaConnectionTestResult,
  MediaGenerationJob,
  MediaModality,
  MediaSettingsSnapshot,
  UpdateMediaSettingsInput,
  VideoProviderTemplate,
} from "../../types/media-studio";
import type { MediaRepository } from "./media-repository";

const IMAGE_TEMPLATES: readonly ImageProviderTemplate[] = [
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

const VIDEO_TEMPLATES: readonly VideoProviderTemplate[] = [
  {
    id: "volcengine-seedance",
    displayName: "火山方舟 · 豆包 Seedance",
    description: "火山方舟异步视频任务（/contents/generations/tasks），支持文生视频与首帧图生视频。",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "doubao-seedance-1-0-pro-250528",
    modelCandidates: ["doubao-seedance-1-0-pro-250528", "doubao-seedance-1-0-lite-t2v-250428", "doubao-seedance-1-0-lite-i2v-250428"],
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

export class MockMediaRepository implements MediaRepository {
  #settings: MediaSettingsSnapshot = {
    image: {
      enabled: true,
      templateId: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-image-1",
      defaultSize: "1024x1024",
      quality: "high",
      transparentBackground: false,
      hasApiKey: true,
    },
    video: {
      enabled: true,
      templateId: "volcengine-seedance",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: "doubao-seedance-1-0-pro-250528",
      aspectRatio: "16:9",
      resolution: "720p",
      durationSeconds: 5,
      hasApiKey: true,
    },
    promptAssistant: {
      preferredAgentId: "",
      defaultLanguage: "bilingual",
    },
    catalog: {
      imageTemplates: IMAGE_TEMPLATES,
      videoTemplates: VIDEO_TEMPLATES,
    },
    updatedAt: "2026-12-03T00:00:00.000Z",
  };

  readonly #jobs = new Map<string, MediaGenerationJob>();
  #seq = 0;

  async getSettings(): Promise<MediaSettingsSnapshot> {
    return structuredClone(this.#settings);
  }

  async updateSettings(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot> {
    if (input.image) {
      const { apiKey, clearApiKey, ...rest } = input.image;
      this.#settings.image = {
        ...this.#settings.image,
        ...rest,
        hasApiKey: clearApiKey ? false : Boolean(apiKey?.trim()) || this.#settings.image.hasApiKey,
      };
    }
    if (input.video) {
      const { apiKey, clearApiKey, ...rest } = input.video;
      this.#settings.video = {
        ...this.#settings.video,
        ...rest,
        hasApiKey: clearApiKey ? false : Boolean(apiKey?.trim()) || this.#settings.video.hasApiKey,
      };
    }
    if (input.promptAssistant) {
      this.#settings.promptAssistant = {
        ...this.#settings.promptAssistant,
        ...input.promptAssistant,
      };
    }
    this.#settings.updatedAt = new Date().toISOString();
    return this.getSettings();
  }

  async testConnection(modality: MediaModality): Promise<MediaConnectionTestResult> {
    const target = modality === "image" ? this.#settings.image : this.#settings.video;
    return {
      modality,
      ok: target.enabled && (target.templateId === "codex-cli" || target.hasApiKey),
      summary: target.enabled ? "连接配置校验通过" : "该通道当前处于停用状态",
      latencyMs: 42,
    };
  }

  async enhancePrompt(input: EnhanceMediaPromptInput): Promise<EnhancedMediaPrompt> {
    const raw = input.rawPrompt.trim();
    const isVideo = input.modality === "video";
    return {
      modality: input.modality,
      polishedPrompt: isVideo
        ? `${raw}。开场采用电影级中近景推镜，主体动作自然流畅，柔和主光配合轮廓边缘光突出细节层次，画面节奏稳健，1080p 高清质感。`
        : `${raw}。采用三分法黄金构图，商业级柔和体积光与清晰材质纹理，主体焦点锐利、色彩层次协调，高保真超清细节呈现。`,
      englishPrompt: isVideo
        ? `${raw}, smooth cinematic dolly-in camera movement, fluid natural motion, soft studio key light with subtle rim lighting, crisp temporal coherence, 1080p high fidelity.`
        : `${raw}, rule-of-thirds composition, soft commercial studio lighting, rich material texture, tack-sharp subject focus, harmonious color palette, ultra-detailed.`,
      negativePrompt: "模糊、水印、文字乱码、畸变肢体、过曝、低分辨率、画面闪烁",
      breakdown: {
        subject: raw,
        composition: isVideo ? "中近景稳定构图，主体居中偏黄金分割点" : "三分法主次分明构图，留白干净",
        lighting: "柔和主光 + 轮廓补光，暗部细节通透",
        cameraOrMotion: isVideo ? "缓慢推进镜头（Dolly In），主体动作连贯无跳帧" : "50mm 标头微景深，边缘干净锐利",
        style: input.preset ?? "商业级高保真现代视觉",
      },
      recommendedAspectRatio: input.aspectRatio ?? (isVideo ? "16:9" : "1024x1024"),
      ...(isVideo ? { recommendedDurationSeconds: input.durationSeconds ?? 5 } : {}),
      source: "expert-template",
    };
  }

  async startGeneration(input: GenerateMediaInput): Promise<MediaGenerationJob> {
    this.#seq += 1;
    const now = new Date().toISOString();
    const asset: Asset = {
      id: `asset_mock_${input.modality}_${String(this.#seq)}`,
      kind: input.modality,
      mime: input.modality === "video" ? "video/mp4" : "image/png",
      byteSize: input.modality === "video" ? 2_457_600 : 524_288,
      sha256: String(this.#seq).padStart(64, "a"),
      ...(input.modality === "image" ? { width: 1024, height: 1024 } : {}),
      prompt: input.prompt,
      origin: { actorId: "human" },
      createdAt: now,
      links: [],
    };
    const job: MediaGenerationJob = {
      id: `media_job_${String(this.#seq)}`,
      projectPath: "/mock/project",
      modality: input.modality,
      providerTemplateId: input.modality === "video"
        ? this.#settings.video.templateId
        : this.#settings.image.templateId,
      model: input.modality === "video" ? this.#settings.video.model : this.#settings.image.model,
      prompt: input.prompt,
      status: "succeeded",
      progressText: "生成完成并已写入资产库",
      outputAssets: [asset],
      workflowRoundAttached: Boolean(input.binding?.workflowRound),
      createdAt: now,
      updatedAt: now,
    };
    this.#jobs.set(job.id, job);
    return structuredClone(job);
  }

  async getJob(jobId: string): Promise<MediaGenerationJob> {
    const job = this.#jobs.get(jobId);
    if (!job) throw new Error(`任务 ${jobId} 不存在`);
    return structuredClone(job);
  }

  async listJobs(limit = 20): Promise<readonly MediaGenerationJob[]> {
    return [...this.#jobs.values()].reverse().slice(0, limit).map((job) => structuredClone(job));
  }

  async cancelJob(jobId: string): Promise<MediaGenerationJob> {
    const job = this.#jobs.get(jobId);
    if (!job) throw new Error(`任务 ${jobId} 不存在`);
    const next: MediaGenerationJob = { ...job, status: "cancelled", updatedAt: new Date().toISOString() };
    this.#jobs.set(jobId, next);
    return structuredClone(next);
  }
}
