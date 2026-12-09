/**
 * @input  依赖：topicId、topicTitle、data/publish、data/topic-assets、CardStudioModal 与 i18n
 * @output 导出：PublishingWorkflowPanel（多平台创作者登录态 + 素材选择 + AI 一键多平台文案 + 浏览器自动上传/批量发布队列 + 小红书封面组图工坊入口）
 * @pos    议题「工作流」页签内的内容分发与图文创作核心工作台
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createTopicPublishTasks,
  deletePublishTask,
  generateTopicPublishCopy,
  loadPublishPlatforms,
  loadTopicPublishTasks,
  openPlatformLoginWindow,
  preparePublishTask,
  reportPublishTaskResult,
  runBatchPublishTasks,
  runPublishTask,
  type GeneratedPlatformCopy,
  type PublishContentMode,
  type PublishMediaRef,
  type PublishPlatformId,
  type PublishPlatformInfo,
  type PublishSubmitMode,
  type PublishTask,
} from "../../data/publish";
import { loadTopicAssets, type TopicAssetItem } from "../../data/topic-assets";
import {
  automateEmbeddedBrowserPublish,
  isEmbeddedBrowserAvailable,
} from "../../data/embedded-browser";
import { useRightDock } from "../../contexts/RightDockContext";
import { usePublishCopyAgent } from "../../hooks/usePublishCopyAgent";
import { useI18n } from "../../i18n/I18nProvider";
import type { OrchestrationAdapter } from "../../types/orchestration";
import { CardStudioModal, type CardStudioExportPayload } from "./CardStudioModal";
import "../../styles/publishing.css";

interface PublishingWorkflowPanelProps {
  topicId: string;
  topicTitle: string;
  agents?: OrchestrationAdapter[];
}

const STATUS_LABELS: Record<PublishTask["status"], string> = {
  draft: "待执行",
  running: "执行中…",
  needs_login: "需扫码登录",
  ready_to_publish: "已填好待发表",
  draft_saved: "已存草稿",
  failed: "执行失败",
};

function toMediaRef(item: TopicAssetItem): PublishMediaRef {
  return {
    ...(item.relativePath ? { relativePath: item.relativePath } : {}),
    ...(item.assetId ? { assetId: item.assetId } : {}),
    name: item.name,
    kind: item.kind === "video" ? "video" : "image",
  };
}

export function PublishingWorkflowPanel({ topicId, topicTitle, agents = [] }: PublishingWorkflowPanelProps) {
  const { t } = useI18n();
  const rightDock = useRightDock();
  const [copyAgentId, setCopyAgentId] = usePublishCopyAgent();
  const nativeBrowser = useMemo(() => isEmbeddedBrowserAvailable(), []);
  const availableAgents = useMemo(() => agents.filter((a) => a.available), [agents]);
  const [platforms, setPlatforms] = useState<PublishPlatformInfo[]>([]);
  const [browserAvailable, setBrowserAvailable] = useState(true);
  const [browserName, setBrowserName] = useState<string>();
  const [assets, setAssets] = useState<TopicAssetItem[]>([]);
  const [tasks, setTasks] = useState<PublishTask[]>([]);
  const [loading, setLoading] = useState(true);

  const [mode, setMode] = useState<PublishContentMode>("video");
  const [selectedPlatforms, setSelectedPlatforms] = useState<PublishPlatformId[]>([
    "weixin-channels",
    "xiaohongshu",
  ]);
  const [selectedMedia, setSelectedMedia] = useState<PublishMediaRef[]>([]);
  const [activeCopyPlatform, setActiveCopyPlatform] = useState<PublishPlatformId>("weixin-channels");
  const [perPlatformCopy, setPerPlatformCopy] = useState<Record<string, GeneratedPlatformCopy>>({});
  const [title, setTitle] = useState("");
  const [shortTitle, setShortTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [collectionHint, setCollectionHint] = useState("");
  const [submitMode, setSubmitMode] = useState<PublishSubmitMode>("review_in_browser");

  const [studioOpen, setStudioOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const reloadAll = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const [platRes, assetRes, taskList] = await Promise.all([
        loadPublishPlatforms(),
        loadTopicAssets(topicId),
        loadTopicPublishTasks(topicId),
      ]);
      setBrowserAvailable(platRes.browserAvailable);
      setBrowserName(platRes.browserName);
      setPlatforms(platRes.platforms);
      setAssets(assetRes.items);
      setTasks(taskList);

      // 初次进入且未选素材时，默认贴合议题里已有的视频或图片
      setSelectedMedia((prev) => {
        if (prev.length > 0) return prev;
        const firstVideo = assetRes.items.find((i) => i.kind === "video");
        if (firstVideo) {
          setMode("video");
          return [toMediaRef(firstVideo)];
        }
        const firstImages = assetRes.items.filter((i) => i.kind === "image").slice(0, 4);
        if (firstImages.length > 0) {
          setMode("image-note");
          return firstImages.map(toMediaRef);
        }
        return prev;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("加载发布工作台失败。"));
    } finally {
      setLoading(false);
    }
  }, [topicId, t]);

  useEffect(() => {
    void reloadAll();
  }, [reloadAll]);

  const videoAssets = useMemo(() => assets.filter((item) => item.kind === "video"), [assets]);
  const imageAssets = useMemo(() => assets.filter((item) => item.kind === "image"), [assets]);
  const selectableAssets = mode === "video" ? videoAssets : imageAssets;

  const platformNameMap = useMemo(() => {
    const map = new Map<PublishPlatformId, PublishPlatformInfo>();
    for (const p of platforms) map.set(p.id, p);
    return map;
  }, [platforms]);

  function isMediaSelected(item: TopicAssetItem): boolean {
    return selectedMedia.some(
      (m) =>
        (item.relativePath && m.relativePath === item.relativePath) ||
        (item.assetId && m.assetId === item.assetId),
    );
  }

  function toggleMedia(item: TopicAssetItem) {
    const ref = toMediaRef(item);
    if (mode === "video") {
      setSelectedMedia([ref]);
      return;
    }
    setSelectedMedia((prev) => {
      const exists = prev.some(
        (m) =>
          (ref.relativePath && m.relativePath === ref.relativePath) ||
          (ref.assetId && m.assetId === ref.assetId),
      );
      if (exists) {
        return prev.filter(
          (m) =>
            !(
              (ref.relativePath && m.relativePath === ref.relativePath) ||
              (ref.assetId && m.assetId === ref.assetId)
            ),
        );
      }
      if (prev.length >= 18) return prev;
      return [...prev, ref];
    });
  }

  function togglePlatform(id: PublishPlatformId) {
    setSelectedPlatforms((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((item) => item !== id);
        return next.length > 0 ? next : prev;
      }
      return [...prev, id];
    });
  }

  function applyCopyToEditor(copy: GeneratedPlatformCopy) {
    setActiveCopyPlatform(copy.platformId);
    setTitle(copy.title);
    setShortTitle(copy.shortTitle ?? "");
    setDescription(copy.description);
    setTagsText(copy.tags.join(" "));
    setCollectionHint(copy.collectionHint ?? "");
  }

  function syncEditorIntoPerPlatform(platformId: PublishPlatformId, patch: Partial<GeneratedPlatformCopy>) {
    setPerPlatformCopy((prev) => {
      const existing = prev[platformId] ?? {
        platformId,
        title,
        shortTitle,
        description,
        tags: parseTags(tagsText),
        collectionHint,
      };
      return {
        ...prev,
        [platformId]: { ...existing, ...patch },
      };
    });
  }

  function parseTags(raw: string): string[] {
    return raw
      .split(/[\s,，#]+/u)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  async function handleOpenLogin(platformId: PublishPlatformId) {
    const spec = platformNameMap.get(platformId);
    // 桌面端优先直接在右侧可收缩边栏的原生内置浏览器打开，方便边看素材边扫码登录
    if (nativeBrowser && spec) {
      rightDock.openBrowser({
        platformId,
        url: spec.videoPublishUrl,
        navigate: false,
      });
      setNotice(`${spec.name} ${t("已在右侧边栏打开，直接扫码即可登录（登录态自动保留）。")}`);
      return;
    }
    setBusyAction(`login:${platformId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      await openPlatformLoginWindow(platformId);
      setNotice(
        `${spec?.name ?? platformId} ${t("登录窗口已打开，扫码登录后状态会自动持久保存。")}`,
      );
      const platRes = await loadPublishPlatforms();
      setPlatforms(platRes.platforms);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("打开浏览器失败。"));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleGenerateCopy() {
    setBusyAction("copy");
    setError(undefined);
    const chosen = availableAgents.find((a) => a.id === copyAgentId);
    setNotice(
      chosen
        ? `${t("正在调用")}「${chosen.label}${chosen.providerName ? ` · ${chosen.providerName}` : ""}」${t("生成各平台文案…")}`
        : t("正在调用最快的可用 AI 生成各平台文案…"),
    );
    try {
      const result = await generateTopicPublishCopy(topicId, {
        platforms: selectedPlatforms,
        mode,
        mediaNames: selectedMedia.map((m) => m.name),
        includeCardDeck: false,
        ...(copyAgentId ? { agentId: copyAgentId } : {}),
      });
      setPerPlatformCopy(result.copies);
      const primary = result.copies[selectedPlatforms[0]!] ?? Object.values(result.copies)[0];
      if (primary) {
        applyCopyToEditor(primary);
      }
      const usedAgent = result.agentId
        ? availableAgents.find((a) => a.id === result.agentId)
        : undefined;
      setNotice(
        result.source === "agent"
          ? `${t("已由")}「${usedAgent ? `${usedAgent.label}${usedAgent.providerName ? ` · ${usedAgent.providerName}` : ""}` : (result.agentId ?? "AI")}」${t("生成原生文案与话题标签，切换上方平台标签可微调。")}`
          : t("已按议题要点生成各平台文案模板，可直接修改后发布。"),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t("生成文案失败。"));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function executeTaskInRightDock(taskId: string): Promise<PublishTask> {
    const prepared = await preparePublishTask(taskId);
    setTasks((prev) => prev.map((item) => (item.id === taskId ? prepared.task : item)));

    // 直接切换到右侧边栏对应平台（navigate=false：若用户已打开并登录发布页，原样保留不刷新）
    rightDock.openBrowser({
      platformId: prepared.task.platformId,
      url: prepared.targetUrl,
      navigate: false,
    });

    try {
      const result = await automateEmbeddedBrowserPublish({
        platformId: prepared.task.platformId,
        platformName: prepared.platform.name,
        mode: prepared.task.mode,
        submitMode: prepared.task.submitMode,
        targetUrl: prepared.targetUrl,
        loginUrlHints: prepared.platform.loginUrlHints ?? ["login", "passport"],
        mediaFiles: prepared.mediaFiles.map((file) => ({
          path: file.path,
          name: file.name,
          mimeType: file.mimeType,
        })),
        title: prepared.task.title,
        ...(prepared.task.shortTitle ? { shortTitle: prepared.task.shortTitle } : {}),
        description: prepared.task.description,
        tags: prepared.task.tags,
        ...(prepared.task.collectionHint ? { collectionHint: prepared.task.collectionHint } : {}),
        ...(prepared.platform.limits.titleMaxChars !== undefined
          ? { titleMaxChars: prepared.platform.limits.titleMaxChars }
          : {}),
        ...(prepared.platform.limits.shortTitleMaxChars !== undefined
          ? { shortTitleMaxChars: prepared.platform.limits.shortTitleMaxChars }
          : {}),
        descriptionMaxChars: prepared.platform.limits.descriptionMaxChars,
      });

      const saved = await reportPublishTaskResult(taskId, {
        status: result.status,
        lastMessage: result.message,
        lastUrl: result.url,
        uploadedFiles: result.uploadedFiles,
        filledFields: result.filledFields,
      });
      setTasks((prev) => prev.map((item) => (item.id === taskId ? saved : item)));
      return saved;
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("右侧内置浏览器执行失败。");
      const failed = await reportPublishTaskResult(taskId, {
        status: "failed",
        lastMessage: msg,
      }).catch(() => ({
        ...prepared.task,
        status: "failed" as const,
        lastMessage: msg,
      }));
      setTasks((prev) => prev.map((item) => (item.id === taskId ? failed : item)));
      throw err;
    }
  }

  async function runTasksSequentiallyInRightDock(taskIds: string[]): Promise<PublishTask[]> {
    const results: PublishTask[] = [];
    for (const id of taskIds) {
      const updated = await executeTaskInRightDock(id);
      results.push(updated);
      if (updated.status === "needs_login") {
        break;
      }
    }
    return results;
  }

  async function createTasksFromComposer(runImmediately: boolean) {
    if (selectedMedia.length === 0) {
      setError(t("请先选择至少 1 个视频或图文素材（或打开小红书工坊生成组图）。"));
      return;
    }
    setBusyAction(runImmediately ? "publish-now" : "enqueue");
    setError(undefined);
    setNotice(undefined);
    try {
      const tags = parseTags(tagsText);
      const overrides: Record<string, {
        title?: string;
        shortTitle?: string;
        description?: string;
        tags?: string[];
        collectionHint?: string;
      }> = {};
      for (const pid of selectedPlatforms) {
        const entry = perPlatformCopy[pid];
        if (entry) {
          overrides[pid] = {
            title: entry.title,
            ...(entry.shortTitle ? { shortTitle: entry.shortTitle } : {}),
            description: entry.description,
            tags: entry.tags,
            ...(entry.collectionHint ? { collectionHint: entry.collectionHint } : {}),
          };
        }
      }
      const created = await createTopicPublishTasks(topicId, {
        platforms: selectedPlatforms,
        mode,
        submitMode,
        media: selectedMedia,
        title: title.trim() || topicTitle.slice(0, 20),
        ...(shortTitle.trim() ? { shortTitle: shortTitle.trim() } : {}),
        description: description.trim(),
        tags,
        ...(collectionHint.trim() ? { collectionHint: collectionHint.trim() } : {}),
        ...(Object.keys(overrides).length > 0 ? { perPlatform: overrides } : {}),
      });

      if (runImmediately && created.length > 0) {
        setTasks((prev) => [...created, ...prev]);
        setNotice(
          nativeBrowser
            ? t("正在右侧内置浏览器中直接上传素材并填入标题与描述…")
            : t("正在打开持久化浏览器自动上传素材并填入标题与描述…"),
        );
        const results = nativeBrowser
          ? await runTasksSequentiallyInRightDock(created.map((item) => item.id))
          : await runBatchPublishTasks(
              topicId,
              created.map((item) => item.id),
            );
        const needLogin = results.find((item) => item.status === "needs_login");
        if (needLogin) {
          setNotice(needLogin.lastMessage ?? t("检测到平台尚未登录，请先在右侧浏览器中扫码登录。"));
        } else {
          setNotice(
            results.length === 1
              ? (results[0]?.lastMessage ?? t("已完成上传与填表，请在浏览器中确认发布。"))
              : `${t("已依次执行")} ${results.length} ${t("个平台发布任务，请在浏览器中确认。")}`,
          );
        }
      } else {
        setNotice(`${t("已加入发布队列")}（${created.length} ${t("个平台")}）。`);
      }

      const [updatedTasks, platRes] = await Promise.all([
        loadTopicPublishTasks(topicId),
        loadPublishPlatforms(),
      ]);
      setTasks(updatedTasks);
      setPlatforms(platRes.platforms);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("创建或执行发布任务失败。"));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleRunTask(taskId: string) {
    setBusyAction(`run:${taskId}`);
    setError(undefined);
    setNotice(
      nativeBrowser
        ? t("正在右侧内置浏览器中原地上传素材并自动填表…")
        : undefined,
    );
    try {
      const updated = nativeBrowser
        ? await executeTaskInRightDock(taskId)
        : await runPublishTask(taskId);
      setTasks((prev) => prev.map((item) => (item.id === taskId ? updated : item)));
      setNotice(updated.lastMessage ?? t("发布任务执行完成。"));
      if (!nativeBrowser) {
        const platRes = await loadPublishPlatforms();
        setPlatforms(platRes.platforms);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("执行发布任务失败。"));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleRunAllPending() {
    const pending = tasks.filter(
      (item) =>
        item.status === "draft" ||
        item.status === "needs_login" ||
        item.status === "failed" ||
        item.status === "running",
    );
    if (pending.length === 0) return;
    setBusyAction("batch-run");
    setError(undefined);
    setNotice(
      nativeBrowser
        ? t("正在右侧内置浏览器中按队列依次上传并填表…")
        : t("正在按队列依次打开浏览器上传并填表…"),
    );
    try {
      const results = nativeBrowser
        ? await runTasksSequentiallyInRightDock(pending.map((item) => item.id))
        : await runBatchPublishTasks(
            topicId,
            pending.map((item) => item.id),
          );
      const updatedMap = new Map(results.map((r) => [r.id, r]));
      setTasks((prev) => prev.map((item) => updatedMap.get(item.id) ?? item));
      const needLogin = results.find((item) => item.status === "needs_login");
      setNotice(
        needLogin
          ? (needLogin.lastMessage ?? t("队列暂停：请先完成扫码登录。"))
          : `${t("批量执行完成")}（${results.length} ${t("条")}）。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t("批量执行失败。"));
    } finally {
      setBusyAction(undefined);
    }
  }

  async function handleDeleteTask(taskId: string) {
    try {
      await deletePublishTask(taskId);
      setTasks((prev) => prev.filter((item) => item.id !== taskId));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("删除任务失败。"));
    }
  }

  function handleStudioExported(payload: CardStudioExportPayload) {
    setStudioOpen(false);
    setMode("image-note");
    setSelectedMedia(payload.media);
    setSelectedPlatforms((prev) => (prev.includes("xiaohongshu") ? prev : ["xiaohongshu", ...prev]));
    setTitle(payload.noteTitle);
    setDescription(payload.noteBody);
    setTagsText(payload.tags.join(" "));
    setPerPlatformCopy((prev) => ({
      ...prev,
      xiaohongshu: {
        platformId: "xiaohongshu",
        title: payload.noteTitle,
        description: payload.noteBody,
        tags: payload.tags,
      },
    }));
    setNotice(
      `${t("已导出")} ${payload.media.length} ${t("张高清 PNG 到")} ${payload.folderRelativePath}，${t("并已自动填入下方发布编排器。")}`,
    );
    void loadTopicAssets(topicId).then((res) => setAssets(res.items)).catch(() => undefined);
  }

  const pendingCount = tasks.filter(
    (item) =>
      item.status === "draft" ||
      item.status === "needs_login" ||
      item.status === "failed" ||
      item.status === "running",
  ).length;
  const canExecutePublish = nativeBrowser || browserAvailable;

  return (
    <div className="pub-workbench">
      {/* 1. 顶部小红书工坊快捷横幅 */}
      <section className="pub-hero-card">
        <div className="pub-hero-text">
          <div className="pub-hero-kicker">{t("创作者一站式分发工作流")}</div>
          <h3>{t("多平台浏览器自动上传 · 小红书封面与组图创作")}</h3>
          <p>
            {t(
              "为微信视频号、小红书、抖音、B站、快手保留独立持久化 Chrome 登录态；选好议题里的视频或组图，AI 一键生成各平台文案，自动打开创作者后台上传文件并填好标题描述。",
            )}
          </p>
        </div>
        <div className="pub-hero-actions">
          <button
            type="button"
            className="pub-btn-studio"
            onClick={() => setStudioOpen(true)}
          >
            ✦ {t("打开小红书封面 / 组图工坊")}
          </button>
          <button
            type="button"
            className="pub-btn-ghost"
            disabled={loading}
            onClick={() => void reloadAll()}
          >
            {t("刷新状态")}
          </button>
        </div>
      </section>

      {!canExecutePublish && (
        <div className="pub-alert is-warn">
          {t("未检测到本机 Chrome / Edge / Chromium 浏览器。安装 Google Chrome 后即可一键持久登录与自动上传。")}
        </div>
      )}
      {error && <div className="pub-alert is-error">{error}</div>}
      {notice && <div className="pub-alert is-info">{notice}</div>}

      {/* 2. 创作者平台账号持久化登录态 */}
      <section className="pub-section">
        <div className="pub-section-head">
          <h4>{t("创作者平台登录态（独立持久化浏览器）")}</h4>
          {nativeBrowser ? (
            <span className="pub-muted-chip">{t("右侧内置浏览器")}</span>
          ) : browserName ? (
            <span className="pub-muted-chip">
              {t("浏览器驱动")} · {browserName}
            </span>
          ) : null}
        </div>
        <div className="pub-platform-grid">
          {platforms.map((platform) => {
            const isSelected = selectedPlatforms.includes(platform.id);
            const loginBusy = busyAction === `login:${platform.id}`;
            return (
              <div
                key={platform.id}
                className={`pub-platform-card ${isSelected ? "is-selected" : ""}`}
              >
                <div className="pub-platform-top">
                  <span
                    className="pub-platform-dot"
                    style={{ backgroundColor: platform.accentColor }}
                  />
                  <strong>{platform.name}</strong>
                  <span
                    className={`pub-profile-badge ${
                      platform.profile.sessionRunning
                        ? "is-live"
                        : platform.profile.hasProfile
                          ? "is-saved"
                          : "is-empty"
                    }`}
                  >
                    {platform.profile.sessionRunning
                      ? t("窗口运行中")
                      : platform.profile.hasProfile
                        ? t("已存登录态")
                        : t("待扫码登录")}
                  </span>
                </div>
                <p className="pub-platform-note">{platform.notes}</p>
                <div className="pub-platform-actions">
                  <button
                    type="button"
                    className="pub-btn-sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleOpenLogin(platform.id)}
                  >
                    {loginBusy
                      ? t("启动中…")
                      : platform.profile.hasProfile
                        ? t("打开创作者窗口")
                        : t("扫码登录")}
                  </button>
                  <button
                    type="button"
                    className={`pub-btn-sm ${isSelected ? "is-checked" : ""}`}
                    onClick={() => togglePlatform(platform.id)}
                  >
                    {isSelected ? `✓ ${t("已选发布")}` : `+ ${t("勾选发布")}`}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. 发布编排器 */}
      <section className="pub-section">
        <div className="pub-section-head">
          <h4>{t("发布编排器")}</h4>
          <div className="pub-mode-switch">
            <button
              type="button"
              className={mode === "video" ? "is-active" : ""}
              onClick={() => {
                setMode("video");
                setSelectedMedia((prev) => prev.filter((m) => m.kind === "video").slice(0, 1));
              }}
            >
              {t("短视频")} ({videoAssets.length})
            </button>
            <button
              type="button"
              className={mode === "image-note" ? "is-active" : ""}
              onClick={() => {
                setMode("image-note");
                setSelectedMedia((prev) => prev.filter((m) => m.kind === "image"));
              }}
            >
              {t("图文笔记")} ({imageAssets.length})
            </button>
          </div>
        </div>

        {/* 素材选择条 */}
        <div className="pub-sub-block">
          <div className="pub-sub-head">
            <span>
              {mode === "video"
                ? t("选择要发布的视频（从当前议题资产选取）")
                : t("选择要发布的图片（可多选，支持直接用小红书工坊导出的组图）")}
            </span>
            <span className="pub-muted-chip">
              {t("已选")} {selectedMedia.length} {mode === "video" ? t("个视频") : t("张图片")}
            </span>
          </div>

          {selectableAssets.length === 0 ? (
            <div className="pub-empty-inline">
              {mode === "video"
                ? t("当前议题暂无视频文件，可先在讨论区或素材流水线生成视频。")
                : t("当前议题暂无图片，可点击上方「打开小红书封面 / 组图工坊」立即生成并导出。")}
            </div>
          ) : (
            <div className="pub-asset-strip">
              {selectableAssets.slice(0, 24).map((item) => {
                const picked = isMediaSelected(item);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`pub-asset-chip ${picked ? "is-selected" : ""}`}
                    onClick={() => toggleMedia(item)}
                    title={item.relativePath ?? item.name}
                  >
                    <div className="pub-asset-thumb">
                      {(item.thumbnailUrl ?? item.contentUrl) ? (
                        <img
                          src={item.thumbnailUrl ?? item.contentUrl}
                          alt={item.name}
                          loading="lazy"
                        />
                      ) : (
                        <span>{item.kind === "video" ? "VIDEO" : "IMG"}</span>
                      )}
                      {picked && <span className="pub-asset-check">✓</span>}
                    </div>
                    <span className="pub-asset-name">{item.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 文案编辑与 AI 生成 */}
        <div className="pub-sub-block">
          <div className="pub-sub-head">
            <div className="pub-copy-tabs">
              {selectedPlatforms.map((pid) => {
                const spec = platformNameMap.get(pid);
                const hasCustom = Boolean(perPlatformCopy[pid]);
                return (
                  <button
                    key={pid}
                    type="button"
                    className={`pub-copy-tab ${activeCopyPlatform === pid ? "is-active" : ""}`}
                    onClick={() => {
                      setActiveCopyPlatform(pid);
                      const cached = perPlatformCopy[pid];
                      if (cached) applyCopyToEditor(cached);
                    }}
                  >
                    {spec?.shortLabel ?? pid}
                    {hasCustom && <span className="pub-copy-dot" />}
                  </button>
                );
              })}
            </div>
            <div className="pub-copy-ai-controls">
              <select
                className="pub-agent-select"
                value={copyAgentId}
                disabled={Boolean(busyAction)}
                onChange={(e) => setCopyAgentId(e.target.value)}
                aria-label={t("选择文案 AI 模型")}
                title={t("选择用来生成文案的 AI（可选更便宜或更快的模型）")}
              >
                <option value="">{t("文案 AI：自动（优先最快）")}</option>
                {availableAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.label}
                    {agent.providerName ? ` · ${agent.providerName}` : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="pub-btn-ai"
                disabled={Boolean(busyAction)}
                onClick={() => void handleGenerateCopy()}
              >
                {busyAction === "copy" ? t("AI 生成中…") : `✦ ${t("AI 一键生成各平台文案")}`}
              </button>
            </div>
          </div>

          <div className="pub-form-grid">
            <div className="pub-field-pair">
              <div>
                <label>{t("标题（小红书 20 字 / 抖音 30 字 / B站 80 字）")}</label>
                <input
                  className="pub-input"
                  value={title}
                  placeholder={t("填写作品标题或点右上角 AI 一键生成")}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    syncEditorIntoPerPlatform(activeCopyPlatform, { title: e.target.value });
                  }}
                />
              </div>
              <div>
                <label>{t("短标题（微信视频号 6–16 字，选填）")}</label>
                <input
                  className="pub-input"
                  value={shortTitle}
                  maxLength={16}
                  placeholder={t("填写短标题有机会获得更多流量")}
                  onChange={(e) => {
                    setShortTitle(e.target.value);
                    syncEditorIntoPerPlatform(activeCopyPlatform, { shortTitle: e.target.value });
                  }}
                />
              </div>
            </div>

            <div>
              <label>{t("正文 / 视频描述")}</label>
              <textarea
                className="pub-textarea"
                rows={4}
                value={description}
                placeholder={t("添加视频描述或小红书正文（#话题会自动拼接在末尾）")}
                onChange={(e) => {
                  setDescription(e.target.value);
                  syncEditorIntoPerPlatform(activeCopyPlatform, { description: e.target.value });
                }}
              />
            </div>

            <div className="pub-field-pair">
              <div>
                <label>{t("#话题标签（空格分隔）")}</label>
                <input
                  className="pub-input"
                  value={tagsText}
                  placeholder={t("例如：拆线小铺 解压小游戏 休闲游戏推荐")}
                  onChange={(e) => {
                    setTagsText(e.target.value);
                    syncEditorIntoPerPlatform(activeCopyPlatform, { tags: parseTags(e.target.value) });
                  }}
                />
              </div>
              <div>
                <label>{t("合集 / 链接备注（选填，提醒自己在浏览器中勾选）")}</label>
                <input
                  className="pub-input"
                  value={collectionHint}
                  placeholder={t("例如：拆线小铺实机合集")}
                  onChange={(e) => {
                    setCollectionHint(e.target.value);
                    syncEditorIntoPerPlatform(activeCopyPlatform, { collectionHint: e.target.value });
                  }}
                />
              </div>
            </div>
          </div>

          <div className="pub-composer-footer">
            <label className="pub-submit-mode">
              <span>{t("自动化落点")}：</span>
              <select
                value={submitMode}
                onChange={(e) => setSubmitMode(e.target.value as PublishSubmitMode)}
              >
                <option value="review_in_browser">
                  {t("上传并填好表单，停在「发表」前人工一眼确认（推荐）")}
                </option>
                <option value="save_draft">
                  {t("上传填好后尝试自动点击「保存草稿」")}
                </option>
              </select>
            </label>

            <div className="pub-composer-buttons">
              <button
                type="button"
                className="pub-btn-ghost"
                disabled={Boolean(busyAction) || selectedMedia.length === 0}
                onClick={() => void createTasksFromComposer(false)}
              >
                {t("加入批量发布队列")}
              </button>
              <button
                type="button"
                className="pub-btn-primary"
                disabled={Boolean(busyAction) || selectedMedia.length === 0 || !canExecutePublish}
                onClick={() => void createTasksFromComposer(true)}
              >
                {busyAction === "publish-now"
                  ? nativeBrowser
                    ? t("正在右侧浏览器上传填表…")
                    : t("正在打开浏览器上传填表…")
                  : `${nativeBrowser ? t("立即在右侧浏览器上传填表") : t("立即打开浏览器上传填表")}（${selectedPlatforms.length} ${t("平台")}）`}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* 4. 发布队列与执行记录 */}
      <section className="pub-section">
        <div className="pub-section-head">
          <h4>
            {t("发布任务队列")} · {tasks.length}
          </h4>
          {pendingCount > 0 && (
            <button
              type="button"
              className="pub-btn-primary"
              disabled={Boolean(busyAction) || !canExecutePublish}
              onClick={() => void handleRunAllPending()}
            >
              {busyAction === "batch-run"
                ? t("批量执行中…")
                : `${t("批量依次执行")} (${pendingCount})`}
            </button>
          )}
        </div>

        {tasks.length === 0 ? (
          <p className="pub-empty-inline">
            {t("暂无发布任务。在上方选好素材与目标平台，点击「立即打开浏览器上传填表」或「加入批量发布队列」。")}
          </p>
        ) : (
          <div className="pub-task-list">
            {tasks.map((task) => {
              const spec = platformNameMap.get(task.platformId);
              const isRunning = busyAction === `run:${task.id}`;
              return (
                <article key={task.id} className="pub-task-item">
                  <div className="pub-task-main">
                    <div className="pub-task-title-row">
                      <span
                        className="pub-platform-pill"
                        style={{ backgroundColor: spec?.accentColor ?? "#334155" }}
                      >
                        {spec?.shortLabel ?? task.platformId}
                      </span>
                      <strong>{task.title || task.shortTitle || task.media[0]?.name || t("未命名发布")}</strong>
                      <span className={`pub-status-badge is-${task.status}`}>
                        {t(STATUS_LABELS[task.status])}
                      </span>
                    </div>
                    <div className="pub-task-meta">
                      <span>
                        {task.mode === "video" ? t("短视频") : t("图文笔记")} · {task.media.length}{" "}
                        {t("个文件")}
                      </span>
                      {task.tags.length > 0 && (
                        <span>{task.tags.map((tag) => `#${tag}`).join(" ")}</span>
                      )}
                      {task.collectionHint && (
                        <span>
                          {t("合集")}：{task.collectionHint}
                        </span>
                      )}
                    </div>
                    {task.lastMessage && <p className="pub-task-message">{task.lastMessage}</p>}
                  </div>

                  <div className="pub-task-actions">
                    <button
                      type="button"
                      className="pub-btn-sm is-primary"
                      disabled={Boolean(busyAction) || !canExecutePublish}
                      onClick={() => void handleRunTask(task.id)}
                    >
                      {isRunning
                        ? t("执行中…")
                        : task.status === "draft"
                          ? t("执行")
                          : t("重新执行")}
                    </button>
                    <button
                      type="button"
                      className="pub-btn-link-danger"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleDeleteTask(task.id)}
                    >
                      {t("删除")}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {studioOpen && (
        <CardStudioModal
          topicId={topicId}
          topicTitle={topicTitle}
          imageAssets={imageAssets}
          agents={availableAgents}
          onClose={() => setStudioOpen(false)}
          onExported={handleStudioExported}
        />
      )}
    </div>
  );
}
