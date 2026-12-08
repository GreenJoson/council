/**
 * @input  依赖：project-files 的 resolveApiBaseUrl、http-client 的 createApiUrl 与 requestApiData
 * @output 导出：TopicAssetKind、TopicAssetSource、TopicAssetItem、TopicAssetsResult、
 *         loadTopicAssets（拉取议题资产并解析可播放/可预览 URL）、archiveProjectAssetToLibrary（一键收入项目资产库）
 * @pos    议题内「资产」Tab 的前端数据边界；mock 模式返回空列表，http/desktop 模式直连 /api/v1/topics/:topicId/assets
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createApiUrl, requestApiData } from "./http-client";
import { resolveApiBaseUrl } from "./project-files";

export type TopicAssetKind = "video" | "image" | "document";
export type TopicAssetSource = "library" | "project";

export interface TopicAssetItem {
  id: string;
  source: TopicAssetSource;
  kind: TopicAssetKind;
  category: string;
  name: string;
  mime: string;
  byteSize: number;
  updatedAt: string;
  relativePath?: string;
  assetId?: string;
  contentUrl?: string;
  thumbnailUrl?: string;
  prompt?: string;
}

export interface TopicAssetsResult {
  topicId: string;
  projectPath?: string;
  counts: {
    all: number;
    video: number;
    image: number;
    document: number;
  };
  categories: string[];
  items: TopicAssetItem[];
}

function emptyResult(topicId: string): TopicAssetsResult {
  return {
    topicId,
    counts: { all: 0, video: 0, image: 0, document: 0 },
    categories: [],
    items: [],
  };
}

function parseTopicAssets(data: unknown, baseUrl: string): TopicAssetsResult {
  if (!data || typeof data !== "object") {
    throw new Error("议题资产响应格式无效。");
  }
  const raw = data as Record<string, unknown>;
  const topicId = typeof raw.topicId === "string" ? raw.topicId : "";
  const projectPath = typeof raw.projectPath === "string" ? raw.projectPath : undefined;
  const rawCounts = (raw.counts && typeof raw.counts === "object" ? raw.counts : {}) as Record<string, unknown>;
  const categories = Array.isArray(raw.categories)
    ? raw.categories.filter((entry): entry is string => typeof entry === "string")
    : [];
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: TopicAssetItem[] = rawItems.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const kind = item.kind === "video" || item.kind === "image" || item.kind === "document" ? item.kind : undefined;
    const source = item.source === "library" || item.source === "project" ? item.source : undefined;
    if (!kind || !source || typeof item.id !== "string" || typeof item.name !== "string") return [];
    const contentPath = typeof item.contentPath === "string" ? item.contentPath : undefined;
    const thumbnailPath = typeof item.thumbnailPath === "string" ? item.thumbnailPath : undefined;
    return [{
      id: item.id,
      source,
      kind,
      category: typeof item.category === "string" ? item.category : "其他",
      name: item.name,
      mime: typeof item.mime === "string" ? item.mime : "application/octet-stream",
      byteSize: typeof item.byteSize === "number" ? item.byteSize : 0,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
      ...(typeof item.relativePath === "string" ? { relativePath: item.relativePath } : {}),
      ...(typeof item.assetId === "string" ? { assetId: item.assetId } : {}),
      ...(contentPath ? { contentUrl: new URL(contentPath, baseUrl).toString() } : {}),
      ...(thumbnailPath ? { thumbnailUrl: new URL(thumbnailPath, baseUrl).toString() } : {}),
      ...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}),
    }];
  });
  return {
    topicId,
    ...(projectPath ? { projectPath } : {}),
    counts: {
      all: typeof rawCounts.all === "number" ? rawCounts.all : items.length,
      video: typeof rawCounts.video === "number" ? rawCounts.video : items.filter((i) => i.kind === "video").length,
      image: typeof rawCounts.image === "number" ? rawCounts.image : items.filter((i) => i.kind === "image").length,
      document: typeof rawCounts.document === "number" ? rawCounts.document : items.filter((i) => i.kind === "document").length,
    },
    categories,
    items,
  };
}

export async function loadTopicAssets(topicId: string, signal?: AbortSignal): Promise<TopicAssetsResult> {
  if ((import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock") === "mock") {
    return emptyResult(topicId);
  }
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) return emptyResult(topicId);
  const url = createApiUrl(baseUrl, `/api/v1/topics/${encodeURIComponent(topicId)}/assets`);
  return await requestApiData(
    globalThis.fetch.bind(globalThis),
    url,
    (data) => parseTopicAssets(data, baseUrl),
    signal ? { signal } : undefined,
  );
}

export async function archiveProjectAssetToLibrary(
  projectPath: string,
  relativePath: string,
): Promise<string> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) {
    throw new Error("本地 Agent 服务暂不可用，无法收入资产库。");
  }
  const imported = await requestApiData(
    globalThis.fetch.bind(globalThis),
    createApiUrl(baseUrl, "/api/v1/assets/import"),
    (data) => {
      if (!data || typeof data !== "object" || typeof (data as { id?: unknown }).id !== "string") {
        throw new Error("导入资产未返回有效 ID。");
      }
      return (data as { id: string }).id;
    },
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath, relativePath }),
    },
  );
  return imported;
}

export async function revealTopicFile(
  topicId: string,
  href: string,
  basePath?: string,
): Promise<void> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) {
    throw new Error("本地 Agent 服务暂不可用，无法打开文件位置。");
  }
  await requestApiData(
    globalThis.fetch.bind(globalThis),
    createApiUrl(baseUrl, `/api/v1/topics/${encodeURIComponent(topicId)}/files/reveal`),
    (data) => data,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ href, ...(basePath ? { basePath } : {}) }),
    },
  );
}

export async function revealLibraryAsset(assetId: string): Promise<void> {
  const baseUrl = await resolveApiBaseUrl();
  if (!baseUrl) {
    throw new Error("本地 Agent 服务暂不可用，无法打开文件位置。");
  }
  await requestApiData(
    globalThis.fetch.bind(globalThis),
    createApiUrl(baseUrl, `/api/v1/assets/${encodeURIComponent(assetId)}/actions/reveal`),
    (data) => data,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    },
  );
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement("textarea");
  input.value = text;
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.appendChild(input);
  input.select();
  try {
    document.execCommand("copy");
  } finally {
    document.body.removeChild(input);
  }
}
