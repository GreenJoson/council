/**
 * @input  依赖：project-files 的 resolveApiBaseUrl、http-client 的 createApiUrl 与 requestApiData
 * @output 导出：PublishPlatformId、PublishPlatformInfo、PublishTask、GeneratedCardDeck、
 *         loadPublishPlatforms、openPlatformLoginWindow、generateTopicPublishCopy、
 *         exportCardPngToTopic、loadTopicPublishTasks、createTopicPublishTasks、
 *         deletePublishTask、runPublishTask、runBatchPublishTasks
 * @pos    多平台内容分发与小红书封面/组图工坊的前端数据边界
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createApiUrl, requestApiData } from "./http-client";
import { resolveApiBaseUrl } from "./project-files";

export type PublishPlatformId =
  | "weixin-channels"
  | "xiaohongshu"
  | "douyin"
  | "bilibili"
  | "kuaishou";

export type PublishContentMode = "video" | "image-note";
export type PublishSubmitMode = "review_in_browser" | "save_draft";
export type PublishTaskStatus =
  | "draft"
  | "running"
  | "needs_login"
  | "ready_to_publish"
  | "draft_saved"
  | "failed";

export interface PublishPlatformInfo {
  id: PublishPlatformId;
  name: string;
  shortLabel: string;
  accentColor: string;
  loginUrl: string;
  videoPublishUrl: string;
  imagePublishUrl?: string;
  supportedModes: PublishContentMode[];
  limits: {
    titleMaxChars?: number;
    shortTitleMaxChars?: number;
    descriptionMaxChars: number;
    maxTags: number;
  };
  notes: string;
  profile: {
    hasProfile: boolean;
    sessionRunning: boolean;
    lastUpdatedAt?: string;
  };
}

export interface PublishPlatformsResponse {
  browserAvailable: boolean;
  browserName?: string;
  platforms: PublishPlatformInfo[];
}

export interface PublishMediaRef {
  relativePath?: string;
  assetId?: string;
  name: string;
  kind: "video" | "image";
}

export interface PublishTask {
  id: string;
  topicId: string;
  projectPath?: string;
  platformId: PublishPlatformId;
  mode: PublishContentMode;
  submitMode: PublishSubmitMode;
  media: PublishMediaRef[];
  cover?: PublishMediaRef;
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
  status: PublishTaskStatus;
  lastMessage?: string;
  lastUrl?: string;
  uploadedFiles?: number;
  filledFields?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface GeneratedPlatformCopy {
  platformId: PublishPlatformId;
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
}

export interface GeneratedCardSlide {
  kind: "cover" | "content" | "ending";
  kicker: string;
  bigNumber?: string;
  title: string;
  subtitle?: string;
  bullets: string[];
  highlight?: string;
  footer: string;
}

export interface GeneratedCardDeck {
  brandName: string;
  noteTitle: string;
  noteBody: string;
  tags: string[];
  slides: GeneratedCardSlide[];
}

export interface PublishCopyResponse {
  source: "agent" | "template";
  agentId?: string;
  copies: Record<string, GeneratedPlatformCopy>;
  cardDeck?: GeneratedCardDeck;
}

export interface ExportedCardResult {
  name: string;
  folderRelativePath: string;
  relativePath: string;
  byteSize: number;
}

async function requireBaseUrl(): Promise<string> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) {
    throw new Error("当前运行模式未连接本地 Council 服务。");
  }
  return baseUrl;
}

export async function loadPublishPlatforms(): Promise<PublishPlatformsResponse> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) {
    return { browserAvailable: false, platforms: [] };
  }
  const url = createApiUrl(baseUrl, "/api/v1/publish/platforms");
  return requestApiData(fetch, url, (data) => data as PublishPlatformsResponse, {
    method: "GET",
  });
}

export async function openPlatformLoginWindow(platformId: PublishPlatformId): Promise<{
  platformId: PublishPlatformId;
  running: boolean;
  loginUrl: string;
}> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/publish/platforms/${encodeURIComponent(platformId)}/login`);
  return requestApiData(fetch, url, (data) => data as { platformId: PublishPlatformId; running: boolean; loginUrl: string }, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export async function loadTopicPublishTasks(topicId: string): Promise<PublishTask[]> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) return [];
  const url = createApiUrl(baseUrl, `/api/v1/topics/${encodeURIComponent(topicId)}/publish/tasks`);
  const res = await requestApiData(fetch, url, (data) => data as { items: PublishTask[] }, {
    method: "GET",
  });
  return Array.isArray(res.items) ? res.items : [];
}

export async function generateTopicPublishCopy(
  topicId: string,
  payload: {
    platforms: PublishPlatformId[];
    mode: PublishContentMode;
    mediaNames: string[];
    angle?: string;
    includeCardDeck?: boolean;
    agentId?: string;
  },
): Promise<PublishCopyResponse> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/topics/${encodeURIComponent(topicId)}/publish/copy`);
  return requestApiData(fetch, url, (data) => data as PublishCopyResponse, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function exportCardPngToTopic(
  topicId: string,
  folder: string,
  filename: string,
  pngBlob: Blob,
): Promise<ExportedCardResult> {
  const url = createApiUrl(
    await requireBaseUrl(),
    `/api/v1/topics/${encodeURIComponent(topicId)}/publish/export-card`,
    { folder, filename },
  );
  return requestApiData(fetch, url, (data) => data as ExportedCardResult, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: pngBlob,
  });
}

export async function createTopicPublishTasks(
  topicId: string,
  payload: {
    platforms: PublishPlatformId[];
    mode: PublishContentMode;
    submitMode: PublishSubmitMode;
    media: PublishMediaRef[];
    cover?: PublishMediaRef;
    title: string;
    shortTitle?: string;
    description: string;
    tags: string[];
    collectionHint?: string;
    perPlatform?: Record<string, {
      title?: string;
      shortTitle?: string;
      description?: string;
      tags?: string[];
      collectionHint?: string;
    }>;
  },
): Promise<PublishTask[]> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/topics/${encodeURIComponent(topicId)}/publish/tasks`);
  const res = await requestApiData(fetch, url, (data) => data as { items: PublishTask[] }, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return Array.isArray(res.items) ? res.items : [];
}

export async function deletePublishTask(taskId: string): Promise<void> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/publish/tasks/${encodeURIComponent(taskId)}`);
  await requestApiData(fetch, url, (data) => data, { method: "DELETE" });
}

export interface PreparedPublishTask {
  task: PublishTask;
  platform: PublishPlatformInfo & { loginUrlHints?: string[] };
  targetUrl: string;
  mediaFiles: Array<{
    path: string;
    name: string;
    mimeType: string;
    byteSize: number;
  }>;
  coverFile?: {
    path: string;
    name: string;
    mimeType: string;
    byteSize: number;
  };
}

export async function preparePublishTask(taskId: string): Promise<PreparedPublishTask> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/publish/tasks/${encodeURIComponent(taskId)}/prepare`);
  return requestApiData(fetch, url, (data) => data as PreparedPublishTask, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export async function reportPublishTaskResult(
  taskId: string,
  payload: {
    status: "needs_login" | "ready_to_publish" | "draft_saved" | "failed";
    lastMessage?: string;
    lastUrl?: string;
    uploadedFiles?: number;
    filledFields?: string[];
  },
): Promise<PublishTask> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/publish/tasks/${encodeURIComponent(taskId)}/report`);
  return requestApiData(fetch, url, (data) => data as PublishTask, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function runPublishTask(taskId: string): Promise<PublishTask> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/publish/tasks/${encodeURIComponent(taskId)}/run`);
  return requestApiData(fetch, url, (data) => data as PublishTask, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export async function runBatchPublishTasks(topicId: string, taskIds: string[]): Promise<PublishTask[]> {
  const url = createApiUrl(await requireBaseUrl(), `/api/v1/topics/${encodeURIComponent(topicId)}/publish/run-batch`);
  const res = await requestApiData(fetch, url, (data) => data as { items: PublishTask[] }, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskIds }),
  });
  return Array.isArray(res.items) ? res.items : [];
}
