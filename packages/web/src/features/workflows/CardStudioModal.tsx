/**
 * @input  依赖：topicId、议题图片资产列表、publish 数据接口、card-studio-renderer 高清 Canvas 引擎与 i18n
 * @output 导出：CardStudioExportPayload、CardStudioModal（小红书封面 / 卡片组图工坊弹窗）
 * @pos    左侧仿真小红书手机预览（轮播封面与卡片 + 实时编辑标题/正文/字数计数），右侧 6 套爆款风格 + 3 种封面版式 +
 *         AI 一键生成组图 + 高清 PNG 批量落盘到项目并自动回填到发布表单
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  exportCardPngToTopic,
  generateTopicPublishCopy,
  type GeneratedCardDeck,
  type GeneratedCardSlide,
  type PublishMediaRef,
} from "../../data/publish";
import type { TopicAssetItem } from "../../data/topic-assets";
import { useRightDock } from "../../contexts/RightDockContext";
import { usePublishCopyAgent } from "../../hooks/usePublishCopyAgent";
import { useI18n } from "../../i18n/I18nProvider";
import type { OrchestrationAdapter } from "../../types/orchestration";
import {
  CARD_ASPECTS,
  CARD_SCENE_PRESETS,
  CARD_THEME_CATEGORIES,
  CARD_THEMES,
  COVER_LAYOUTS,
  canvasToPngBlob,
  loadHtmlImage,
  renderSlideToCanvas,
  type CardAspectId,
  type CardScenePreset,
  type CardThemeCategory,
  type CardThemeId,
  type CoverLayoutId,
} from "./card-studio-renderer";

export interface CardStudioExportPayload {
  folderRelativePath: string;
  media: PublishMediaRef[];
  noteTitle: string;
  noteBody: string;
  tags: string[];
}

interface CardStudioModalProps {
  topicId: string;
  topicTitle: string;
  imageAssets: TopicAssetItem[];
  agents?: OrchestrationAdapter[];
  onClose: () => void;
  onExported: (payload: CardStudioExportPayload) => void;
}

function buildInitialDeck(topicTitle: string): GeneratedCardDeck {
  const clean = topicTitle.trim() || "精选专题分享";
  const shortBrand = clean.slice(0, 8);
  return {
    brandName: shortBrand,
    noteTitle: `${clean.slice(0, 14)}｜核心拆解`,
    noteBody: `整理了关于「${clean}」的核心亮点与实操经验，滑动卡片一图看懂👇\n\n觉得有帮助记得点赞收藏，评论区聊聊你的看法！`,
    tags: [shortBrand, "干货笔记", "实战分享", "值得收藏"],
    slides: [
      {
        kind: "cover",
        kicker: `${shortBrand} · 封面精选`,
        bigNumber: "01",
        title: clean.slice(0, 18),
        subtitle: "点击「AI 一键生成」自动结合议题讨论写满整套卡片",
        bullets: ["高颜值封面", "干货拆解", "一键发布"],
        footer: `${shortBrand} · 滑动看完整拆解`,
      },
      {
        kind: "content",
        kicker: "PART 01 · 核心看点",
        title: "先看最抓眼球的 3 个亮点",
        bullets: [
          "前 3 秒画面聚焦核心爽点，避免冗长铺垫",
          "把复杂流程拆成每页 3 条短句，手机竖屏一眼扫完",
          "保留真实实机画面与细节，提升收藏和评论率",
        ],
        highlight: "好内容不用堆字，每页讲透一个重点就够了。",
        footer: shortBrand,
      },
      {
        kind: "ending",
        kicker: "SUMMARY · 总结",
        title: "收藏这组笔记，下次直接套用",
        bullets: [
          "点击右下角导出全部高清 PNG 到项目目录",
          "自动填入小红书 / 视频号发布台，一键上传",
        ],
        highlight: "持续更新更多幕后创作与实操经验",
        footer: `${shortBrand} · END`,
      },
    ],
  };
}

function formatFolderTimestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

export function CardStudioModal({
  topicId,
  topicTitle,
  imageAssets,
  agents = [],
  onClose,
  onExported,
}: CardStudioModalProps) {
  const { t } = useI18n();
  const { suspendEmbeddedBrowser } = useRightDock();
  const [copyAgentId, setCopyAgentId] = usePublishCopyAgent();

  // 打开工坊全屏弹窗期间自动挂起右侧原生子 WebView，避免系统层窗口遮挡弹窗
  useEffect(() => suspendEmbeddedBrowser(), [suspendEmbeddedBrowser]);
  const [deck, setDeck] = useState<GeneratedCardDeck>(() => buildInitialDeck(topicTitle));
  const [activeIndex, setActiveIndex] = useState(0);
  const [aspectId, setAspectId] = useState<CardAspectId>("3:4");
  const [themeCategory, setThemeCategory] = useState<CardThemeCategory>("all");
  const [themeId, setThemeId] = useState<CardThemeId>("cream-cute");
  const [coverLayout, setCoverLayout] = useState<CoverLayoutId>("cute-sticker");
  const [activeSceneId, setActiveSceneId] = useState<string>("cute-girl");
  const [selectedImageUrls, setSelectedImageUrls] = useState<string[]>(() =>
    imageAssets
      .filter((item) => item.contentUrl)
      .slice(0, 4)
      .map((item) => item.contentUrl!),
  );
  const [loadedImages, setLoadedImages] = useState<HTMLImageElement[]>([]);
  const [angle, setAngle] = useState(CARD_SCENE_PRESETS[0]!.defaultAngle);
  const [generating, setGenerating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const safeIndex = Math.min(activeIndex, Math.max(0, deck.slides.length - 1));
  const activeSlide = deck.slides[safeIndex] ?? deck.slides[0]!;

  // 预加载选中的项目图片，用于图格杂志 / 刊头社论封面渲染
  useEffect(() => {
    let cancelled = false;
    void Promise.all(selectedImageUrls.map((url) => loadHtmlImage(url))).then((imgs) => {
      if (!cancelled) {
        setLoadedImages(imgs.filter((img): img is HTMLImageElement => Boolean(img)));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedImageUrls]);

  // 实时绘制当前卡片预览（0.5x 缩放 + rAF 合并，输入文字零卡顿，导出 PNG 时使用 1.0x 全高清）
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !activeSlide) return;
    const rafId = window.requestAnimationFrame(() => {
      renderSlideToCanvas(canvas, {
        slide: activeSlide,
        slideIndex: safeIndex,
        totalSlides: deck.slides.length,
        brandName: deck.brandName,
        aspectId,
        themeId,
        coverLayout,
        images: loadedImages,
        scale: 0.5,
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeSlide, safeIndex, deck.slides.length, deck.brandName, aspectId, themeId, coverLayout, loadedImages]);

  const activeAspect = useMemo(
    () => CARD_ASPECTS.find((a) => a.id === aspectId) ?? CARD_ASPECTS[0]!,
    [aspectId],
  );

  const visibleThemes = useMemo(
    () => (themeCategory === "all" ? CARD_THEMES : CARD_THEMES.filter((item) => item.category === themeCategory)),
    [themeCategory],
  );

  function applyScenePreset(preset: CardScenePreset) {
    setActiveSceneId(preset.id);
    setThemeId(preset.themeId);
    setCoverLayout(preset.coverLayout);
    setAngle(preset.defaultAngle);
    setDeck((prev) => ({
      ...prev,
      slides: prev.slides.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              kicker: preset.sampleKicker,
              bigNumber: preset.sampleBigNumber,
            }
          : s,
      ),
    }));
  }

  function updateSlide(index: number, patch: Partial<GeneratedCardSlide>) {
    setDeck((prev) => ({
      ...prev,
      slides: prev.slides.map((s, idx) => (idx === index ? { ...s, ...patch } : s)),
    }));
  }

  function addSlide() {
    setDeck((prev) => {
      const nextIndex = prev.slides.length;
      const newSlide: GeneratedCardSlide = {
        kind: "content",
        kicker: `PART ${String(nextIndex).padStart(2, "0")} · 补充要点`,
        title: "补充一个关键细节",
        bullets: ["在这里填写第一条要点", "在这里填写第二条要点"],
        highlight: "一句话总结这一页的核心价值",
        footer: prev.brandName,
      };
      return { ...prev, slides: [...prev.slides, newSlide] };
    });
    setActiveIndex(deck.slides.length);
  }

  function removeCurrentSlide() {
    if (deck.slides.length <= 1) return;
    setDeck((prev) => ({
      ...prev,
      slides: prev.slides.filter((_, idx) => idx !== safeIndex),
    }));
    setActiveIndex(Math.max(0, safeIndex - 1));
  }

  function toggleCoverImage(url: string) {
    setSelectedImageUrls((prev) => {
      if (prev.includes(url)) {
        return prev.filter((item) => item !== url);
      }
      if (prev.length >= 4) {
        return [...prev.slice(1), url];
      }
      return [...prev, url];
    });
  }

  async function handleGenerateDeck() {
    setGenerating(true);
    setError(undefined);
    setStatusMessage(t("正在结合当前议题讨论生成封面与组图文案…"));
    try {
      const result = await generateTopicPublishCopy(topicId, {
        platforms: ["xiaohongshu"],
        mode: "image-note",
        mediaNames: imageAssets.slice(0, 6).map((item) => item.name),
        angle: angle.trim() || undefined,
        includeCardDeck: true,
        ...(copyAgentId ? { agentId: copyAgentId } : {}),
      });
      if (result.cardDeck) {
        setDeck(result.cardDeck);
        setActiveIndex(0);
        setStatusMessage(
          result.source === "agent"
            ? t("已由 AI 生成整套封面与内容卡片，可直接微调并导出。")
            : t("已按议题要点生成模板卡片，可直接编辑细节并导出。"),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("生成组图失败。"));
    } finally {
      setGenerating(false);
    }
  }

  async function handleExportAll() {
    setExporting(true);
    setError(undefined);
    setStatusMessage(t("正在渲染高清 PNG 并写入项目目录…"));
    try {
      const folder = `小红书组图-${formatFolderTimestamp()}`;
      const offscreen = document.createElement("canvas");
      const exportedMedia: PublishMediaRef[] = [];
      let folderRelativePath = `upload/${folder}`;

      for (let i = 0; i < deck.slides.length; i++) {
        const slide = deck.slides[i]!;
        renderSlideToCanvas(offscreen, {
          slide,
          slideIndex: i,
          totalSlides: deck.slides.length,
          brandName: deck.brandName,
          aspectId,
          themeId,
          coverLayout,
          images: loadedImages,
        });
        const blob = await canvasToPngBlob(offscreen);
        const idxStr = String(i + 1).padStart(2, "0");
        const suffix = i === 0 ? "封面" : i === deck.slides.length - 1 ? "总结" : `卡片${idxStr}`;
        const saved = await exportCardPngToTopic(topicId, folder, `${idxStr}-${suffix}.png`, blob);
        folderRelativePath = saved.folderRelativePath;
        exportedMedia.push({
          relativePath: saved.relativePath,
          name: saved.name,
          kind: "image",
        });
      }

      onExported({
        folderRelativePath,
        media: exportedMedia,
        noteTitle: deck.noteTitle,
        noteBody: deck.noteBody,
        tags: deck.tags,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("导出 PNG 失败。"));
    } finally {
      setExporting(false);
    }
  }

  return (
    <div
      className="pub-studio-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("小红书封面与组图工坊")}
      onClick={(e) => {
        if (e.target === e.currentTarget && !exporting) onClose();
      }}
    >
      <div className="pub-studio-modal">
        <header className="pub-studio-header">
          <div className="pub-studio-title-group">
            <span className="pub-studio-badge">XHS STUDIO</span>
            <h3>{t("小红书封面与组图工坊")}</h3>
            <span className="pub-studio-res">
              {activeAspect.width} × {activeAspect.height} · {deck.slides.length} {t("张卡片")}
            </span>
          </div>
          <div className="pub-studio-header-actions">
            <select
              className="pub-agent-select"
              value={copyAgentId}
              disabled={generating || exporting}
              onChange={(e) => setCopyAgentId(e.target.value)}
              aria-label={t("选择文案 AI 模型")}
              title={t("选择用来生成卡片与文案的 AI（可选更便宜或更快的模型）")}
            >
              <option value="">{t("文案 AI：自动（优先最快）")}</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.label}
                  {agent.providerName ? ` · ${agent.providerName}` : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="pub-btn-ai"
              disabled={generating || exporting}
              onClick={handleGenerateDeck}
            >
              {generating ? t("AI 创作中…") : t("AI 一键生成整套卡片")}
            </button>
            <button
              type="button"
              className="pub-btn-primary"
              disabled={exporting || generating}
              onClick={handleExportAll}
            >
              {exporting ? t("导出中…") : t("导出 PNG 到项目并填入发布")}
            </button>
            <button
              type="button"
              className="pub-btn-ghost"
              disabled={exporting}
              onClick={onClose}
            >
              {t("关闭")}
            </button>
          </div>
        </header>

        {(error || statusMessage) && (
          <div className={`pub-studio-banner ${error ? "is-error" : "is-info"}`}>
            {error ?? statusMessage}
          </div>
        )}

        <div className="pub-studio-body">
          {/* 左侧：仿真小红书手机预览壳 */}
          <section className="pub-studio-preview-col">
            <div className="pub-phone-shell">
              <div className="pub-phone-topbar">
                <span className="pub-phone-dot" />
                <span>{deck.brandName || t("精选创作")}</span>
                <span className="pub-phone-page">
                  {safeIndex + 1} / {deck.slides.length}
                </span>
              </div>

              <div className="pub-phone-canvas-wrap">
                <canvas
                  ref={previewCanvasRef}
                  className="pub-phone-canvas"
                  style={{ aspectRatio: `${activeAspect.width} / ${activeAspect.height}` }}
                />
                {deck.slides.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="pub-carousel-nav is-prev"
                      aria-label={t("上一张")}
                      disabled={safeIndex === 0}
                      onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      className="pub-carousel-nav is-next"
                      aria-label={t("下一张")}
                      disabled={safeIndex >= deck.slides.length - 1}
                      onClick={() => setActiveIndex((i) => Math.min(deck.slides.length - 1, i + 1))}
                    >
                      ›
                    </button>
                  </>
                )}
              </div>

              <div className="pub-carousel-dots">
                {deck.slides.map((s, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`pub-carousel-dot ${idx === safeIndex ? "is-active" : ""}`}
                    onClick={() => setActiveIndex(idx)}
                    title={`${idx + 1}. ${s.title}`}
                  />
                ))}
              </div>

              <div className="pub-phone-note-editor">
                <div className="pub-note-field-row">
                  <input
                    className="pub-note-title-input"
                    value={deck.noteTitle}
                    maxLength={20}
                    placeholder={t("小红书笔记标题（20 字内）")}
                    onChange={(e) => setDeck((prev) => ({ ...prev, noteTitle: e.target.value }))}
                  />
                  <span className="pub-char-count">{deck.noteTitle.length}/20</span>
                </div>
                <textarea
                  className="pub-note-body-input"
                  rows={4}
                  value={deck.noteBody}
                  maxLength={990}
                  placeholder={t("小红书正文内容…")}
                  onChange={(e) => setDeck((prev) => ({ ...prev, noteBody: e.target.value }))}
                />
                <div className="pub-note-meta-row">
                  <input
                    className="pub-note-tags-input"
                    value={deck.tags.join(" ")}
                    placeholder={t("话题标签（空格分隔，如 拆线小铺 解压游戏）")}
                    onChange={(e) =>
                      setDeck((prev) => ({
                        ...prev,
                        tags: e.target.value
                          .split(/[\s,，#]+/u)
                          .map((item) => item.trim())
                          .filter(Boolean)
                          .slice(0, 10),
                      }))
                    }
                  />
                  <span className="pub-char-count">{deck.noteBody.length}/990</span>
                </div>
              </div>
            </div>
          </section>

          {/* 右侧：场景预设、风格分类、画幅、6 种封面版式、项目配图与单页文字编辑 */}
          <section className="pub-studio-controls-col">
            <div className="pub-control-block">
              <label className="pub-control-label">{t("爆款场景一键套用（小红书女生 / 游戏 / APP / AI）")}</label>
              <div className="pub-scene-grid">
                {CARD_SCENE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`pub-scene-pill ${activeSceneId === preset.id ? "is-active" : ""}`}
                    onClick={() => applyScenePreset(preset)}
                  >
                    <span className="pub-scene-badge">{t(preset.badge)}</span>
                    <strong>{t(preset.label)}</strong>
                  </button>
                ))}
              </div>
            </div>

            <div className="pub-control-block">
              <label className="pub-control-label">{t("创作角度（可选，供 AI 提炼卖点）")}</label>
              <input
                className="pub-input"
                value={angle}
                placeholder={t("例如：突出 375 关实机解压感，面向喜欢休闲手工游戏的女生")}
                onChange={(e) => setAngle(e.target.value)}
              />
            </div>

            <div className="pub-control-block">
              <label className="pub-control-label">{t("画布比例")}</label>
              <div className="pub-aspect-grid">
                {CARD_ASPECTS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`pub-aspect-pill ${aspectId === item.id ? "is-active" : ""}`}
                    onClick={() => setAspectId(item.id)}
                  >
                    <strong>{item.label}</strong>
                    <span>{t(item.sublabel)}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="pub-control-block">
              <div className="pub-control-head-row">
                <label className="pub-control-label">{t("视觉风格（12 套精选）")}</label>
                <div className="pub-cat-pills">
                  {CARD_THEME_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      className={`pub-cat-pill ${themeCategory === cat.id ? "is-active" : ""}`}
                      onClick={() => setThemeCategory(cat.id)}
                    >
                      {t(cat.label)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pub-theme-grid">
                {visibleThemes.map((theme) => (
                  <button
                    key={theme.id}
                    type="button"
                    className={`pub-theme-card ${themeId === theme.id ? "is-active" : ""}`}
                    onClick={() => setThemeId(theme.id)}
                  >
                    <span className="pub-theme-swatch" style={{ background: theme.swatch }} />
                    <span className="pub-theme-text">
                      <strong>{t(theme.label)}</strong>
                      <small>{t(theme.desc)}</small>
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="pub-control-block">
              <label className="pub-control-label">{t("封面版式（6 种结构）")}</label>
              <div className="pub-layout-grid">
                {COVER_LAYOUTS.map((layout) => (
                  <button
                    key={layout.id}
                    type="button"
                    className={`pub-layout-pill ${coverLayout === layout.id ? "is-active" : ""}`}
                    onClick={() => setCoverLayout(layout.id)}
                  >
                    <strong>{t(layout.label)}</strong>
                    <small>{t(layout.desc)}</small>
                  </button>
                ))}
              </div>
            </div>

            {imageAssets.length > 0 && (
              <div className="pub-control-block">
                <label className="pub-control-label">
                  {t("封面配图（最多选 4 张议题图片，图格/社论版式实时生效）")}
                </label>
                <div className="pub-image-picker-strip">
                  {imageAssets
                    .filter((item) => item.contentUrl)
                    .slice(0, 12)
                    .map((asset) => {
                      const url = asset.contentUrl!;
                      const selectedOrder = selectedImageUrls.indexOf(url);
                      return (
                        <button
                          key={asset.id}
                          type="button"
                          className={`pub-image-pick ${selectedOrder >= 0 ? "is-selected" : ""}`}
                          onClick={() => toggleCoverImage(url)}
                          title={asset.name}
                        >
                          <img src={asset.thumbnailUrl ?? url} alt={asset.name} />
                          {selectedOrder >= 0 && (
                            <span className="pub-image-pick-order">{selectedOrder + 1}</span>
                          )}
                        </button>
                      );
                    })}
                </div>
              </div>
            )}

            {/* 当前卡片内容精修 */}
            <div className="pub-control-block pub-slide-editor">
              <div className="pub-slide-editor-head">
                <div className="pub-slide-tabs">
                  {deck.slides.map((s, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className={`pub-slide-tab ${idx === safeIndex ? "is-active" : ""}`}
                      onClick={() => setActiveIndex(idx)}
                    >
                      {idx === 0 ? t("封面") : `${t("卡")} ${idx + 1}`}
                    </button>
                  ))}
                  <button type="button" className="pub-slide-tab is-add" onClick={addSlide}>
                    + {t("加一页")}
                  </button>
                </div>
                {deck.slides.length > 1 && (
                  <button
                    type="button"
                    className="pub-btn-link-danger"
                    onClick={removeCurrentSlide}
                  >
                    {t("删除此页")}
                  </button>
                )}
              </div>

              <div className="pub-slide-fields">
                <div className="pub-field-pair">
                  <div>
                    <label>{t("品牌 / 专栏名")}</label>
                    <input
                      className="pub-input"
                      value={deck.brandName}
                      onChange={(e) => setDeck((prev) => ({ ...prev, brandName: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label>{t("顶部角标")}</label>
                    <input
                      className="pub-input"
                      value={activeSlide.kicker}
                      onChange={(e) => updateSlide(safeIndex, { kicker: e.target.value })}
                    />
                  </div>
                </div>

                {safeIndex === 0 && (
                  <div className="pub-field-pair">
                    <div>
                      <label>{t("封面大数字 / 标识")}</label>
                      <input
                        className="pub-input"
                        value={activeSlide.bigNumber ?? ""}
                        placeholder="01 / 375 / TOP3"
                        onChange={(e) => updateSlide(safeIndex, { bigNumber: e.target.value })}
                      />
                    </div>
                    <div>
                      <label>{t("封面副标题")}</label>
                      <input
                        className="pub-input"
                        value={activeSlide.subtitle ?? ""}
                        onChange={(e) => updateSlide(safeIndex, { subtitle: e.target.value })}
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label>{t("本页主标题")}</label>
                  <input
                    className="pub-input"
                    value={activeSlide.title}
                    onChange={(e) => updateSlide(safeIndex, { title: e.target.value })}
                  />
                </div>

                <div>
                  <label>
                    {safeIndex === 0 ? t("封面标签（每行 1 个）") : t("本页要点（每行 1 条）")}
                  </label>
                  <textarea
                    className="pub-textarea"
                    rows={3}
                    value={activeSlide.bullets.join("\n")}
                    onChange={(e) =>
                      updateSlide(safeIndex, {
                        bullets: e.target.value
                          .split("\n")
                          .map((line) => line.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </div>

                {safeIndex > 0 && (
                  <div>
                    <label>{t("底部高亮金句")}</label>
                    <input
                      className="pub-input"
                      value={activeSlide.highlight ?? ""}
                      onChange={(e) => updateSlide(safeIndex, { highlight: e.target.value })}
                    />
                  </div>
                )}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
