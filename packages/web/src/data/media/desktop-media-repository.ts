/**
 * @input  依赖：DesktopBridge、HttpMediaRepository、buildOfflineLimitation 与 readProjectPathConfig
 * @output 导出：DesktopMediaRepository（桌面模式下通过本地 Agent 服务 HTTP 访问多模态配置与生成能力）
 * @pos    桌面端多模态仓储适配层：设置与提示词润色允许在未选项目时调用，生成与任务列表自动绑定当前项目路径
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { DesktopBridge } from "../desktop-bridge";
import { buildOfflineLimitation } from "../desktop-orchestration-repository";
import { readProjectPathConfig } from "../project-path";
import { HttpMediaRepository } from "./http-media-repository";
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

export type DesktopMediaBridge = Pick<
  DesktopBridge,
  "getSettings" | "getOrchestrationConfig" | "checkOrchestrationService"
>;

export class DesktopMediaRepository implements MediaRepository {
  readonly #bridge: DesktopMediaBridge;
  #baseUrl: string | undefined;

  constructor(options: { bridge: DesktopMediaBridge }) {
    this.#bridge = options.bridge;
  }

  async #delegate(requireProject: boolean): Promise<MediaRepository> {
    if (this.#baseUrl === undefined) {
      this.#baseUrl = (await this.#bridge.getOrchestrationConfig()).baseUrl;
    }
    const health = await this.#bridge.checkOrchestrationService();
    if (!health.reachable) {
      throw new Error(buildOfflineLimitation(this.#baseUrl));
    }
    const settings = await this.#bridge.getSettings();
    const rawProject = settings.logLibrary && settings.currentProjectPath
      ? readProjectPathConfig(settings.currentProjectPath)
      : undefined;
    if (requireProject && !rawProject) {
      throw new Error("请先设置日志库并选择项目目录");
    }
    return new HttpMediaRepository({ baseUrl: this.#baseUrl, projectPath: rawProject });
  }

  async getSettings(): Promise<MediaSettingsSnapshot> {
    return (await this.#delegate(false)).getSettings();
  }

  async updateSettings(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot> {
    return (await this.#delegate(false)).updateSettings(input);
  }

  async testConnection(modality: MediaModality): Promise<MediaConnectionTestResult> {
    return (await this.#delegate(false)).testConnection(modality);
  }

  async enhancePrompt(input: EnhanceMediaPromptInput): Promise<EnhancedMediaPrompt> {
    return (await this.#delegate(false)).enhancePrompt(input);
  }

  async startGeneration(input: GenerateMediaInput): Promise<MediaGenerationJob> {
    return (await this.#delegate(true)).startGeneration(input);
  }

  async getJob(jobId: string): Promise<MediaGenerationJob> {
    return (await this.#delegate(false)).getJob(jobId);
  }

  async listJobs(limit?: number): Promise<readonly MediaGenerationJob[]> {
    try {
      return await (await this.#delegate(true)).listJobs(limit);
    } catch {
      return [];
    }
  }

  async cancelJob(jobId: string): Promise<MediaGenerationJob> {
    return (await this.#delegate(false)).cancelJob(jobId);
  }
}
