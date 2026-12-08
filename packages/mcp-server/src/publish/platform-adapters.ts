/**
 * @input  依赖：PersistentBrowserDriver、PublishPlatformSpec 与待发布稿件（本机视频/图片绝对路径 + 标题/描述/短标题/#话题）
 * @output 导出：PlatformPublishPayload、PlatformPublishExecution、executePlatformPublish
 * @pos    5 大创作者平台（微信视频号 / 小红书 / 抖音 / B站 / 快手）的真实页面上传与填表适配器；
 *         未登录时自动提示扫码登录；绝不绕过验证码/风控弹窗；默认填好后停在发布页供用户一眼确认
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { CdpPageClient, PersistentBrowserDriver } from "./browser-driver.js";
import { getPublishPlatform, type PublishContentMode, type PublishPlatformId, type PublishSubmitMode } from "./publish-catalog.js";

export interface PlatformPublishPayload {
  platformId: PublishPlatformId;
  mode: PublishContentMode;
  submitMode: PublishSubmitMode;
  /** 本机已校验存在的视频或组图绝对路径（1 条视频或多张图文）。 */
  mediaPaths: readonly string[];
  /** 可选视频封面图绝对路径。 */
  coverPath?: string;
  title: string;
  shortTitle?: string;
  description: string;
  tags: readonly string[];
  collectionHint?: string;
}

