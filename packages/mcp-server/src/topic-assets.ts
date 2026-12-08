/**
 * @input  依赖：CouncilDatabase（议题详情与资产库）、路径安全策略（project-path-policy）与资产引用提取
 * @output 导出：TopicAssetKind、TopicAssetSource、TopicAssetItem、TopicAssetsResult、listTopicAssets
 * @pos    聚合单个议题的全部可见资产：
 *         1) 已入库且挂接本议题（议题本身 / 消息 / 决策 / 实施项）或被正文引用的资产库资产；
 *         2) 本议题讨论消息中提及的项目内文件与目录（自动安全扫描视频、图片与文档，按目录/来源分类）；
 *         越权路径、受保护路径与符号链接逃逸一律跳过，零副作用只读返回
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { extractAssetReferences } from "./assets/asset-references.js";
import type { CouncilDatabase } from "./database.js";
import { CouncilNotFoundError } from "./errors.js";
import { IGNORED_PROJECT_DIRECTORIES, isProtectedProjectRelativePath } from "./project-path-policy.js";
import type { Asset } from "./types.js";

export type TopicAssetKind = "video" | "image" | "document";
export type TopicAssetSource = "library" | "project";

export interface TopicAssetItem {
  id: string;
  source: TopicAssetSource;
  kind: TopicAssetKind;
  /** 分类分组名：来自项目子目录名（如「短视频」「小红书-小狗四格」）或「议题资产库」。 */
  category: string;
  name: string;
  mime: string;
  byteSize: number;
  updatedAt: string;
  /** 项目相对路径（source === "project" 时必有）。 */
  relativePath?: string;
  /** 资产库 ID（已入库时存在）。 */
  assetId?: string;
  /** 相对 API 路径（前端按 API baseUrl 拼出完整可播放/可展示 URL）。 */
  contentPath?: string;
  thumbnailPath?: string;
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

const VIDEO_EXT_MIME: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/mp4",
  ".m4v": "video/mp4",
};

const IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const DOCUMENT_EXT_MIME: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".pdf": "application/pdf",
  ".html": "text/html",
  ".htm": "text/html",
  ".csv": "text/csv",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
};

const MAX_SCAN_DEPTH = 3;
const MAX_PROJECT_ITEMS = 120;
const MAX_CANDIDATE_PATHS = 60;

// 提取消息正文里的候选项目路径：Markdown 链接/图片、行内代码、含目录分隔符或媒体后缀的相对路径。
const MARKDOWN_LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)\)/gu;
const BACKTICK_RE = /`([^`\n]{2,260})`/gu;
const BARE_PATH_RE = /(?:^|[\s（(「【"'])((?:[A-Za-z0-9_\u4e00-\u9fff.-]+\/)+[A-Za-z0-9_\u4e00-\u9fff.\s-]*?(?:\.(?:mp4|webm|mov|m4v|png|jpe?g|webp|gif|svg|md|pdf|html?|csv|xlsx|docx|txt)|\/?))(?=$|[\s，。；：、）)」】"'`])/gu;

