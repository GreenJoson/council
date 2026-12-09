/**
 * @input  依赖：HttpRouteContext、PersistentBrowserDriver、PublishTaskStore、publish-copywriter、publish-export、platform-adapters 与 AssetStorage
 * @output 导出：registerPublishRoutes（注册 /api/v1/publish/* 与 /api/v1/topics/:topicId/publish/* REST 接口）
 * @pos    多平台内容分发与小红书封面/组图工坊的统一 HTTP 入口：平台登录态查询、打开持久 Chrome 登录窗、
 *         AI 生成多平台文案与组图卡片、PNG 卡片导出落盘到项目目录、单条/批量发布任务执行
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { stat } from "node:fs/promises";
import path from "node:path";
import express, { type Express } from "express";
import { z } from "zod/v4";
import { AssetStorage } from "../../assets/asset-storage.js";
import { loadAssetConfig } from "../../config.js";
import type { PromptEnhancerAgentPort } from "../../media/prompt-enhancer.js";
import { BrowserDriverError, PersistentBrowserDriver } from "../../publish/browser-driver.js";
import { executePlatformPublish } from "../../publish/platform-adapters.js";
import {
  PUBLISH_PLATFORM_IDS,
  PUBLISH_PLATFORMS,
  getPublishPlatform,
  type PublishPlatformId,
} from "../../publish/publish-catalog.js";
import { generatePublishCopyAndDeck } from "../../publish/publish-copywriter.js";
import { saveExportedCardPng } from "../../publish/publish-export.js";
import { invalidateTopicAssetsCache } from "../../topic-assets.js";
import {
  PublishTaskStore,
  type PublishMediaRef,
  type PublishTaskRecord,
} from "../../publish/publish-store.js";
import { HttpError, sendSuccess } from "../responses.js";
import { topicParamsSchema } from "../schemas.js";
import { parse, type HttpRouteContext } from "./context.js";

const platformIdSchema = z.enum(PUBLISH_PLATFORM_IDS);
const contentModeSchema = z.enum(["video", "image-note"]);
const submitModeSchema = z.enum(["review_in_browser", "save_draft"]);

const platformParamsSchema = z.strictObject({
  platformId: platformIdSchema,
});

const taskParamsSchema = z.strictObject({
  taskId: z.string().trim().min(1).max(128),
});

const mediaRefSchema = z.strictObject({
  relativePath: z.string().trim().min(1).max(2048).optional(),
  assetId: z.string().trim().min(1).max(256).optional(),
  name: z.string().trim().min(1).max(256),
  kind: z.enum(["video", "image"]),
}).refine((item) => Boolean(item.relativePath || item.assetId), {
  message: "素材必须提供项目相对路径或资产 ID。",
});

const copyBodySchema = z.strictObject({
  platforms: z.array(platformIdSchema).min(1).max(5),
  mode: contentModeSchema.default("video"),
  mediaNames: z.array(z.string().trim().min(1).max(256)).max(18).default([]),
  angle: z.string().trim().max(500).optional(),
  includeCardDeck: z.boolean().default(false),
  agentId: z.string().trim().max(128).optional(),
});

const createTasksBodySchema = z.strictObject({
  platforms: z.array(platformIdSchema).min(1).max(5),
  mode: contentModeSchema,
  submitMode: submitModeSchema.default("review_in_browser"),
  media: z.array(mediaRefSchema).min(1).max(18),
  cover: mediaRefSchema.optional(),
  title: z.string().trim().max(120).default(""),
  shortTitle: z.string().trim().max(40).optional(),
  description: z.string().trim().max(4000).default(""),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  collectionHint: z.string().trim().max(64).optional(),
  /** 可选按平台覆写文案（一次创建多平台批量任务时，各平台使用专属 AI 文案）。 */
  perPlatform: z.record(z.string(), z.strictObject({
    title: z.string().trim().max(120).optional(),
    shortTitle: z.string().trim().max(40).optional(),
    description: z.string().trim().max(4000).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    collectionHint: z.string().trim().max(64).optional(),
  })).optional(),
});

const updateTaskBodySchema = z.strictObject({
  mode: contentModeSchema.optional(),
  submitMode: submitModeSchema.optional(),
  media: z.array(mediaRefSchema).min(1).max(18).optional(),
  cover: mediaRefSchema.nullable().optional(),
  title: z.string().trim().max(120).optional(),
  shortTitle: z.string().trim().max(40).optional(),
  description: z.string().trim().max(4000).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  collectionHint: z.string().trim().max(64).optional(),
});

