/**
 * @input  依赖：http-client 的 URL/请求工具、MediaRepository 与 types/media-studio
 * @output 导出：HttpMediaRepository（对接 /api/v1/settings/media* 与 /api/v1/media/*）
 * @pos    HTTP 与桌面模式下访问后端多模态生图/生视频/提示词精修服务的客户端实现
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import {
  createApiUrl,
  jsonRequest,
  requestApiData,
  type Fetcher,
} from "../http-client";
import type { MediaRepository } from "./media-repository";
import type {
  EnhanceMediaPromptInput,
  EnhancedMediaPrompt,
  GenerateMediaInput,
  MediaConnectionTestResult,
  MediaGenerationJob,
  MediaModality,
  MediaSettingsSnapshot,
  UpdateMediaSettingsInput,
} from "../../types/media-studio";

export interface HttpMediaRepositoryOptions {
  baseUrl: string;
  projectPath?: string;
  fetcher?: Fetcher;
}

function asObject<T>(value: unknown, label: string): T {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} 响应结构无效`);
  }
  return value as T;
}

export class HttpMediaRepository implements MediaRepository {
  readonly #baseUrl: string;
  readonly #projectPath: string | undefined;
  readonly #fetcher: Fetcher;

  constructor(options: HttpMediaRepositoryOptions) {
    createApiUrl(options.baseUrl, "/api/v1/settings/media");
    this.#baseUrl = options.baseUrl;
    this.#projectPath = options.projectPath?.trim() || undefined;
    this.#fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  }

  async getSettings(): Promise<MediaSettingsSnapshot> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/media"),
      (data) => asObject<MediaSettingsSnapshot>(data, "多模态配置"),
    );
  }

  async updateSettings(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/media"),
      (data) => asObject<MediaSettingsSnapshot>(data, "多模态配置"),
      jsonRequest(input, "PUT"),
    );
  }

  async testConnection(modality: MediaModality): Promise<MediaConnectionTestResult> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/settings/media/actions/test"),
      (data) => asObject<MediaConnectionTestResult>(data, "多模态连接测试"),
      jsonRequest({ modality }),
    );
  }

  async enhancePrompt(input: EnhanceMediaPromptInput): Promise<EnhancedMediaPrompt> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/media/prompts/enhance"),
      (data) => asObject<EnhancedMediaPrompt>(data, "提示词润色"),
      jsonRequest({
        ...input,
        ...(this.#projectPath ? { projectPath: this.#projectPath } : {}),
      }),
    );
  }

  async startGeneration(input: GenerateMediaInput): Promise<MediaGenerationJob> {
    if (!this.#projectPath) {
      throw new Error("请先选择当前项目目录后再发起生图或生视频");
    }
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/media/jobs"),
      (data) => asObject<MediaGenerationJob>(data, "多模态生成任务"),
      jsonRequest({
        ...input,
        projectPath: this.#projectPath,
      }),
    );
  }

  async getJob(jobId: string): Promise<MediaGenerationJob> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/media/jobs/${encodeURIComponent(jobId)}`),
      (data) => asObject<MediaGenerationJob>(data, "多模态任务详情"),
    );
  }

  async listJobs(limit = 20): Promise<readonly MediaGenerationJob[]> {
    if (!this.#projectPath) {
      return [];
    }
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, "/api/v1/media/jobs", {
        project: this.#projectPath,
        limit,
      }),
      (data) => {
        if (!Array.isArray(data)) {
          throw new Error("多模态任务列表响应结构无效");
        }
        return data as MediaGenerationJob[];
      },
    );
  }

  async cancelJob(jobId: string): Promise<MediaGenerationJob> {
    return requestApiData(
      this.#fetcher,
      createApiUrl(this.#baseUrl, `/api/v1/media/jobs/${encodeURIComponent(jobId)}/actions/cancel`),
      (data) => asObject<MediaGenerationJob>(data, "取消多模态任务"),
      jsonRequest({}),
    );
  }
}