function within(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function classifyByExtension(filename: string): { kind: TopicAssetKind; mime: string } | undefined {
  const ext = path.extname(filename).toLowerCase();
  if (ext in VIDEO_EXT_MIME) return { kind: "video", mime: VIDEO_EXT_MIME[ext]! };
  if (ext in IMAGE_EXT_MIME) return { kind: "image", mime: IMAGE_EXT_MIME[ext]! };
  if (ext in DOCUMENT_EXT_MIME) return { kind: "document", mime: DOCUMENT_EXT_MIME[ext]! };
  return undefined;
}

function normalizeCandidatePath(raw: string): string | undefined {
  let value = raw.trim().replace(/^['"«「【(]+|['"»」】),，。；：!！?？]+$/gu, "");
  if (!value || value.length > 260) return undefined;
  // 排除带协议头的 URL、绝对路径（如 /tmp/...）、纯命令行片段
  if (/^[a-z][a-z\d+.-]*:/iu.test(value)) return undefined;
  if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("~")) return undefined;
  if (value.includes("..") || value.includes("\n") || value.includes("\0")) return undefined;
  // 去掉开头 ./
  value = value.replace(/^(?:\.\/)+/u, "");
  if (!value) return undefined;
  // 排除明显是命令语句的片段（例如 "mkdir -p upload/..." 只在裸路径正则外会进来，这里过滤含多个空格或旗标的）
  if (/\s--?[a-zA-Z]/u.test(value)) return undefined;
  return value;
}

function extractCandidatePaths(messages: readonly { content: string }[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (raw: string): void => {
    if (ordered.length >= MAX_CANDIDATE_PATHS) return;
    const normalized = normalizeCandidatePath(raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    ordered.push(normalized);
  };
  // 按从新到旧扫描，最新讨论产出的目录排在前面。
  for (let i = messages.length - 1; i >= 0 && ordered.length < MAX_CANDIDATE_PATHS; i -= 1) {
    const content = messages[i]!.content;
    for (const match of content.matchAll(MARKDOWN_LINK_RE)) push(match[1]!);
    for (const match of content.matchAll(BACKTICK_RE)) {
      const inner = match[1]!.trim();
      if (inner.includes("/") || /\.(?:mp4|webm|mov|m4v|png|jpe?g|webp|gif|svg|md|pdf|html?|csv|xlsx|docx)$/iu.test(inner)) {
        push(inner);
      }
    }
    for (const match of content.matchAll(BARE_PATH_RE)) push(match[1]!);
  }
  return ordered;
}

function categoryForProjectFile(relativePath: string, rootDirMentioned?: string): string {
  const dir = path.posix.dirname(relativePath);
  if (!dir || dir === ".") return "项目根目录";
  if (rootDirMentioned) {
    const cleanRoot = rootDirMentioned.replace(/\/+$/u, "");
    if (dir === cleanRoot) {
      return path.posix.basename(cleanRoot) || dir;
    }
    if (dir.startsWith(`${cleanRoot}/`)) {
      // 取提及目录下的直接子目录名（如 upload/宣传素材-20261207/短视频 → 短视频）
      const rest = dir.slice(cleanRoot.length + 1);
      return rest.split("/")[0] || path.posix.basename(dir);
    }
  }
  return path.posix.basename(dir);
}

function mapLibraryAsset(asset: Asset): TopicAssetItem {
  const kind: TopicAssetKind =
    asset.kind === "video" ? "video" : asset.kind === "image" ? "image" : "document";
  const category =
    kind === "video" ? "资产库视频" : kind === "image" ? "资产库图片" : "资产库文档";
  const ext = asset.mime.split("/")[1]?.replace("+xml", "") ?? "bin";
  const shortTitle = asset.prompt?.trim()
    ? asset.prompt.trim().slice(0, 48)
    : `${asset.id.slice(0, 14)}.${ext}`;
  return {
    id: `lib:${asset.id}`,
    source: "library",
    kind,
    category,
    name: shortTitle,
    mime: asset.mime,
    byteSize: asset.byteSize,
    updatedAt: asset.createdAt,
    assetId: asset.id,
    contentPath: `/api/v1/assets/${encodeURIComponent(asset.id)}/content`,
    ...(kind === "image" || kind === "video" ? { thumbnailPath: `/api/v1/assets/${encodeURIComponent(asset.id)}/thumbnail` } : {}),
    ...(asset.prompt ? { prompt: asset.prompt } : {}),
  };
}

const SHA256_CACHE = new Map<string, string>();
const MAX_SHA256_CACHE_ENTRIES = 2048;

const TOPIC_ASSETS_CACHE = new Map<string, {
  contentRevision: number;
  expiresAt: number;
  result: TopicAssetsResult;
}>();
const TOPIC_ASSETS_CACHE_TTL_MS = 3_000;

export function invalidateTopicAssetsCache(topicId?: string): void {
  if (topicId) {
    TOPIC_ASSETS_CACHE.delete(topicId);
  } else {
    TOPIC_ASSETS_CACHE.clear();
  }
}

function hashFileSha256(filePath: string, size?: number, mtimeIso?: string): Promise<string> {
  const cacheKey = size !== undefined && mtimeIso ? `${filePath}|${String(size)}|${mtimeIso}` : undefined;
  if (cacheKey) {
    const cached = SHA256_CACHE.get(cacheKey);
    if (cached) return Promise.resolve(cached);
  }
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => {
      const digest = hash.digest("hex");
      if (cacheKey) {
        if (SHA256_CACHE.size >= MAX_SHA256_CACHE_ENTRIES) {
          const oldest = SHA256_CACHE.keys().next().value;
          if (oldest) SHA256_CACHE.delete(oldest);
        }
        SHA256_CACHE.set(cacheKey, digest);
      }
      resolve(digest);
    });
    stream.on("error", reject);
  });
}

export async function listTopicAssets(
  database: CouncilDatabase,
  topicId: string,
): Promise<TopicAssetsResult> {
  const contentRevision = database.getRevisions().content;
  const cached = TOPIC_ASSETS_CACHE.get(topicId);
  const now = Date.now();
  if (cached && cached.contentRevision === contentRevision && cached.expiresAt > now) {
    return cached.result;
  }
  const detail = database.getTopicDetail(topicId, 500);
  const projectPath = detail.topic.projectPath;
  const items: TopicAssetItem[] = [];

  // ---- 1. 本议题关联的资产库资产（messages / decisions / workItems / 正文引用）与同项目已入库索引 ----
  const messageIds = new Set(detail.messages.map((m) => m.id));
  const decisionIds = new Set(detail.decisions.map((d) => d.id));
  const workItemIds = new Set(detail.workItems.map((w) => w.id));
  const referencedIds = new Set<string>();
  for (const message of detail.messages) {
    for (const id of extractAssetReferences(message.content)) referencedIds.add(id);
  }

  const libraryAssets = new Map<string, Asset>();
  const projectAssetsBySize = new Map<number, Asset[]>();
  if (projectPath) {
    const listed = database.listAssets({ projectPath, limit: 500, offset: 0 });
    for (const asset of listed.items) {
      const bucket = projectAssetsBySize.get(asset.byteSize) ?? [];
      bucket.push(asset);
      projectAssetsBySize.set(asset.byteSize, bucket);
      const linkedToTopic = asset.links.some((link) =>
        (link.targetKind === "message" && messageIds.has(link.targetId))
        || (link.targetKind === "decision" && decisionIds.has(link.targetId))
        || (link.targetKind === "work_item" && workItemIds.has(link.targetId)),
      );
      if (linkedToTopic || referencedIds.has(asset.id)) {
        libraryAssets.set(asset.id, asset);
      }
    }
  }
  for (const id of referencedIds) {
    if (libraryAssets.has(id)) continue;
    try {
      const asset = database.getAsset(id);
      libraryAssets.set(asset.id, asset);
    } catch (error) {
      if (!(error instanceof CouncilNotFoundError)) throw error;
    }
  }

  // 记录已在项目文件中命中的资产库 ID，避免同一文件在下方「资产库」分类里重复展示。
  const matchedLibraryIds = new Set<string>();
  const projectItems: TopicAssetItem[] = [];
  if (projectPath) {
    let rootReal: string | undefined;
    try {
      rootReal = await realpath(projectPath);
    } catch {
      rootReal = undefined;
    }
    if (rootReal) {
      const candidates = extractCandidatePaths(detail.messages);
      // 自动纳入小红书封面/组图工坊导出的 upload/小红书组图-* 目录，使导出成品立即可在「议题资产」中预览与定位
      try {
        const uploadEntries = await readdir(path.join(rootReal, "upload"), { withFileTypes: true });
        for (const entry of uploadEntries) {
          if (entry.isDirectory() && entry.name.startsWith("小红书组图-")) {
            const rel = `upload/${entry.name}`;
            if (!candidates.includes(rel)) {
              candidates.unshift(rel);
            }
          }
        }
      } catch {
        // upload 目录不存在时忽略
      }
      const seenRelPaths = new Set<string>();

      const addProjectFile = async (
        absPath: string,
        relPath: string,
        size: number,
        mtimeIso: string,
        mentionedDir?: string,
      ): Promise<void> => {
        if (projectItems.length >= MAX_PROJECT_ITEMS) return;
        if (seenRelPaths.has(relPath) || isProtectedProjectRelativePath(relPath)) return;
        const classified = classifyByExtension(path.posix.basename(relPath));
        if (!classified) return;
        seenRelPaths.add(relPath);

        // 先按 byteSize 预筛，命中时再算 SHA-256 与项目资产库比对，刷新/重启后持久记住「已入库」状态。
        let matchedAssetId: string | undefined;
        const sameSize = projectAssetsBySize.get(size);
        if (sameSize && sameSize.length > 0) {
          try {
            const digest = await hashFileSha256(absPath, size, mtimeIso);
            const matched = sameSize.find((candidate) => candidate.sha256 === digest);
            if (matched) {
              matchedAssetId = matched.id;
              matchedLibraryIds.add(matched.id);
            }
          } catch {
            // 哈希读取失败仅跳过入库匹配，不影响展示
          }
        }

        const encodedHref = encodeURIComponent(relPath);
        const encodedTopic = encodeURIComponent(topicId);
        const contentPath = classified.kind === "video"
          ? `/api/v1/topics/${encodedTopic}/files/video?href=${encodedHref}`
          : classified.kind === "image"
            ? `/api/v1/topics/${encodedTopic}/files/image?href=${encodedHref}`
            : undefined;
        const thumbnailPath = classified.kind === "video"
          ? `/api/v1/topics/${encodedTopic}/files/video-poster?href=${encodedHref}`
          : classified.kind === "image"
            ? contentPath
            : undefined;
        projectItems.push({
          id: `proj:${relPath}`,
          source: "project",
          kind: classified.kind,
          category: categoryForProjectFile(relPath, mentionedDir),
          name: path.posix.basename(relPath),
          mime: classified.mime,
          byteSize: size,
          updatedAt: mtimeIso,
          relativePath: relPath,
          ...(matchedAssetId ? { assetId: matchedAssetId } : {}),
          ...(contentPath ? { contentPath } : {}),
          ...(thumbnailPath ? { thumbnailPath } : {}),
        });
      };

      const walkDir = async (absDir: string, mentionedDirRel: string, depth: number): Promise<void> => {
        if (depth > MAX_SCAN_DEPTH || projectItems.length >= MAX_PROJECT_ITEMS) return;
        let entries;
        try {
          entries = await readdir(absDir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
        for (const entry of entries) {
          if (projectItems.length >= MAX_PROJECT_ITEMS) break;
          if (entry.name.startsWith(".") || IGNORED_PROJECT_DIRECTORIES.has(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const childAbs = path.join(absDir, entry.name);
          const childRel = path.relative(rootReal, childAbs).split(path.sep).join("/");
          if (!within(rootReal, childAbs) || isProtectedProjectRelativePath(childRel)) continue;
          if (entry.isDirectory()) {
            await walkDir(childAbs, mentionedDirRel, depth + 1);
          } else if (entry.isFile()) {
            try {
              const info = await stat(childAbs);
              if (info.isFile()) {
                await addProjectFile(childAbs, childRel, info.size, info.mtime.toISOString(), mentionedDirRel);
              }
            } catch {
              // 文件并发被移动时静默跳过
            }
          }
        }
      };

      for (const candidate of candidates) {
        if (projectItems.length >= MAX_PROJECT_ITEMS) break;
        const resolved = path.resolve(rootReal, candidate);
        if (!within(rootReal, resolved)) continue;
        let linkStat;
        try {
          linkStat = await lstat(resolved);
        } catch {
          continue;
        }
        if (linkStat.isSymbolicLink()) continue;
        let realTarget: string;
        try {
          realTarget = await realpath(resolved);
        } catch {
          continue;
        }
        const rel = path.relative(rootReal, realTarget).split(path.sep).join("/");
        if (!within(rootReal, realTarget) || isProtectedProjectRelativePath(rel) || rel.split("/").some((seg) => seg.startsWith("."))) continue;
        if (linkStat.isDirectory()) {
          await walkDir(realTarget, rel, 0);
        } else if (linkStat.isFile()) {
          await addProjectFile(realTarget, rel, linkStat.size, linkStat.mtime.toISOString());
        }
      }
    }
  }

  // 项目提及产物排在前（通常为本轮最新产出），资产库中尚未在项目卡片命中的资产紧随其后。
  items.push(...projectItems);
  for (const asset of libraryAssets.values()) {
    if (matchedLibraryIds.has(asset.id)) continue;
    items.push(mapLibraryAsset(asset));
  }

  // 视频优先、同分类保持扫描顺序，便于用户第一时间看到刚生成的视频与图文。
  const kindOrder: Record<TopicAssetKind, number> = { video: 0, image: 1, document: 2 };
  const categoryOrder: string[] = [];
  for (const item of items) {
    if (!categoryOrder.includes(item.category)) categoryOrder.push(item.category);
  }
  categoryOrder.sort((a, b) => {
    const firstA = items.find((item) => item.category === a)!;
    const firstB = items.find((item) => item.category === b)!;
    return kindOrder[firstA.kind] - kindOrder[firstB.kind];
  });

  const counts = {
    all: items.length,
    video: items.filter((item) => item.kind === "video").length,
    image: items.filter((item) => item.kind === "image").length,
    document: items.filter((item) => item.kind === "document").length,
  };

  const result: TopicAssetsResult = {
    topicId,
    ...(projectPath ? { projectPath } : {}),
    counts,
    categories: categoryOrder,
    items,
  };
  if (TOPIC_ASSETS_CACHE.size >= 48) {
    TOPIC_ASSETS_CACHE.clear();
  }
  TOPIC_ASSETS_CACHE.set(topicId, {
    contentRevision,
    expiresAt: Date.now() + TOPIC_ASSETS_CACHE_TTL_MS,
    result,
  });
  return result;
}
