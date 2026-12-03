/**
 * @input  依赖：types/media-studio 的多模态设置、提示词精修与生图/生视频任务契约
 * @output 导出：MediaRepository 抽象接口
 * @pos    Web 端访问多模态配置、AI 提示词润色及生图/生视频异步任务的数据边界（HTTP / Desktop / Mock 同构）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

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

export interface MediaRepository {
  getSettings(): Promise<MediaSettingsSnapshot>;
  updateSettings(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot>;
  testConnection(modality: MediaModality): Promise<MediaConnectionTestResult>;
  enhancePrompt(input: EnhanceMediaPromptInput): Promise<EnhancedMediaPrompt>;
  startGeneration(input: GenerateMediaInput): Promise<MediaGenerationJob>;
  getJob(jobId: string): Promise<MediaGenerationJob>;
  listJobs(limit?: number): Promise<readonly MediaGenerationJob[]>;
  cancelJob(jobId: string): Promise<MediaGenerationJob>;
}
