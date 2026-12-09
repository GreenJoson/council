/**
 * @input  依赖：embedded-browser IPC、openPlatformLoginWindow、usePublishCopyAgent、主题/语言设置、可选议题上下文视图与可用 Agent 列表
 * @output 导出：RightSideDock（全局唯一可收缩隐藏、可拖拽改宽的右侧边栏：原生内嵌浏览器 + 议题上下文 + 快捷设置）
 * @pos    严格锁定在主壳第 4 列（grid-column: 4; grid-row: 1），绝不挤压左侧导航或会话列表；
 *         顶部采用统一分段控件在「浏览器 / 议题 / 设置」间切换，右侧原生 Child WKWebView 严格贴合下方视口
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ExternalLink,
  FileText,
  Globe,
  PanelRightClose,
  RotateCw,
  Settings2,
  SlidersHorizontal,
} from "lucide-react";
import {
  hideAllEmbeddedBrowsers,
  isEmbeddedBrowserAvailable,
  navigateEmbeddedBrowser,
  openEmbeddedBrowser,
  reloadEmbeddedBrowser,
  goBackEmbeddedBrowser,
  setEmbeddedBrowserBounds,
} from "../data/embedded-browser";
import { openPlatformLoginWindow, type PublishPlatformId } from "../data/publish";
import { usePublishCopyAgent } from "../hooks/usePublishCopyAgent";
import { useI18n } from "../i18n/I18nProvider";
import type { ThemePreference } from "../data/theme";
import type { OrchestrationAdapter } from "../types/orchestration";
import type { RightDockTab } from "../contexts/RightDockContext";
import "../styles/right-dock.css";

interface QuickPlatform {
  id: PublishPlatformId;
  label: string;
  color: string;
  loginUrl: string;
  publishUrl: string;
}

const QUICK_PLATFORMS: readonly QuickPlatform[] = [
  {
    id: "weixin-channels",
    label: "视频号",
    color: "#fa9d3b",
    loginUrl: "https://channels.weixin.qq.com/login.html",
    publishUrl: "https://channels.weixin.qq.com/platform/post/create",
  },
  {
    id: "xiaohongshu",
    label: "小红书",
    color: "#ff2442",
    loginUrl: "https://creator.xiaohongshu.com/login",
    publishUrl: "https://creator.xiaohongshu.com/publish/publish?from=menu&target=image",
  },
  {
    id: "douyin",
    label: "抖音",
    color: "#111827",
    loginUrl: "https://creator.douyin.com/",
    publishUrl: "https://creator.douyin.com/creator-micro/content/upload",
  },
  {
    id: "bilibili",
    label: "B站",
    color: "#00aeec",
    loginUrl: "https://passport.bilibili.com/login",
    publishUrl: "https://member.bilibili.com/platform/upload/video/frame",
  },
  {
    id: "kuaishou",
    label: "快手",
    color: "#ff4906",
    loginUrl: "https://passport.kuaishou.com/pc/account/login/",
    publishUrl: "https://cp.kuaishou.com/article/publish/video",
  },
];

const WIDTH_STORAGE_KEY = "council.rightDock.width";

function readInitialWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 420 && raw <= 1040) return raw;
  } catch {
    // 忽略读取异常
  }
  return 560;
}

export interface RightSideDockProps {
  isOpen: boolean;
  activeTab: RightDockTab;
  platformId: string;
  url: string;
  navNonce: number;
  suspended: boolean;
  agents: readonly OrchestrationAdapter[];
  themePreference: ThemePreference;
  contextContent?: ReactNode;
  onThemeChange: (next: ThemePreference) => void;
  onSelectTab: (tab: RightDockTab) => void;
  onSelectPlatform: (platformId: string, url: string, navigate?: boolean) => void;
  onClose: () => void;
  onOpenModelRouter: () => void;
  onOpenPreferences: () => void;
}

export function RightSideDock({
  isOpen,
  activeTab,
  platformId,
  url,
  navNonce,
  suspended,
  agents,
  themePreference,
  contextContent,
  onThemeChange,
  onSelectTab,
  onSelectPlatform,
  onClose,
  onOpenModelRouter,
  onOpenPreferences,
}: RightSideDockProps) {
  const { t, locale, setLocale } = useI18n();
  const [width, setWidth] = useState<number>(() => readInitialWidth());
  const [addressInput, setAddressInput] = useState(url);
  const [browserError, setBrowserError] = useState<string>();
  const [copyAgentId, setCopyAgentId] = usePublishCopyAgent();
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const widthRef = useRef(width);
  const draggingRef = useRef(false);
  const nativeAvailable = useMemo(() => isEmbeddedBrowserAvailable(), []);

  useEffect(() => {
    widthRef.current = width;
  }, [width]);

  useEffect(() => {
    setAddressInput(url);
  }, [url]);

  const effectiveTab: RightDockTab =
    activeTab === "context" && !contextContent ? "browser" : activeTab;

  const availableAgents = useMemo(
    () => agents.filter((a) => a.available),
    [agents],
  );

  // 同步原生 Child WKWebView 的显示、隐藏与视口精确位置（严格限定在右侧第 4 列视口内）
  useEffect(() => {
    if (!nativeAvailable) return;
    if (!isOpen || effectiveTab !== "browser" || suspended) {
      void hideAllEmbeddedBrowsers();
      return;
    }

    const measureBounds = () => {
      const el = viewportRef.current;
      if (!el) return undefined;
      const rect = el.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 160) return undefined;
      return {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    };

    const syncOpen = (shouldNavigate: boolean) => {
      const bounds = measureBounds();
      if (!bounds) return;
      setBrowserError(undefined);
      void openEmbeddedBrowser(platformId, url, bounds, shouldNavigate).catch((err) => {
        setBrowserError(err instanceof Error ? err.message : String(err));
      });
    };

    // 双帧等待确保 CSS Grid 四列稳定后再放置原生子 WebView
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => syncOpen(true));
    });

    const onResize = () => {
      const bounds = measureBounds();
      if (!bounds) return;
      void setEmbeddedBrowserBounds(platformId, bounds);
    };

    const observer = new ResizeObserver(onResize);
    if (viewportRef.current) observer.observe(viewportRef.current);
    observer.observe(document.documentElement);
    window.addEventListener("resize", onResize);

    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [nativeAvailable, isOpen, effectiveTab, suspended, platformId, url, navNonce, width]);

  useEffect(() => {
    return () => {
      if (nativeAvailable) {
        void hideAllEmbeddedBrowsers();
      }
    };
  }, [nativeAvailable]);

  function startResize(event: React.MouseEvent) {
    event.preventDefault();
    draggingRef.current = true;
    document.body.style.userSelect = "none";
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const maxW = Math.min(1040, Math.round(window.innerWidth * 0.62));
      const next = Math.max(400, Math.min(maxW, window.innerWidth - e.clientX - 12));
      setWidth(next);
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      try {
        window.localStorage.setItem(WIDTH_STORAGE_KEY, String(widthRef.current));
      } catch {
        // 忽略
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function handleNavigateSubmit(event: React.FormEvent) {
    event.preventDefault();
    let target = addressInput.trim();
    if (!target) return;
    if (!/^https?:\/\//iu.test(target)) {
      target = `https://${target}`;
    }
    onSelectPlatform(platformId, target, true);
    if (nativeAvailable) {
      void navigateEmbeddedBrowser(platformId, target).catch((err) => {
        setBrowserError(err instanceof Error ? err.message : String(err));
      });
    }
  }

  if (!isOpen) {
    return null;
  }

  const activePlatform = QUICK_PLATFORMS.find((p) => p.id === platformId);

  return (
    <aside
      className="right-dock-panel"
      style={{ width: `${width}px` }}
      aria-label={t("右侧边栏")}
    >
      <div
        className="right-dock-resizer"
        onMouseDown={startResize}
        title={t("拖拽调整右侧栏宽度")}
      />

      <header className="right-dock-header">
        <div className="right-dock-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "browser"}
            className={effectiveTab === "browser" ? "is-active" : ""}
            onClick={() => onSelectTab("browser")}
          >
            <Globe size={14} />
            {t("浏览器")}
          </button>
          {contextContent ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "context"}
              className={effectiveTab === "context" ? "is-active" : ""}
              onClick={() => onSelectTab("context")}
            >
              <FileText size={14} />
              {t("议题")}
            </button>
          ) : null}
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "settings"}
            className={effectiveTab === "settings" ? "is-active" : ""}
            onClick={() => onSelectTab("settings")}
          >
            <SlidersHorizontal size={14} />
            {t("快捷设置")}
          </button>
        </div>

        <button
          type="button"
          className="right-dock-icon-btn"
          onClick={onClose}
          title={t("收缩隐藏右侧边栏（⌘B）")}
          aria-label={t("收缩隐藏右侧边栏")}
        >
          <PanelRightClose size={16} />
        </button>
      </header>

      {effectiveTab === "browser" ? (
        <div className="right-dock-browser">
          <div className="right-dock-platforms">
            {QUICK_PLATFORMS.map((plat) => (
              <button
                key={plat.id}
                type="button"
                className={`right-dock-plat-pill ${platformId === plat.id ? "is-active" : ""}`}
                onClick={() => onSelectPlatform(plat.id, plat.publishUrl, true)}
              >
                <span className="right-dock-plat-dot" style={{ backgroundColor: plat.color }} />
                {plat.label}
              </button>
            ))}
          </div>

          <form className="right-dock-urlbar" onSubmit={handleNavigateSubmit}>
            <button
              type="button"
              className="right-dock-icon-btn"
              title={t("后退")}
              onClick={() => void goBackEmbeddedBrowser(platformId)}
              disabled={!nativeAvailable}
            >
              <ArrowLeft size={14} />
            </button>
            <button
              type="button"
              className="right-dock-icon-btn"
              title={t("刷新")}
              onClick={() => void reloadEmbeddedBrowser(platformId)}
              disabled={!nativeAvailable}
            >
              <RotateCw size={14} />
            </button>
            <input
              className="right-dock-url-input"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder="https://..."
              aria-label={t("浏览器地址栏")}
            />
            {activePlatform && (
              <button
                type="button"
                className="right-dock-icon-btn"
                title={t("在独立 Chrome 窗口中打开")}
                onClick={() => void openPlatformLoginWindow(activePlatform.id)}
              >
                <ExternalLink size={14} />
              </button>
            )}
          </form>

          {browserError && <div className="right-dock-error">{browserError}</div>}

          <div ref={viewportRef} className="right-dock-viewport">
            {!nativeAvailable ? (
              <div className="right-dock-web-fallback">
                <Globe size={28} />
                <strong>{t("内置右侧浏览器仅在 Council 桌面客户端可用")}</strong>
                <p>
                  {t("当前处于普通网页模式；你可以点击下方按钮打开独立持久化 Chrome 窗口扫码登录。")}
                </p>
                {activePlatform && (
                  <button
                    type="button"
                    className="pub-btn-primary"
                    onClick={() => void openPlatformLoginWindow(activePlatform.id)}
                  >
                    {t("在 Chrome 窗口打开")} {activePlatform.label}
                  </button>
                )}
              </div>
            ) : suspended ? (
              <div className="right-dock-web-fallback">
                <p>{t("弹窗打开期间已暂时收起浏览器画面，关闭弹窗后自动恢复。")}</p>
              </div>
            ) : (
              <div className="right-dock-loading-hint">{t("正在载入创作者页面…")}</div>
            )}
          </div>
        </div>
      ) : effectiveTab === "context" ? (
        <div className="right-dock-context-body">{contextContent}</div>
      ) : (
        <div className="right-dock-settings">
          <section className="right-dock-setting-card">
            <h4>{t("AI 文案默认执行者")}</h4>
            <p className="right-dock-hint">
              {t("发布编排器与小红书工坊点击「AI 生成」时使用此 Agent，可选更便宜或更快的模型。")}
            </p>
            <select
              className="pub-input"
              value={copyAgentId}
              onChange={(e) => setCopyAgentId(e.target.value)}
              aria-label={t("AI 文案默认执行者")}
            >
              <option value="">{t("自动选择（优先最快的兼容 API）")}</option>
              {availableAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.label}
                  {agent.providerName ? ` · ${agent.providerName}` : ""}
                </option>
              ))}
            </select>
          </section>

          <section className="right-dock-setting-card">
            <h4>{t("外观主题")}</h4>
            <div className="right-dock-segmented">
              {(
                [
                  ["system", "跟随系统"],
                  ["light", "浅色"],
                  ["dark", "深色"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={themePreference === value ? "is-active" : ""}
                  onClick={() => onThemeChange(value)}
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </section>

          <section className="right-dock-setting-card">
            <h4>{t("界面语言")}</h4>
            <div className="right-dock-segmented">
              <button
                type="button"
                className={locale === "zh-CN" ? "is-active" : ""}
                onClick={() => setLocale("zh-CN")}
              >
                简体中文
              </button>
              <button
                type="button"
                className={locale === "en" ? "is-active" : ""}
                onClick={() => setLocale("en")}
              >
                English
              </button>
            </div>
          </section>

          <section className="right-dock-setting-card">
            <h4>{t("高级配置")}</h4>
            <div className="right-dock-quick-links">
              <button type="button" className="pub-btn-ghost" onClick={onOpenModelRouter}>
                <Settings2 size={14} />
                {t("模型与 Agent 路由")}
              </button>
              <button type="button" className="pub-btn-ghost" onClick={onOpenPreferences}>
                <SlidersHorizontal size={14} />
                {t("更多偏好设置")}
              </button>
            </div>
          </section>
        </div>
      )}
    </aside>
  );
}
