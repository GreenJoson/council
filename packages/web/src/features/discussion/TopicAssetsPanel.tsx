/**
 * @input  依赖：topic-assets 数据层、Lightbox（支持视频/图片全屏播放与左右切换）、项目文件预览上下文与资产路由
 * @output 导出：TopicAssetsPanel —— 议题内「资产」Tab，按类型（视频/图片/文档）与目录分类展示本议题全部素材，
 *         支持视频直接点击播放、图片大图预览与左右翻看、文档内嵌预览、以及一键「收入资产库」
 * @pos    解决讨论产出（如短视频、宣传图文、资产库引用）散落在消息里难以统一查看播放的问题
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import {
  Archive,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  LoaderCircle,
  Play,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { buildHash } from "../../app/routes";
import { Lightbox, type LightboxContent } from "../../components/Lightbox";
import { MediaContextMenu, type MediaContextMenuItem } from "../../components/MediaContextMenu";
import { getErrorMessage } from "../../data/error-message";
import {
  archiveProjectAssetToLibrary,
  copyTextToClipboard,
  loadTopicAssets,
  revealLibraryAsset,
  revealTopicFile,
  type TopicAssetItem,
  type TopicAssetKind,
  type TopicAssetsResult,
} from "../../data/topic-assets";
import { useOpenProjectFile } from "../../hooks/useProjectFiles";
import { useI18n } from "../../i18n/I18nProvider";

export interface TopicAssetsPanelProps {
  topicId: string;
  /** 消息或工作区变更时递增，自动重新发现本议题新增的媒体产物。 */
  revision: number;
  /** 可选：通知父级最新资产总数（用于页签角标）。 */
  onCountChange?: (count: number) => void;
}