export interface PlatformPublishExecution {
  status: "needs_login" | "ready_to_publish" | "draft_saved" | "failed";
  url: string;
  uploadedFiles: number;
  filledFields: string[];
  message: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function composeDescriptionWithTags(description: string, tags: readonly string[], maxChars: number): string {
  const cleanTags = tags
    .map((tag) => tag.trim().replace(/^#+/u, ""))
    .filter(Boolean)
    .map((tag) => `#${tag}`);
  const base = description.trim();
  const suffix = cleanTags.length > 0 ? `\n\n${cleanTags.join(" ")}` : "";
  const combined = `${base}${suffix}`.trim();
  return combined.length > maxChars ? combined.slice(0, maxChars) : combined;
}

interface PlatformFieldSelectors {
  fileHint: readonly string[];
  titleSelectors: readonly string[];
  shortTitleSelectors?: readonly string[];
  descriptionSelectors: readonly string[];
  draftButtonLabels: readonly string[];
}

const PLATFORM_SELECTORS: Record<PublishPlatformId, PlatformFieldSelectors> = {
  "weixin-channels": {
    fileHint: ["video", "image"],
    titleSelectors: [],
    shortTitleSelectors: [
      "input[placeholder*='短标题']",
      "input[placeholder*='6-16']",
      "input[placeholder*='获得更多流量']",
    ],
    descriptionSelectors: [
      "[data-placeholder*='添加描述']",
      ".input-editor[contenteditable='true']",
      "[contenteditable='true'][placeholder*='描述']",
      "textarea[placeholder*='描述']",
      "[contenteditable='true']",
    ],
    draftButtonLabels: ["保存草稿"],
  },
  xiaohongshu: {
    fileHint: ["image", "video", "upload-input"],
    titleSelectors: [
      "input[placeholder*='填写标题']",
      "input[placeholder*='标题']",
      "input.d-text",
    ],
    descriptionSelectors: [
      "#post-textarea",
      "[data-placeholder*='正文']",
      ".ql-editor[contenteditable='true']",
      "[contenteditable='true']",
      "textarea[placeholder*='正文']",
    ],
    draftButtonLabels: ["暂存离开", "存草稿"],
  },
  douyin: {
    fileHint: ["video", "image"],
    titleSelectors: [
      "input[placeholder*='作品标题']",
      "input[placeholder*='填写作品标题']",
      "input[placeholder*='标题']",
    ],
    descriptionSelectors: [
      "[data-placeholder*='作品简介']",
      "[data-placeholder*='添加作品简介']",
      ".zone-container[contenteditable='true']",
      "[contenteditable='true']",
      "textarea",
    ],
    draftButtonLabels: ["存草稿", "保存草稿"],
  },
  bilibili: {
    fileHint: ["video"],
    titleSelectors: [
      "input[placeholder*='请输入稿件标题']",
      "input[placeholder*='标题']",
    ],
    descriptionSelectors: [
      "textarea[placeholder*='简介']",
      ".ql-editor[contenteditable='true']",
      "[contenteditable='true']",
    ],
    draftButtonLabels: ["存草稿", "保存草稿"],
  },
  kuaishou: {
    fileHint: ["video", "image"],
    titleSelectors: [
      "input[placeholder*='标题']",
    ],
    descriptionSelectors: [
      "[placeholder*='作品描述']",
      "[data-placeholder*='描述']",
      "[contenteditable='true']",
      "textarea",
    ],
    draftButtonLabels: ["存草稿", "保存草稿"],
  },
};

async function waitForFileInputAndUpload(
  page: CdpPageClient,
  hints: readonly string[],
  files: readonly string[],
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page.setFilesBySelectors(hints, files).catch(() => false);
    if (ok) return true;
    await sleep(500);
  }
  return false;
}

export async function executePlatformPublish(
  driver: PersistentBrowserDriver,
  payload: PlatformPublishPayload,
): Promise<PlatformPublishExecution> {
  const spec = getPublishPlatform(payload.platformId);
  const targetUrl = payload.mode === "image-note" && spec.imagePublishUrl
    ? spec.imagePublishUrl
    : spec.videoPublishUrl;

  const page = await driver.openPageForAutomation(payload.platformId, targetUrl);
  try {
    await page.enableDomains();
    await page.bringToFront();
    const initialUrl = await page.currentUrl();
    if (!initialUrl.startsWith(targetUrl.split("?")[0]!)) {
      await page.navigate(targetUrl);
    } else {
      await page.waitForLoad(6_000);
    }
    await sleep(1200);

    const landedUrl = await page.currentUrl();
    const looksLikeLogin = spec.loginUrlHints.some((hint) => landedUrl.toLowerCase().includes(hint.toLowerCase()));
    if (looksLikeLogin) {
      return {
        status: "needs_login",
        url: landedUrl,
        uploadedFiles: 0,
        filledFields: [],
        message: `${spec.name} 当前未登录，请在已打开的 Chrome 窗口中扫码登录，登录完成后再点一次「执行」。`,
      };
    }

    const selectors = PLATFORM_SELECTORS[payload.platformId];
    const fileHintOrder = payload.mode === "video"
      ? ["video", ...selectors.fileHint]
      : ["image", ...selectors.fileHint];

    const uploaded = await waitForFileInputAndUpload(page, fileHintOrder, payload.mediaPaths, 10_000);
    const uploadedFiles = uploaded ? payload.mediaPaths.length : 0;

    // 文件注入后等待创作者页切换到编辑表单（视频号/小红书/抖音会在选文件后展开标题和描述输入框）。
    await sleep(uploaded ? 2600 : 800);

    const filledFields: string[] = [];
    const maxDesc = spec.limits.descriptionMaxChars;
    const descWithTags = composeDescriptionWithTags(payload.description, payload.tags, maxDesc);

    // 等待编辑表单出现（最多重试 8 秒）
    const fillDeadline = Date.now() + 8_000;
    let triedTitle = false;
    let triedShortTitle = false;
    let triedDesc = false;

    while (Date.now() < fillDeadline) {
      if (!triedTitle && selectors.titleSelectors.length > 0 && payload.title.trim()) {
        const trimmedTitle = spec.limits.titleMaxChars
          ? payload.title.trim().slice(0, spec.limits.titleMaxChars)
          : payload.title.trim();
        if (await page.fillText(selectors.titleSelectors, trimmedTitle)) {
          filledFields.push("标题");
          triedTitle = true;
        }
      } else {
        triedTitle = true;
      }

      if (!triedShortTitle && selectors.shortTitleSelectors?.length && payload.shortTitle?.trim()) {
        const trimmedShort = spec.limits.shortTitleMaxChars
          ? payload.shortTitle.trim().slice(0, spec.limits.shortTitleMaxChars)
          : payload.shortTitle.trim();
        if (await page.fillText(selectors.shortTitleSelectors, trimmedShort)) {
          filledFields.push("短标题");
          triedShortTitle = true;
        }
      } else {
        triedShortTitle = true;
      }

      if (!triedDesc && descWithTags) {
        if (await page.fillText(selectors.descriptionSelectors, descWithTags)) {
          filledFields.push("描述与话题");
          triedDesc = true;
        }
      } else {
        triedDesc = true;
      }

      if (triedTitle && triedShortTitle && triedDesc) break;
      await sleep(700);
    }

    if (payload.submitMode === "save_draft" && uploaded && filledFields.length > 0) {
      await sleep(800);
      const saved = await page.clickButtonByLabels(selectors.draftButtonLabels);
      if (saved) {
        return {
          status: "draft_saved",
          url: await page.currentUrl(),
          uploadedFiles,
          filledFields,
          message: `已在 ${spec.name} 上传 ${String(uploadedFiles)} 个素材、填入（${filledFields.join(" / ")}）并点击保存草稿。`,
        };
      }
    }

    const summaryParts: string[] = [];
    if (uploadedFiles > 0) summaryParts.push(`已上传 ${String(uploadedFiles)} 个素材`);
    else summaryParts.push("未自动定位到上传控件（请直接在打开的窗口中拖入素材）");
    if (filledFields.length > 0) summaryParts.push(`已自动填入：${filledFields.join("、")}`);
    if (payload.collectionHint?.trim()) summaryParts.push(`建议合集/备注：${payload.collectionHint.trim()}`);

    return {
      status: "ready_to_publish",
      url: await page.currentUrl(),
      uploadedFiles,
      filledFields,
      message: `${spec.name} ${summaryParts.join("；")}。已在浏览器窗口中停在发表前，请核对封面/合集后点击发表。`,
    };
  } finally {
    // 只断开 CDP 调试会话，保留 Chrome 窗口供用户核对发布或扫码登录！
    page.close();
  }
}
