/**
 * @input  依赖：无（静态平台配置单一真源）
 * @output 导出：PublishPlatformId、PublishContentMode、PublishPlatformSpec、PUBLISH_PLATFORMS、getPublishPlatform
 * @pos    多平台内容分发（微信视频号 / 小红书 / 抖音 / B站 / 快手）的创作者入口、支持形态与字段上限配置
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

export const PUBLISH_PLATFORM_IDS = [
  "weixin-channels",
  "xiaohongshu",
  "douyin",
  "bilibili",
  "kuaishou",
] as const;

export type PublishPlatformId = (typeof PUBLISH_PLATFORM_IDS)[number];

export type PublishContentMode = "video" | "image-note";

export type PublishSubmitMode = "review_in_browser" | "save_draft";

export interface PublishPlatformSpec {
  id: PublishPlatformId;
  name: string;
  shortLabel: string;
  accentColor: string;
  loginUrl: string;
  videoPublishUrl: string;
  imagePublishUrl?: string;
  supportedModes: readonly PublishContentMode[];
  /** 平台文案字数参考上限，供 AI 生成与前端计数提示使用。 */
  limits: {
    titleMaxChars?: number;
    shortTitleMaxChars?: number;
    descriptionMaxChars: number;
    maxTags: number;
  };
  /** 平台登录页 URL 特征片段：用于识别当前持久 Profile 是否需要重新扫码登录。 */
  loginUrlHints: readonly string[];
  notes: string;
}

export const PUBLISH_PLATFORMS: readonly PublishPlatformSpec[] = [
  {
    id: "weixin-channels",
    name: "微信视频号",
    shortLabel: "视频号",
    accentColor: "#fa9d3b",
    loginUrl: "https://channels.weixin.qq.com/login.html",
    videoPublishUrl: "https://channels.weixin.qq.com/platform/post/create",
    imagePublishUrl: "https://channels.weixin.qq.com/platform/post/finderNewLifeCreate",
    supportedModes: ["video", "image-note"],
    limits: {
      shortTitleMaxChars: 16,
      descriptionMaxChars: 1000,
      maxTags: 8,
    },
    loginUrlHints: ["/login", "login.html"],
    notes: "支持自动上传视频/图文、填充视频描述、#话题与 6–16 字短标题；合集与链接可在浏览器中确认。",
  },
  {
    id: "xiaohongshu",
    name: "小红书",
    shortLabel: "小红书",
    accentColor: "#ff2442",
    loginUrl: "https://creator.xiaohongshu.com/login",
    videoPublishUrl: "https://creator.xiaohongshu.com/publish/publish?from=menu&target=video",
    imagePublishUrl: "https://creator.xiaohongshu.com/publish/publish?from=menu&target=image",
    supportedModes: ["image-note", "video"],
    limits: {
      titleMaxChars: 20,
      descriptionMaxChars: 1000,
      maxTags: 10,
    },
    loginUrlHints: ["/login"],
    notes: "支持多图组图（3:4 卡片一键上传）与短视频，自动填入 20 字内标题、正文与 #话题。",
  },
  {
    id: "douyin",
    name: "抖音",
    shortLabel: "抖音",
    accentColor: "#111827",
    loginUrl: "https://creator.douyin.com/",
    videoPublishUrl: "https://creator.douyin.com/creator-micro/content/upload",
    imagePublishUrl: "https://creator.douyin.com/creator-micro/content/upload?default-tab=3",
    supportedModes: ["video", "image-note"],
    limits: {
      titleMaxChars: 30,
      descriptionMaxChars: 1000,
      maxTags: 5,
    },
    loginUrlHints: ["/login", "passport.douyin"],
    notes: "支持视频与图文上传，自动填入作品标题、简介与 #话题。",
  },
  {
    id: "bilibili",
    name: "B站",
    shortLabel: "B站",
    accentColor: "#00aeec",
    loginUrl: "https://passport.bilibili.com/login",
    videoPublishUrl: "https://member.bilibili.com/platform/upload/video/frame",
    supportedModes: ["video"],
    limits: {
      titleMaxChars: 80,
      descriptionMaxChars: 2000,
      maxTags: 10,
    },
    loginUrlHints: ["passport.bilibili.com", "/login"],
    notes: "支持视频自动上传、填充标题与简介；分区与自制声明在浏览器中确认。",
  },
  {
    id: "kuaishou",
    name: "快手",
    shortLabel: "快手",
    accentColor: "#ff4906",
    loginUrl: "https://passport.kuaishou.com/pc/account/login/",
    videoPublishUrl: "https://cp.kuaishou.com/article/publish/video",
    imagePublishUrl: "https://cp.kuaishou.com/article/publish/pic",
    supportedModes: ["video", "image-note"],
    limits: {
      titleMaxChars: 30,
      descriptionMaxChars: 500,
      maxTags: 5,
    },
    loginUrlHints: ["passport.kuaishou.com", "/login"],
    notes: "支持视频与图文上传，自动填充作品描述与 #话题。",
  },
];

export function getPublishPlatform(id: PublishPlatformId): PublishPlatformSpec {
  const found = PUBLISH_PLATFORMS.find((item) => item.id === id);
  if (!found) {
    throw new Error(`未知发布平台：${id}`);
  }
  return found;
}