type KindFilter = "all" | TopicAssetKind;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function TopicAssetsPanel({ topicId, revision, onCountChange }: TopicAssetsPanelProps) {
  const { t } = useI18n();
  const openFile = useOpenProjectFile();
  const [result, setResult] = useState<TopicAssetsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [archivedIds, setArchivedIds] = useState<Record<string, string>>({});
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [failedPosterIds, setFailedPosterIds] = useState<Record<string, true>>({});
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item: TopicAssetItem } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    loadTopicAssets(topicId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setResult(data);
        onCountChange?.(data.counts.all);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(getErrorMessage(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [topicId, revision, refreshTick, onCountChange]);

  // 切换议题时重置筛选
  useEffect(() => {
    setKindFilter("all");
    setCategoryFilter("all");
    setLightboxIndex(null);
    setArchivedIds({});
    setArchiveError(null);
    setFailedPosterIds({});
  }, [topicId]);

  const kindFilteredItems = useMemo(() => {
    const items = result?.items ?? [];
    if (kindFilter === "all") return items;
    return items.filter((item) => item.kind === kindFilter);
  }, [result, kindFilter]);

  const availableCategories = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of kindFilteredItems) {
      if (!seen.has(item.category)) {
        seen.add(item.category);
        list.push(item.category);
      }
    }
    return list;
  }, [kindFilteredItems]);

  const effectiveCategory = categoryFilter !== "all" && availableCategories.includes(categoryFilter)
    ? categoryFilter
    : "all";

  const visibleItems = useMemo(() => {
    if (effectiveCategory === "all") return kindFilteredItems;
    return kindFilteredItems.filter((item) => item.category === effectiveCategory);
  }, [kindFilteredItems, effectiveCategory]);

  const groupedItems = useMemo(() => {
    const map = new Map<string, TopicAssetItem[]>();
    for (const item of visibleItems) {
      const group = map.get(item.category) ?? [];
      group.push(item);
      map.set(item.category, group);
    }
    return [...map.entries()];
  }, [visibleItems]);

  // 当前视图中所有可弹窗播放/大屏浏览的视频与图片序列，用于 Lightbox 左右切换
  const previewableMedia = useMemo(
    () => visibleItems.filter((item) => (item.kind === "video" || item.kind === "image") && Boolean(item.contentUrl)),
    [visibleItems],
  );

  const activeLightboxItem = lightboxIndex !== null ? previewableMedia[lightboxIndex] : undefined;
  const lightboxContent: LightboxContent | undefined = activeLightboxItem?.contentUrl
    ? activeLightboxItem.kind === "video"
      ? { kind: "video", src: activeLightboxItem.contentUrl, alt: activeLightboxItem.name }
      : { kind: "image", src: activeLightboxItem.contentUrl, alt: activeLightboxItem.name }
    : undefined;

  function handleOpenItem(item: TopicAssetItem): void {
    if (item.kind === "document") {
      if (item.relativePath && openFile) {
        openFile({ topicId, href: item.relativePath, label: item.name });
      } else if (item.assetId) {
        window.location.hash = buildHash({ view: "assets", assetId: item.assetId });
      }
      return;
    }
    const index = previewableMedia.findIndex((candidate) => candidate.id === item.id);
    if (index >= 0) {
      setLightboxIndex(index);
    }
  }

  async function handleArchive(item: TopicAssetItem): Promise<void> {
    if (!result?.projectPath || !item.relativePath || archivingId) return;
    setArchivingId(item.id);
    setArchiveError(null);
    try {
      const assetId = await archiveProjectAssetToLibrary(result.projectPath, item.relativePath);
      setArchivedIds((current) => ({ ...current, [item.id]: assetId }));
    } catch (cause: unknown) {
      setArchiveError(getErrorMessage(cause));
    } finally {
      setArchivingId(null);
    }
  }

  async function handleReveal(item: TopicAssetItem): Promise<void> {
    setArchiveError(null);
    try {
      if (item.relativePath) {
        await revealTopicFile(topicId, item.relativePath);
      } else if (item.assetId) {
        await revealLibraryAsset(item.assetId);
      }
    } catch (cause: unknown) {
      setArchiveError(getErrorMessage(cause));
    }
  }

  function buildContextMenuItems(item: TopicAssetItem): MediaContextMenuItem[] {
    const archivedAssetId = item.assetId ?? archivedIds[item.id];
    const items: MediaContextMenuItem[] = [
      {
        id: "preview",
        label: item.kind === "video" ? t("播放视频") : item.kind === "image" ? t("查看大图") : t("预览文件"),
        icon: item.kind === "video" ? <Play size={14} /> : item.kind === "image" ? <ImageIcon size={14} /> : <FileText size={14} />,
        onSelect: () => handleOpenItem(item),
      },
    ];
    if (item.relativePath || item.assetId) {
      items.push({
        id: "reveal",
        label: t("在访达中显示"),
        icon: <FolderOpen size={14} />,
        onSelect: () => void handleReveal(item),
      });
    }
    if (item.relativePath) {
      items.push({
        id: "copy-path",
        label: t("复制相对路径"),
        icon: <Copy size={14} />,
        onSelect: () => void copyTextToClipboard(item.relativePath!),
      });
    }
    if (archivedAssetId) {
      items.push({
        id: "open-library",
        label: t("在项目资产库中打开"),
        icon: <ExternalLink size={14} />,
        onSelect: () => {
          window.location.hash = buildHash({ view: "assets", assetId: archivedAssetId });
        },
      });
    } else if (item.source === "project" && item.relativePath && result?.projectPath && item.kind !== "document") {
      items.push({
        id: "archive",
        label: t("收入资产库"),
        icon: <Archive size={14} />,
        disabled: archivingId !== null,
        onSelect: () => void handleArchive(item),
      });
    }
    return items;
  }

  const counts = result?.counts ?? { all: 0, video: 0, image: 0, document: 0 };

  return (
    <div className="topic-assets-panel">
      <header className="topic-assets-header">
        <div className="topic-assets-kind-tabs" role="group" aria-label={t("按类型筛选资产")}>
          {(
            [
              ["all", "全部", counts.all],
              ["video", "视频", counts.video],
              ["image", "图片", counts.image],
              ["document", "文档", counts.document],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className={`topic-assets-pill${kindFilter === key ? " is-active" : ""}`}
              onClick={() => {
                setKindFilter(key);
                setCategoryFilter("all");
              }}
            >
              {key === "video" ? <Film size={13} /> : key === "image" ? <ImageIcon size={13} /> : key === "document" ? <FileText size={13} /> : null}
              <span>{t(label)}</span>
              <span className="topic-assets-pill-count">{count}</span>
            </button>
          ))}
        </div>
        <button
          type="button"
          className="secondary-button compact-button"
          disabled={loading}
          onClick={() => setRefreshTick((value) => value + 1)}
        >
          {loading ? <LoaderCircle className="spinner" size={14} /> : <RefreshCw size={14} />}
          {t("刷新")}
        </button>
      </header>

      {availableCategories.length > 1 ? (
        <div className="topic-assets-categories" role="group" aria-label={t("按目录分类筛选")}>
          <button
            type="button"
            className={`topic-assets-cat-chip${effectiveCategory === "all" ? " is-active" : ""}`}
            onClick={() => setCategoryFilter("all")}
          >
            {t("全部分类")}
          </button>
          {availableCategories.map((category) => (
            <button
              key={category}
              type="button"
              className={`topic-assets-cat-chip${effectiveCategory === category ? " is-active" : ""}`}
              onClick={() => setCategoryFilter(category)}
            >
              <FolderOpen size={12} />
              <span>{category}</span>
            </button>
          ))}
        </div>
      ) : null}

      {error ? (
        <p className="topic-assets-notice is-danger" role="alert">{error}</p>
      ) : null}
      {archiveError ? (
        <p className="topic-assets-notice is-danger" role="alert">{archiveError}</p>
      ) : null}

      {loading && !result ? (
        <div className="topic-assets-empty">
          <LoaderCircle className="spinner" size={18} />
          <span>{t("正在扫描议题资产…")}</span>
        </div>
      ) : groupedItems.length === 0 ? (
        <div className="topic-assets-empty">
          <FolderOpen size={24} />
          <p>{t("当前分类下暂无资产")}</p>
          <small>{t("讨论中上传图片、生成素材或在消息里提到项目素材目录后，会自动按分类归集到这里供播放预览。")}</small>
        </div>
      ) : (
        <div className="topic-assets-groups">
          {groupedItems.map(([category, groupItems]) => (
            <section key={category} className="topic-assets-group">
              <header className="topic-assets-group-header">
                <FolderOpen size={15} />
                <h3>{category}</h3>
                <span className="topic-assets-group-count">{groupItems.length}</span>
              </header>
              <div className="topic-assets-grid">
                {groupItems.map((item) => {
                  const archivedAssetId = item.assetId ?? archivedIds[item.id];
                  return (
                    <article
                      key={item.id}
                      className={`topic-asset-card is-${item.kind}`}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setContextMenu({ x: event.clientX, y: event.clientY, item });
                      }}
                    >
                      <button
                        type="button"
                        className="topic-asset-stage"
                        onClick={() => handleOpenItem(item)}
                        aria-label={item.kind === "video" ? t("播放视频：{name}", { name: item.name }) : t("预览：{name}", { name: item.name })}
                      >
                        {item.kind === "video" && item.contentUrl ? (
                          <>
                            {item.thumbnailUrl && !failedPosterIds[item.id] ? (
                              <img
                                className="topic-asset-video-preview"
                                src={item.thumbnailUrl}
                                alt={item.name}
                                loading="lazy"
                                decoding="async"
                                onError={() => setFailedPosterIds((current) => ({ ...current, [item.id]: true }))}
                              />
                            ) : (
                              <video
                                className="topic-asset-video-preview"
                                src={`${item.contentUrl}#t=0.5`}
                                preload="metadata"
                                muted
                                playsInline
                              />
                            )}
                            <span className="topic-asset-kind-tag" aria-hidden="true">
                              <Play size={10} fill="currentColor" />
                              {t("视频")}
                            </span>
                          </>
                        ) : item.kind === "image" && (item.thumbnailUrl || item.contentUrl) ? (
                          <img
                            className="topic-asset-image-preview"
                            src={item.thumbnailUrl ?? item.contentUrl}
                            alt={item.name}
                            loading="lazy"
                            decoding="async"
                          />
                        ) : (
                          <div className="topic-asset-doc-preview">
                            <FileText size={28} />
                            <span>{item.name.split(".").pop()?.toUpperCase() || "DOC"}</span>
                          </div>
                        )}
                      </button>
                      <div className="topic-asset-meta">
                        <strong className="topic-asset-name" title={item.relativePath ?? item.name}>
                          {item.name}
                        </strong>
                        <div className="topic-asset-sub">
                          <span>{formatBytes(item.byteSize)}</span>
                          <div className="topic-asset-actions">
                            {(item.relativePath || item.assetId) ? (
                              <button
                                type="button"
                                className="topic-asset-action-btn"
                                aria-label={t("在访达中显示")}
                                title={t("在访达中显示")}
                                onClick={() => void handleReveal(item)}
                              >
                                <FolderOpen size={12} />
                              </button>
                            ) : null}
                            {archivedAssetId ? (
                              <a
                                className="topic-asset-action-link"
                                href={buildHash({ view: "assets", assetId: archivedAssetId })}
                                title={t("在项目资产库中打开")}
                              >
                                <Check size={12} />
                                {t("已入库")}
                                <ExternalLink size={11} />
                              </a>
                            ) : item.source === "project" && item.relativePath && result?.projectPath && item.kind !== "document" ? (
                              <button
                                type="button"
                                className="topic-asset-action-btn"
                                disabled={archivingId !== null}
                                onClick={() => void handleArchive(item)}
                                title={t("收入项目资产库永久保存")}
                              >
                                {archivingId === item.id ? <LoaderCircle className="spinner" size={12} /> : <Archive size={12} />}
                                {t("收入资产库")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}

      {lightboxContent && lightboxIndex !== null ? (
        <Lightbox
          content={lightboxContent}
          onClose={() => setLightboxIndex(null)}
          onReveal={activeLightboxItem && (activeLightboxItem.relativePath || activeLightboxItem.assetId)
            ? () => void handleReveal(activeLightboxItem)
            : undefined}
          navigation={
            previewableMedia.length > 1
              ? {
                  index: lightboxIndex,
                  total: previewableMedia.length,
                  onNavigate: (nextIndex) => setLightboxIndex(nextIndex),
                }
              : undefined
          }
        />
      ) : null}

      {contextMenu ? (
        <MediaContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildContextMenuItems(contextMenu.item)}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </div>
  );
}
