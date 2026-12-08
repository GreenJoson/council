/**
 * @input  依赖：HttpRouteContext（HTTP 配置、CouncilDatabase、可选编排服务、项目文件预览服务）、项目路径规范化、Zod schema 与统一响应
 * @output 导出：注册议题列表/详情/创建/更正/关闭/预览与永久删除、项目文件只读预览（HTML 附页面视图地址）、在系统浏览器中打开项目 HTML、项目图片出站、消息发布（自动关联正文引用的资产库图片）
 *         与决策记录/接受 REST 的 registerTopicRoutes
 * @pos    WebUI 与桌面壳访问议题 canonical 内容数据的 HTTP 路由模块；桌面模式人类消息经 Rust 直写 SQLite 不经这里，
 *         其资产关联由前端发布后补调资产链接接口
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import path from "node:path";
import { z } from "zod/v4";
import { AssetStorage } from "../../assets/asset-storage.js";
import { loadAssetConfig, resolveGitCommand, resolveDelegationRoot } from "../../config.js";
import type { Express } from "express";
import { linkReferencedAssets } from "../../assets/asset-references.js";
import { logger } from "../../logger.js";
import { openInSystemBrowser, revealInFileManager } from "../../project-file-view.js";
import { normalizeProjectPath } from "../../project-path.js";
import { listTopicAssets } from "../../topic-assets.js";
import { VideoPosterService } from "../../video-poster.js";
import { HttpError, sendInlineBytes, sendInlineFile, sendSuccess } from "../responses.js";
import {
  acceptDecisionsBodySchema,
  createDecisionBodySchema,
  createMessageBodySchema,
  createTopicBodySchema,
  emptyActionBodySchema,
  listTopicsQuerySchema,
  projectFileReferenceSchema,
  topicDetailQuerySchema,
  topicParamsSchema,
  updateTopicBodySchema,
} from "../schemas.js";
import { parse, type HttpRouteContext } from "./context.js";

export function registerTopicRoutes(app: Express, context: HttpRouteContext): void {
  const { config, database, orchestration, projectFiles, fileView } = context;
  const videoPosters = new VideoPosterService(path.dirname(config.databasePath));

  const directory = path.dirname(config.databasePath);
  const cleanup = {
    gitCommand: config.gitCommand ?? resolveGitCommand({}),
    root: config.delegationWorktreeRoot ?? resolveDelegationRoot({}, directory),
    pipelineBusy: (id: string, tasks: string[]) => orchestration?.pipelines?.isTopicBusy(id, tasks) ?? false,
    storage: new AssetStorage(config.assets ?? loadAssetConfig({}, directory), database),
  };
  for (const id of database.topicDeletion.pending()) {
    try {
      database.topicDeletion.finish(id, cleanup);
    } catch {
      logger.warn("topic-cleanup", "上次删除的文件仍待回收，将在下次启动时重试。");
    }
  }
  app.get("/api/v1/topics/:topicId/deletion", (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    response.set("Cache-Control", "no-store");
    sendSuccess(response, database.topicDeletion.preview(topicId, cleanup));
  });
  app.delete("/api/v1/topics/:topicId", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const { token } = parse(z.object({ token: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(), request.body);
    if (orchestration && database.topicDeletion.needsRuntimeClose(topicId, token, cleanup)) {
      await orchestration.closeTopicRuntimeBindings(topicId, "topic-deleted");
    }
    database.topicDeletion.remove(topicId, token, cleanup);
    sendSuccess(response, { deleted: true });
  });

  app.get("/api/v1/topics", (request, response) => {
    const query = parse(listTopicsQuerySchema, request.query);
    const result = database.listTopics({
      ...(query.projectPath
        ? { projectPath: normalizeProjectPath(query.projectPath) }
        : {}),
      ...(query.status ? { status: query.status } : {}),
      limit: query.limit ?? config.defaultMessageLimit,
      offset: query.offset,
    });
    sendSuccess(response, result);
  });

  app.get("/api/v1/topics/:topicId", (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    const query = parse(topicDetailQuerySchema, request.query);
    const detail = database.getTopicDetail(
      params.topicId,
      query.messageLimit ?? config.defaultMessageLimit,
      query.messageOffset,
    );
    sendSuccess(response, detail);
  });

  app.post("/api/v1/topics", (request, response) => {
    const body: unknown = request.body;
    const input = parse(createTopicBodySchema, body);
    const projectPath = normalizeProjectPath(input.projectPath);
    const topic = database.createTopicAsActor({
      title: input.title,
      question: input.question,
      constraints: input.constraints,
      ...(projectPath ? { projectPath } : {}),
      actorId: "human",
    });
    sendSuccess(response, topic, "议题已创建。", 201);
  });

  app.get("/api/v1/topics/:topicId/files", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const query = parse(
      z.strictObject({
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(24),
      }),
      request.query,
    );
    response.set("Cache-Control", "no-store");
    const { projectPath } = database.getTopic(topicId);
    const items = await projectFiles.listFiles(projectPath, query.q ?? "", query.limit);
    sendSuccess(response, { items });
  });

  app.post("/api/v1/topics/:topicId/files/preview", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.body);
    response.set("Cache-Control", "no-store");
    const { projectPath } = database.getTopic(topicId);
    const preview = await projectFiles.preview(projectPath, input.href, input.basePath);
    if (preview.kind !== "html" || !projectPath) {
      sendSuccess(response, preview);
      return;
    }
    // 页面视图端口起不来时仍返回源码，界面退回源码视图。
    const viewUrl = await fileView.issue(projectPath, preview.relativePath).catch((error: unknown) => {
      logger.warn("http-api", "HTML 页面视图端口不可用，预览退回源码", error);
      return undefined;
    });
    sendSuccess(response, viewUrl ? { ...preview, viewUrl } : preview);
  });

  // 「在浏览器中打开」：只接受项目内 HTML 文件，交给系统默认程序打开原文件，与双击同效。
  app.post("/api/v1/topics/:topicId/files/open", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.body);
    await openInSystemBrowser(await projectFiles.resolveHtml(database.getTopic(topicId).projectPath, input.href, input.basePath));
    sendSuccess(response, { opened: true });
  });

  // 消息正文里 `![](docs/x.png)` 这类项目相对路径图片：浏览器 <img> 直接取字节，只读、不入库。
  app.get("/api/v1/topics/:topicId/files/image", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.query);
    const image = await projectFiles.image(database.getTopic(topicId).projectPath, input.href, input.basePath);
    sendInlineBytes(response, { mime: image.mime, filename: image.name, bytes: image.bytes });
  });

  app.get("/api/v1/topics/:topicId/files/video", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.query);
    const video = await projectFiles.video(database.getTopic(topicId).projectPath, input.href, input.basePath);
    sendInlineFile(
      response,
      { mime: video.mime, filename: video.name, absolutePath: video.absolutePath, byteSize: video.byteSize },
      request.headers.range,
    );
  });

  app.get("/api/v1/topics/:topicId/files/video-poster", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.query);
    const video = await projectFiles.video(database.getTopic(topicId).projectPath, input.href, input.basePath);
    const poster = await videoPosters.extract(video);
    if (!poster) {
      throw new HttpError(404, "无法生成该视频的封面帧。");
    }
    sendInlineBytes(response, poster);
  });

  app.post("/api/v1/topics/:topicId/files/reveal", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    const input = parse(projectFileReferenceSchema, request.body);
    const target = await projectFiles.resolveExistingFile(
      database.getTopic(topicId).projectPath,
      input.href,
      input.basePath,
    );
    await revealInFileManager(target.absolutePath);
    sendSuccess(response, { relativePath: target.relativePath }, "已在文件管理器中定位该文件。");
  });

  app.get("/api/v1/topics/:topicId/assets", async (request, response) => {
    const { topicId } = parse(topicParamsSchema, request.params);
    sendSuccess(response, await listTopicAssets(database, topicId));
  });

  app.put("/api/v1/topics/:topicId", (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    const input = parse(updateTopicBodySchema, request.body);
    const topic = database.updateTopicAsActor({
      topicId: params.topicId,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.question !== undefined ? { question: input.question } : {}),
      ...(input.constraints !== undefined ? { constraints: input.constraints } : {}),
      expectedUpdatedAt: input.expectedUpdatedAt,
      actorId: "human",
    });
    sendSuccess(response, topic, "议题已更新。");
  });

  app.post("/api/v1/topics/:topicId/actions/close", async (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    parse(emptyActionBodySchema, request.body ?? {});
    if (orchestration) {
      orchestration.abandonCycle(params.topicId);
      await orchestration.closeTopicRuntimeBindings(params.topicId, "topic-closed");
    }
    const topic = database.closeTopicAsActor({
      topicId: params.topicId,
      actorId: "human",
    });
    sendSuccess(response, topic, "议题已关闭，讨论历史仍被保留。");
  });

  app.post("/api/v1/topics/:topicId/messages", (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    const body: unknown = request.body;
    const input = parse(createMessageBodySchema, body);
    const message = database.createMessageAsActor({
      topicId: params.topicId,
      actorId: "human",
      kind: input.kind,
      content: input.content,
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
    });
    linkReferencedAssets(database, input.content, "message", message.id);
    sendSuccess(response, message, "消息已发布。", 201);
  });

  app.post("/api/v1/topics/:topicId/decisions", async (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    const body: unknown = request.body;
    const input = parse(createDecisionBodySchema, body);
    const decision = database.createDecisionAsActor({
      topicId: params.topicId,
      title: input.title,
      decision: input.decision,
      rationale: input.rationale,
      alternatives: input.alternatives,
      status: input.status,
      actorId: "human",
    });
    if (decision.status === "accepted" && orchestration) {
      await orchestration.closeTopicRuntimeBindings(params.topicId);
    }
    sendSuccess(response, decision, "决策已记录。", 201);
  });

  app.post("/api/v1/topics/:topicId/decisions/accept", async (request, response) => {
    const params = parse(topicParamsSchema, request.params);
    const input = parse(acceptDecisionsBodySchema, request.body);
    const decisions = database.acceptDecisionsAsActor({
      topicId: params.topicId,
      decisionIds: input.decisionIds,
      actorId: "human",
    });
    if (database.getTopic(params.topicId).status === "decided" && orchestration) {
      await orchestration.closeTopicRuntimeBindings(params.topicId);
    }
    sendSuccess(response, decisions, "决策已接受。");
  });
}
