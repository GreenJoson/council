/**
 * @input  依赖：界面语言、AssetRepository、内容 revision、可用 Agent、导入入口回调；use-assets、AssetThumbnail、MediaStudioDialog 与 kind 文案表
 * @output 导出：AssetGrid —— #/assets 列表态：kind 筛选、「只看未引用」开关、缩略图网格（卡片链接到 #/assets/<id>）、上一页/下一页分页，
 *         以及头部「AI 生图 / 生视频」「清理未引用」；生成/清理完成后重读资产列表
 * @pos    资产库的网格视图；页大小取仓储的 pageSize（VITE_COUNCIL_ASSET_PAGE_SIZE），筛选变化时回到第一页
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { ChevronLeft, ChevronRight, Eraser, ExternalLink, FolderInput, FolderOpen, RefreshCw, Sparkles, Star } from "lucide-react";
import { useState } from "react";
import { buildHash } from "../../app/routes";
import { MediaContextMenu } from "../../components/MediaContextMenu";
import type { AssetRepository } from "../../data/assets/asset-repository";
import { revealLibraryAsset } from "../../data/topic-assets";
import { useI18n } from "../../i18n/I18nProvider";
import { ASSET_KINDS, type AssetKind } from "../../types/assets";
import { ASSET_KIND_LABELS, formatByteSize } from "./asset-labels";
import { AssetThumbnail } from "./AssetThumbnail";
import { useAssetPage, useUnlinkedCleanup } from "./use-assets";
import type { OrchestrationAdapter } from "../../types/orchestration";
import { MediaStudioDialog } from "../media/MediaStudioDialog";

export interface AssetGridProps {
  repository: AssetRepository;
  revision: unknown;
  onImport: () => void;
  agents?: readonly OrchestrationAdapter[];
}

export function AssetGrid({ repository, revision, onImport, agents = [] }: AssetGridProps) {
  const { t } = useI18n();
  const [kind, setKind] = useState<AssetKind | "">("");
  const [unlinked, setUnlinked] = useState(false);
  const [offset, setOffset] = useState(0);
  const [mediaStudioOpen, setMediaStudioOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; assetId: string } | null>(null);
  const { page, isLoading, error, reload } = useAssetPage(repository, { kind, unlinked }, offset, revision);
  const cleanup = useUnlinkedCleanup(repository, reload);
  const items = page?.items ?? [];
  const pageSize = repository.pageSize;
  const pageNumber = Math.floor(offset / pageSize) + 1;
  const pageCount = page ? Math.max(1, Math.ceil(page.total / pageSize)) : 1;

  return (
    <main className="assets-view" id="main-content">
      <header className="assets-view-header">
        <h1>{t("资产库")}</h1>
        <div className="assets-view-actions">
          <button type="button" onClick={() => setMediaStudioOpen(true)}><Sparkles size={13} />{t("AI 生图 / 生视频")}</button>
          <button type="button" disabled={isLoading} onClick={reload}><RefreshCw size={13} />{t("刷新")}</button>
          <button
            type="button"
            disabled={isLoading || cleanup.isCleaning}
            onClick={() => void cleanup.cleanup((count) => window.confirm(t(
              "将软删除 {count} 个未被任何任务、消息或决策引用的资产，原文件保留在资产目录但不再可读。确定清理吗？",
              { count },
            )))}
          >
            <Eraser size={13} />{cleanup.isCleaning ? t("正在清理…") : t("清理未引用")}
          </button>
          <button className="primary-button" type="button" onClick={onImport}><FolderInput size={15} />{t("从项目导入")}</button>
        </div>
      </header>
      <div className="assets-filters">
        <label>
          <span>{t("资产类型")}</span>
          <select
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as AssetKind | "");
              setOffset(0);
            }}
          >
            <option value="">{t("全部")}</option>
            {ASSET_KINDS.map((value) => <option key={value} value={value}>{t(ASSET_KIND_LABELS[value])}</option>)}
          </select>
        </label>
        <label className="assets-filter-check">
          <input
            type="checkbox"
            checked={unlinked}
            onChange={(event) => {
              setUnlinked(event.target.checked);
              setOffset(0);
            }}
          />
          <span>{t("只看未引用")}</span>
        </label>
        {page ? <span className="assets-count">{t("共 {total} 个", { total: page.total })}</span> : null}
      </div>

      {cleanup.error ? (
        <p className="asset-notice is-danger" role="alert">{t(cleanup.error)}</p>
      ) : null}
      {cleanup.result ? (
        <p className="asset-notice" role="status">
          {cleanup.result.deleted > 0
            ? t("已清理 {count} 个未引用资产。", { count: cleanup.result.deleted })
            : t("没有未引用的资产。")}
        </p>
      ) : null}

      {error ? (
        <p className="asset-notice is-danger" role="alert">{t(error)}</p>
      ) : isLoading && !page ? (
        <p className="assets-placeholder" role="status">{t("加载中…")}</p>
      ) : items.length === 0 ? (
        <p className="assets-placeholder">
          {unlinked
            ? t("没有未引用的资产。")
            : kind
              ? t("没有这一类型的资产。")
              : t("资产库还是空的。图像委派的产物会自动入库，也可以从项目目录导入。")}
        </p>
      ) : (
        <ul className="asset-grid" aria-label={t("资产列表")}>
          {items.map((asset) => {
            const isFinal = asset.links.some((link) => link.role === "final");
            return (
              <li key={asset.id}>
                <a
                  className="asset-card"
                  href={buildHash({ view: "assets", assetId: asset.id })}
                  data-asset-id={asset.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({ x: event.clientX, y: event.clientY, assetId: asset.id });
                  }}
                >
                  <AssetThumbnail repository={repository} asset={asset} />
                  <span className="asset-card-meta">
                    <strong>{t(ASSET_KIND_LABELS[asset.kind])}</strong>
                    <span>
                      {asset.width && asset.height ? `${String(asset.width)}×${String(asset.height)} · ` : ""}
                      {formatByteSize(asset.byteSize)}
                    </span>
                  </span>
                  {isFinal ? <span className="asset-final-badge"><Star size={11} />{t("最终稿")}</span> : null}
                </a>
              </li>
            );
          })}
        </ul>
      )}

      {page && page.total > pageSize ? (
        <nav className="asset-pagination" aria-label={t("资产分页")}>
          <button type="button" disabled={offset === 0 || isLoading} onClick={() => setOffset(Math.max(0, offset - pageSize))}>
            <ChevronLeft size={14} />{t("上一页")}
          </button>
          <span>{t("第 {page} / {count} 页", { page: pageNumber, count: pageCount })}</span>
          <button type="button" disabled={!page.hasMore || isLoading} onClick={() => setOffset(offset + pageSize)}>
            {t("下一页")}<ChevronRight size={14} />
          </button>
        </nav>
      ) : null}
      <MediaStudioDialog
        isOpen={mediaStudioOpen}
        assetRepository={repository}
        agents={agents}
        onClose={() => setMediaStudioOpen(false)}
        onCompleted={reload}
      />
      {contextMenu ? (
        <MediaContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={[
            {
              id: "reveal",
              label: t("在访达中显示"),
              icon: <FolderOpen size={14} />,
              onSelect: () => { void revealLibraryAsset(contextMenu.assetId).catch(() => undefined); },
            },
            {
              id: "open",
              label: t("查看详情"),
              icon: <ExternalLink size={14} />,
              onSelect: () => {
                window.location.hash = buildHash({ view: "assets", assetId: contextMenu.assetId });
              },
            },
          ]}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </main>
  );
}
