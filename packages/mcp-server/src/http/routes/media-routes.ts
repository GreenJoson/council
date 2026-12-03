/**
 * @input  依赖：HttpRouteContext（配置、数据库、可选编排服务）、AssetService、SecretStore 与 media/MediaStudioService
 * @output 导出：registerMediaRoutes（注册 /api/v1/settings/media* 与 /api/v1/media/* 多模态 REST 接口）
 * @pos    多模态配置、AI 提示词精修与生图/生视频异步任务及工作流闭环挂接的唯一 HTTP 入口
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import path from "node:path";
import type { Express } from "express";
import { z } from "zod/v4";
import { AssetService } from "../../assets/asset-service.js";
import { loadAssetConfig } from "../../config.js";
import { MacOsKeychainSecretStore, UnavailableSecretStore } from "../../keychain-secret-store.js";
import {
  IMAGE_PROVIDER_TEMPLATE_IDS,
  MEDIA_MODALITY_KINDS,
  PROMPT_ENHANCE_PRESETS,
  PROMPT_OUTPUT_LANGUAGES,
  VIDEO_PROVIDER_TEMPLATE_IDS,
} from "../../media/media-catalog.js";
import { MediaStudioService } from "../../media/media-job-manager.js";
import { MediaSettingsStore } from "../../media/media-settings-store.js";
import { sendSuccess } from "../responses.js";
import { parse, type HttpRouteContext } from "./context.js";

const modalitySchema = z.enum(MEDIA_MODALITY_KINDS);
const aspectRatioSchema = z.enum(["16:9", "9:16", "1:1"]);
const resolutionSchema = z.enum(["720p", "1080p"]);

const updateSettingsBodySchema = z.strictObject({
  image: z.strictObject({
    enabled: z.boolean().optional(),
    templateId: z.enum(IMAGE_PROVIDER_TEMPLATE_IDS).optional(),
    baseUrl: z.string().max(500).optional(),
    model: z.string().max(200).optional(),
    defaultSize: z.string().max(32).optional(),
    quality: z.enum(["standard", "hd", "high"]).optional(),
    transparentBackground: z.boolean().optional(),
    apiKey: z.string().max(4_000).optional(),
    clearApiKey: z.boolean().optional(),
  }).optional(),
  video: z.strictObject({
    enabled: z.boolean().optional(),
    templateId: z.enum(VIDEO_PROVIDER_TEMPLATE_IDS).optional(),
    baseUrl: z.string().max(500).optional(),
    model: z.string().max(200).optional(),
    aspectRatio: aspectRatioSchema.optional(),
    resolution: resolutionSchema.optional(),
    durationSeconds: z.int().min(2).max(30).optional(),
    apiKey: z.string().max(4_000).optional(),
    clearApiKey: z.boolean().optional(),
  }).optional(),
  promptAssistant: z.strictObject({
    preferredAgentId: z.string().max(128).optional(),
    defaultLanguage: z.enum(PROMPT_OUTPUT_LANGUAGES).optional(),
  }).optional(),
});

const testConnectionBodySchema = z.strictObject({
  modality: modalitySchema,
});

const enhancePromptBodySchema = z.strictObject({
  projectPath: z.string().trim().min(1).max(4_096).optional(),
  modality: modalitySchema,
  rawPrompt: z.string().trim().min(1).max(4_000),
  preset: z.enum(PROMPT_ENHANCE_PRESETS).optional(),
  language: z.enum(PROMPT_OUTPUT_LANGUAGES).optional(),
  aspectRatio: z.string().trim().max(32).optional(),
  durationSeconds: z.int().min(2).max(30).optional(),
  agentId: z.string().trim().max(128).optional(),
  context: z.strictObject({
    topicId: z.string().trim().max(256).optional(),
    decisionId: z.string().trim().max(256).optional(),
    workflowRoundId: z.string().trim().max(256).optional(),
  }).optional(),
});

const startJobBodySchema = z.strictObject({
  projectPath: z.string().trim().min(1).max(4_096),
  modality: modalitySchema,
  prompt: z.string().trim().min(1).max(8_000),
  negativePrompt: z.string().trim().max(2_000).optional(),
  size: z.string().trim().max(32).optional(),
  aspectRatio: aspectRatioSchema.optional(),
  resolution: resolutionSchema.optional(),
  durationSeconds: z.int().min(2).max(30).optional(),
  transparentBackground: z.boolean().optional(),
  referenceAssetIds: z.array(z.string().trim().min(1).max(256)).max(4).optional(),
  binding: z.strictObject({
    assetLink: z.strictObject({
      targetKind: z.enum(["work_item", "message", "decision"]),
      targetId: z.string().trim().min(1).max(256),
      role: z.enum(["reference", "output", "final", "brief"]).optional(),
    }).optional(),
    workflowRound: z.strictObject({
      roundId: z.string().trim().min(1).max(256),
      entryTitle: z.string().trim().max(240).optional(),
    }).optional(),
  }).optional(),
});

const listJobsQuerySchema = z.strictObject({
  project: z.string().trim().min(1).max(4_096),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const jobParamsSchema = z.strictObject({
  jobId: z.string().trim().min(1).max(256),
});

export function createMediaStudioService(context: HttpRouteContext): MediaStudioService {
  const { config, database, orchestration } = context;
  const dataDir = path.dirname(config.databasePath);
  const assetConfig = config.assets ?? loadAssetConfig({}, dataDir);
  const assets = new AssetService(database, assetConfig);
  const secrets = config.mediaSecretStore
    ?? (config.keychainCommand
      ? new MacOsKeychainSecretStore(config.keychainCommand)
      : new UnavailableSecretStore());
  const codexRuntime = config.mediaCodexRuntime ?? orchestration?.codexRuntime;
  const settingsStore = new MediaSettingsStore({
    dataDir,
    secrets,
    codexRuntime,
    dnsLookup: config.mediaDnsLookup,
  });

  return new MediaStudioService({
    database,
    assets,
    settings: settingsStore,
    maxAssetBytes: assetConfig.maxBytes,
    codexRuntime,
    dnsLookup: config.mediaDnsLookup,
    pollIntervalMs: config.mediaPollIntervalMs,
    maxActiveTotal: config.mediaMaxConcurrentJobs,
    maxActivePerProject: config.mediaMaxConcurrentPerProject,
    ...(orchestration
      ? {
          agents: {
            listAvailableAgentIds: async () => {
              const snapshot = (await orchestration.capabilitiesFresh()) as {
                adapters?: ReadonlyArray<{ id: string; available: boolean }>;
              };
              return (snapshot.adapters ?? []).filter((item) => item.available).map((item) => item.id);
            },
            invokeOneShot: async (input) => await orchestration.invokeOneShot(input),
          },
        }
      : {}),
  });
}

export function registerMediaRoutes(app: Express, studio: MediaStudioService): void {

  app.get("/api/v1/settings/media", async (_request, response) => {
    sendSuccess(response, await studio.getSettings());
  });

  app.put("/api/v1/settings/media", async (request, response) => {
    const input = parse(updateSettingsBodySchema, request.body);
    sendSuccess(response, await studio.updateSettings(input), "多模态设置已保存。");
  });

  app.post("/api/v1/settings/media/actions/test", async (request, response) => {
    const input = parse(testConnectionBodySchema, request.body);
    sendSuccess(response, await studio.testConnection(input.modality));
  });

  app.post("/api/v1/media/prompts/enhance", async (request, response) => {
    const input = parse(enhancePromptBodySchema, request.body);
    sendSuccess(response, await studio.enhancePrompt(input));
  });

  app.get("/api/v1/media/jobs", (request, response) => {
    const query = parse(listJobsQuerySchema, request.query);
    sendSuccess(response, studio.listJobs(query.project, query.limit));
  });

  app.post("/api/v1/media/jobs", async (request, response) => {
    const input = parse(startJobBodySchema, request.body);
    const job = await studio.startGeneration(input);
    sendSuccess(response, job, job.status === "succeeded" ? "生成已完成。" : "生成任务已提交。", 201);
  });

  app.get("/api/v1/media/jobs/:jobId", (request, response) => {
    const { jobId } = parse(jobParamsSchema, request.params);
    sendSuccess(response, studio.getJob(jobId));
  });

  app.post("/api/v1/media/jobs/:jobId/actions/cancel", (request, response) => {
    const { jobId } = parse(jobParamsSchema, request.params);
    sendSuccess(response, studio.cancelJob(jobId), "生成任务已取消。");
  });
}