const runBatchBodySchema = z.strictObject({
  taskIds: z.array(z.string().trim().min(1).max(128)).min(1).max(20),
});

const reportTaskBodySchema = z.strictObject({
  status: z.enum(["needs_login", "ready_to_publish", "draft_saved", "failed"]),
  lastMessage: z.string().trim().max(1000).optional(),
  lastUrl: z.string().trim().max(2048).optional(),
  uploadedFiles: z.number().int().min(0).max(50).optional(),
  filledFields: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
});

const exportCardQuerySchema = z.strictObject({
  folder: z.string().trim().min(1).max(80),
  filename: z.string().trim().min(1).max(80),
});

function inferPublishMediaMime(filePath: string, kind: "video" | "image"): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mp4" || ext === ".m4v") return "video/mp4";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return kind === "video" ? "video/mp4" : "image/png";
}

export function registerPublishRoutes(app: Express, context: HttpRouteContext): void {
  const { config, database, orchestration, projectFiles } = context;
  const dataDir = path.dirname(config.databasePath);
  const driver = new PersistentBrowserDriver(dataDir);
  const store = new PublishTaskStore(dataDir);
  const assetStorage = new AssetStorage(config.assets ?? loadAssetConfig({}, dataDir), database);

  const agents: PromptEnhancerAgentPort | undefined = orchestration
    ? {
        listAvailableAgentIds: async () => {
          const snapshot = (await orchestration.capabilitiesFresh()) as {
            adapters?: ReadonlyArray<{ id: string; available: boolean; transportKind?: string }>;
          };
          const available = (snapshot.adapters ?? []).filter((item) => item.available);
          // 自动模式优先把轻快的 HTTP OpenAI 兼容 API 排在前面，避免默认拉起重型 CLI 子进程拖慢文案生成
          available.sort((a, b) => {
            const rank = (kind?: string) => (kind === "openai-compatible" ? 0 : 1);
            return rank(a.transportKind) - rank(b.transportKind);
          });
          return available.map((item) => item.id);
        },
        invokeOneShot: async (input) => await orchestration.invokeOneShot(input),
      }
    : undefined;

  async function resolveMediaAbsolutePath(
    topicProjectPath: string | undefined,
    ref: PublishMediaRef,
  ): Promise<string> {
    if (ref.relativePath) {
      const resolved = await projectFiles.resolveExistingFile(topicProjectPath, ref.relativePath);
      return resolved.absolutePath;
    }
    if (ref.assetId) {
      const asset = database.getAsset(ref.assetId);
      const storageRelative = assetStorage.relativePathFor(asset.sha256, asset.mime);
      const absolutePath = assetStorage.absolutePath(storageRelative);
      const info = await stat(absolutePath).catch(() => undefined);
      if (!info?.isFile()) {
        throw new HttpError(404, `资产文件不存在：${ref.name}`);
      }
      return absolutePath;
    }
    throw new HttpError(400, `无效的素材引用：${ref.name}`);
  }

  async function runSingleTask(task: PublishTaskRecord): Promise<PublishTaskRecord> {
    const topic = database.getTopic(task.topicId);
    const projectPath = topic.projectPath ?? task.projectPath;
    const mediaPaths: string[] = [];
    for (const ref of task.media) {
      mediaPaths.push(await resolveMediaAbsolutePath(projectPath, ref));
    }
    const coverPath = task.cover
      ? await resolveMediaAbsolutePath(projectPath, task.cover)
      : undefined;

    store.update(task.id, {
      status: "running",
      lastMessage: "正在打开创作者浏览器并注入素材…",
    });

    try {
      const result = await executePlatformPublish(driver, {
        platformId: task.platformId,
        mode: task.mode,
        submitMode: task.submitMode,
        mediaPaths,
        ...(coverPath ? { coverPath } : {}),
        title: task.title,
        ...(task.shortTitle ? { shortTitle: task.shortTitle } : {}),
        description: task.description,
        tags: task.tags,
        ...(task.collectionHint ? { collectionHint: task.collectionHint } : {}),
      });
      return store.update(task.id, {
        status: result.status,
        lastMessage: result.message,
        lastUrl: result.url,
        uploadedFiles: result.uploadedFiles,
        filledFields: result.filledFields,
      }) ?? task;
    } catch (error) {
      const message = error instanceof Error ? error.message : "发布执行失败。";
      return store.update(task.id, {
        status: "failed",
        lastMessage: message,
      }) ?? task;
    }
  }

  app.get("/api/v1/publish/platforms", async (_request, response) => {
    const browserExecutable = driver.getBrowserExecutable();
    const platforms = await Promise.all(
      PUBLISH_PLATFORMS.map(async (spec) => ({
        ...spec,
        profile: await driver.getProfileStatus(spec.id),
      })),
    );
    response.set("Cache-Control", "no-store");
    sendSuccess(response, {
      browserAvailable: Boolean(browserExecutable),
      browserName: browserExecutable ? path.basename(browserExecutable) : undefined,
      platforms,
    });
  });

  app.post("/api/v1/publish/platforms/:platformId/login", async (request, response) => {
    const { platformId } = parse(platformParamsSchema, request.params);
    const spec = getPublishPlatform(platformId);
    try {
      await driver.openPlatformWindow(platformId, spec.loginUrl);
    } catch (error) {
      if (error instanceof BrowserDriverError) {
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
    sendSuccess(
      response,
      {
        platformId,
        running: true,
        profileDir: driver.profileDir(platformId),
        loginUrl: spec.loginUrl,
      },
      `已打开 ${spec.name} 登录窗口，登录状态会自动持久保存。`,
    );
  });

  app.get("/api/v1/topics/:topicId/publish/tasks", (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    database.getTopic(topicId);
    response.set("Cache-Control", "no-store");
    sendSuccess(response, { items: store.listByTopic(topicId) });
  });

  app.post("/api/v1/topics/:topicId/publish/copy", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(copyBodySchema, request.body);
    const result = await generatePublishCopyAndDeck({
      database,
      input: {
        topicId,
        platforms: input.platforms,
        mode: input.mode,
        mediaNames: input.mediaNames,
        ...(input.angle ? { angle: input.angle } : {}),
        includeCardDeck: input.includeCardDeck,
        ...(input.agentId ? { agentId: input.agentId } : {}),
      },
      agents,
    });
    sendSuccess(response, result);
  });

  app.post(
    "/api/v1/topics/:topicId/publish/export-card",
    express.raw({ type: "image/png", limit: "12mb" }),
    async (request, response) => {
      const { topicId } = parse(topicParamsSchema, request.params);
      const query = parse(exportCardQuerySchema, request.query);
      const topic = database.getTopic(topicId);
      if (!topic.projectPath) {
        throw new HttpError(400, "当前议题未绑定本机项目目录，无法导出卡片图片。");
      }
      if (!Buffer.isBuffer(request.body)) {
        throw new HttpError(400, "请使用 image/png 二进制请求体上传导出卡片。");
      }
      const saved = await saveExportedCardPng({
        projectPath: topic.projectPath,
        folderName: query.folder,
        fileName: query.filename,
        bytes: request.body,
      });
      invalidateTopicAssetsCache(topicId);
      sendSuccess(response, saved, "卡片 PNG 已保存到项目目录。", 201);
    },
  );

  app.post("/api/v1/topics/:topicId/publish/tasks", (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(createTasksBodySchema, request.body);
    const topic = database.getTopic(topicId);
    const created: PublishTaskRecord[] = [];
    for (const platformId of input.platforms) {
      const spec = getPublishPlatform(platformId);
      const effectiveMode = spec.supportedModes.includes(input.mode)
        ? input.mode
        : spec.supportedModes[0]!;
      const override = input.perPlatform?.[platformId];
      created.push(
        store.create({
          topicId,
          ...(topic.projectPath ? { projectPath: topic.projectPath } : {}),
          platformId: platformId as PublishPlatformId,
          mode: effectiveMode,
          submitMode: input.submitMode,
          media: input.media,
          ...(input.cover ? { cover: input.cover } : {}),
          title: override?.title ?? input.title,
          ...(override?.shortTitle ?? input.shortTitle
            ? { shortTitle: override?.shortTitle ?? input.shortTitle }
            : {}),
          description: override?.description ?? input.description,
          tags: override?.tags ?? input.tags,
          ...(override?.collectionHint ?? input.collectionHint
            ? { collectionHint: override?.collectionHint ?? input.collectionHint }
            : {}),
        }),
      );
    }
    sendSuccess(response, { items: created }, `已创建 ${String(created.length)} 条发布任务。`, 201);
  });

  app.put("/api/v1/publish/tasks/:taskId", (request, response) => {
    const { taskId } = parse(taskParamsSchema, request.params);
    const input = parse(updateTaskBodySchema, request.body);
    const updated = store.update(taskId, input);
    if (!updated) {
      throw new HttpError(404, "发布任务不存在。");
    }
    sendSuccess(response, updated, "发布任务已更新。");
  });

  app.delete("/api/v1/publish/tasks/:taskId", (request, response) => {
    const { taskId } = parse(taskParamsSchema, request.params);
    if (!store.delete(taskId)) {
      throw new HttpError(404, "发布任务不存在。");
    }
    sendSuccess(response, { deleted: true }, "发布任务已删除。");
  });

  app.post("/api/v1/publish/tasks/:taskId/prepare", async (request, response) => {
    const { taskId } = parse(taskParamsSchema, request.params);
    const task = store.get(taskId);
    if (!task) {
      throw new HttpError(404, "发布任务不存在。");
    }
    const topic = database.getTopic(task.topicId);
    const projectPath = topic.projectPath ?? task.projectPath;
    const spec = getPublishPlatform(task.platformId);
    const targetUrl =
      task.mode === "image-note" && spec.imagePublishUrl
        ? spec.imagePublishUrl
        : spec.videoPublishUrl;

    const mediaFiles: Array<{ path: string; name: string; mimeType: string; byteSize: number }> = [];
    for (const ref of task.media) {
      const absPath = await resolveMediaAbsolutePath(projectPath, ref);
      const info = await stat(absPath);
      mediaFiles.push({
        path: absPath,
        name: path.basename(absPath) || ref.name,
        mimeType: inferPublishMediaMime(absPath, ref.kind),
        byteSize: info.size,
      });
    }
    let coverFile: { path: string; name: string; mimeType: string; byteSize: number } | undefined;
    if (task.cover) {
      const absCover = await resolveMediaAbsolutePath(projectPath, task.cover);
      const coverInfo = await stat(absCover);
      coverFile = {
        path: absCover,
        name: path.basename(absCover) || task.cover.name,
        mimeType: inferPublishMediaMime(absCover, "image"),
        byteSize: coverInfo.size,
      };
    }

    const updated =
      store.update(task.id, {
        status: "running",
        lastMessage: "正在右侧内置浏览器中上传素材并填入文案…",
      }) ?? task;

    sendSuccess(response, {
      task: updated,
      platform: spec,
      targetUrl,
      mediaFiles,
      ...(coverFile ? { coverFile } : {}),
    });
  });

  app.post("/api/v1/publish/tasks/:taskId/report", (request, response) => {
    const { taskId } = parse(taskParamsSchema, request.params);
    const input = parse(reportTaskBodySchema, request.body);
    const updated = store.update(taskId, {
      status: input.status,
      ...(input.lastMessage !== undefined ? { lastMessage: input.lastMessage } : {}),
      ...(input.lastUrl !== undefined ? { lastUrl: input.lastUrl } : {}),
      ...(input.uploadedFiles !== undefined ? { uploadedFiles: input.uploadedFiles } : {}),
      ...(input.filledFields !== undefined ? { filledFields: input.filledFields } : {}),
    });
    if (!updated) {
      throw new HttpError(404, "发布任务不存在。");
    }
    sendSuccess(response, updated, updated.lastMessage);
  });

  app.post("/api/v1/publish/tasks/:taskId/run", async (request, response) => {
    const { taskId } = parse(taskParamsSchema, request.params);
    const task = store.get(taskId);
    if (!task) {
      throw new HttpError(404, "发布任务不存在。");
    }
    const updated = await runSingleTask(task);
    sendSuccess(response, updated, updated.lastMessage);
  });

  app.post("/api/v1/topics/:topicId/publish/run-batch", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const { taskIds } = parse(runBatchBodySchema, request.body);
    database.getTopic(topicId);

    const results: PublishTaskRecord[] = [];
    for (const taskId of taskIds) {
      const task = store.get(taskId);
      if (!task || task.topicId !== topicId) continue;
      const updated = await runSingleTask(task);
      results.push(updated);
      if (updated.status === "needs_login") {
        // 遇到未登录平台先停下来，避免同时弹出多个登录窗干扰用户扫码。
        break;
      }
    }
    sendSuccess(response, { items: results }, `已完成 ${String(results.length)} 条发布任务执行。`);
  });
}
