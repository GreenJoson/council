/**
 * @input  依赖：无（小红书封面与组图工坊画幅、12 套主题配色、6 种封面版式与 4 类爆款场景预设单一真源）
 * @output 导出：CardAspectId、CardThemeId、CardThemeCategory、CoverLayoutId、CardScenePresetId、
 *         CARD_ASPECTS、CARD_THEMES、CARD_THEME_CATEGORIES、COVER_LAYOUTS、CARD_SCENE_PRESETS
 * @pos    小红书封面工坊视觉配置中心（覆盖女生可爱、治愈/炫酷游戏、APP 新品发布、AI 干货与经典杂志质感）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

export type CardAspectId = "3:4" | "4:5" | "1:1" | "16:9";

export type CardThemeCategory = "all" | "cute" | "game" | "product-ai" | "editorial";

export type CardThemeId =
  | "cream-cute"
  | "peach-gloss"
  | "matcha-cozy"
  | "cozy-game"
  | "cyber-game"
  | "app-launch"
  | "ai-spark"
  | "magazine"
  | "cinema"
  | "minimal"
  | "paper"
  | "aurora";

export type CoverLayoutId =
  | "cute-sticker"
  | "game-poster"
  | "app-card"
  | "big-number"
  | "collage"
  | "editorial";

export type CardScenePresetId = "cute-girl" | "game-showcase" | "app-release" | "ai-guide";

export interface CardAspectSpec {
  id: CardAspectId;
  label: string;
  sublabel: string;
  width: number;
  height: number;
}

export interface CardThemeSpec {
  id: CardThemeId;
  category: Exclude<CardThemeCategory, "all">;
  label: string;
  desc: string;
  swatch: string;
  bg: string;
  bgSecondary: string;
  cardBg: string;
  ink: string;
  muted: string;
  accent: string;
  accentSoft: string;
  border: string;
  isDark?: boolean;
  pattern?: "dots" | "grid" | "sparkles" | "cyber" | "aurora" | "paper" | "glow";
}

export interface CoverLayoutSpec {
  id: CoverLayoutId;
  label: string;
  desc: string;
}

export interface CardScenePreset {
  id: CardScenePresetId;
  label: string;
  badge: string;
  themeId: CardThemeId;
  coverLayout: CoverLayoutId;
  defaultAngle: string;
  sampleKicker: string;
  sampleBigNumber: string;
}

export const CARD_ASPECTS: readonly CardAspectSpec[] = [
  { id: "3:4", label: "3:4", sublabel: "小红书", width: 1080, height: 1440 },
  { id: "4:5", label: "4:5", sublabel: "竖版图文", width: 1080, height: 1350 },
  { id: "1:1", label: "1:1", sublabel: "方形卡片", width: 1080, height: 1080 },
  { id: "16:9", label: "16:9", sublabel: "横屏封面", width: 1920, height: 1080 },
];

export const CARD_THEME_CATEGORIES: readonly { id: CardThemeCategory; label: string }[] = [
  { id: "all", label: "全部风格" },
  { id: "cute", label: "女生可爱" },
  { id: "game", label: "游戏风格" },
  { id: "product-ai", label: "APP / AI" },
  { id: "editorial", label: "杂志质感" },
];

export const CARD_THEMES: readonly CardThemeSpec[] = [
  // —— 女生 / 可爱风格 ——
  {
    id: "cream-cute",
    category: "cute",
    label: "奶油少女",
    desc: "奶酪粉黄 · 软萌高点击",
    swatch: "linear-gradient(135deg, #fff1f5 0%, #fef3c7 55%, #fb7185 100%)",
    bg: "#fff0f5",
    bgSecondary: "#fef6e4",
    cardBg: "#fffdf9",
    ink: "#432833",
    muted: "#8c6574",
    accent: "#f43f5e",
    accentSoft: "rgba(244, 63, 94, 0.12)",
    border: "rgba(244, 63, 94, 0.22)",
    pattern: "sparkles",
  },
  {
    id: "peach-gloss",
    category: "cute",
    label: "水蜜桃甜心",
    desc: "清甜果冻 · 柔光少女感",
    swatch: "linear-gradient(135deg, #ffe4e6 0%, #fed7aa 58%, #f97316 100%)",
    bg: "#ffe8ec",
    bgSecondary: "#ffedd5",
    cardBg: "rgba(255, 255, 255, 0.88)",
    ink: "#4a251c",
    muted: "#9a6255",
    accent: "#fb7185",
    accentSoft: "rgba(251, 113, 133, 0.16)",
    border: "rgba(251, 113, 133, 0.25)",
    pattern: "dots",
  },
  {
    id: "matcha-cozy",
    category: "cute",
    label: "治愈手帐",
    desc: "抹茶奶油 · 日系方格纸",
    swatch: "linear-gradient(135deg, #f0fdf4 0%, #fef9c3 60%, #65a30d 100%)",
    bg: "#f3f7ec",
    bgSecondary: "#f9f5e3",
    cardBg: "#fffef8",
    ink: "#2c3626",
    muted: "#65725c",
    accent: "#4d7c0f",
    accentSoft: "rgba(77, 124, 15, 0.12)",
    border: "rgba(77, 124, 15, 0.20)",
    pattern: "grid",
  },
  // —— 游戏风格 ——
  {
    id: "cozy-game",
    category: "game",
    label: "治愈手游",
    desc: "暖杏手作 · 休闲解压安利",
    swatch: "linear-gradient(135deg, #fef3c7 0%, #fde68a 52%, #ea580c 100%)",
    bg: "#fdf2dc",
    bgSecondary: "#fae3be",
    cardBg: "#fffbf2",
    ink: "#3b2313",
    muted: "#85583a",
    accent: "#ea580c",
    accentSoft: "rgba(234, 88, 12, 0.14)",
    border: "rgba(234, 88, 12, 0.24)",
    pattern: "dots",
  },
  {
    id: "cyber-game",
    category: "game",
    label: "炫酷电竞",
    desc: "暗夜霓虹 · 硬核游戏大片",
    swatch: "linear-gradient(135deg, #0f0728 0%, #311068 55%, #ec4899 100%)",
    bg: "#0e0820",
    bgSecondary: "#1c103b",
    cardBg: "rgba(18, 13, 38, 0.86)",
    ink: "#f8fafc",
    muted: "#a5b4fc",
    accent: "#f43f5e",
    accentSoft: "rgba(244, 63, 94, 0.20)",
    border: "rgba(56, 189, 248, 0.36)",
    isDark: true,
    pattern: "cyber",
  },
  // —— APP 产品发布 & AI 干货 ——
  {
    id: "app-launch",
    category: "product-ai",
    label: "APP 新品发布",
    desc: "旗舰冷白 · 发布会级质感",
    swatch: "linear-gradient(135deg, #f8fafc 0%, #dbeafe 55%, #2563eb 100%)",
    bg: "#f1f5ff",
    bgSecondary: "#e0ecff",
    cardBg: "#ffffff",
    ink: "#0f172a",
    muted: "#475569",
    accent: "#2563eb",
    accentSoft: "rgba(37, 99, 235, 0.11)",
    border: "rgba(37, 99, 235, 0.18)",
    pattern: "glow",
  },
  {
    id: "ai-spark",
    category: "product-ai",
    label: "AI 前沿干货",
    desc: "极光紫蓝 · 科技效率感",
    swatch: "linear-gradient(135deg, #0b1120 0%, #1e1b4b 55%, #38bdf8 100%)",
    bg: "#090f1f",
    bgSecondary: "#17183b",
    cardBg: "rgba(255, 255, 255, 0.06)",
    ink: "#f8fafc",
    muted: "#94a3b8",
    accent: "#38bdf8",
    accentSoft: "rgba(56, 189, 248, 0.18)",
    border: "rgba(129, 140, 248, 0.30)",
    isDark: true,
    pattern: "grid",
  },
  // —— 杂志 / 美学质感 ——
  {
    id: "aurora",
    category: "editorial",
    label: "弥散流光",
    desc: "柔雾紫粉 · 轻盈高级感",
    swatch: "linear-gradient(135deg, #f3e8ff 0%, #dbeafe 50%, #fce7f3 100%)",
    bg: "#f5f0ff",
    bgSecondary: "#e0f2fe",
    cardBg: "rgba(255, 255, 255, 0.86)",
    ink: "#1e1b4b",
    muted: "#5b5882",
    accent: "#7c3aed",
    accentSoft: "rgba(124, 58, 237, 0.12)",
    border: "rgba(124, 58, 237, 0.16)",
    pattern: "aurora",
  },
  {
    id: "magazine",
    category: "editorial",
    label: "品牌杂志",
    desc: "暖白刊物 · 珊瑚红点缀",
    swatch: "linear-gradient(135deg, #fbf8f3 0%, #f5ece0 55%, #e5484d 100%)",
    bg: "#f8f4ec",
    bgSecondary: "#efe6d8",
    cardBg: "#fffdf9",
    ink: "#1c1917",
    muted: "#6b6259",
    accent: "#e5484d",
    accentSoft: "rgba(229, 72, 77, 0.11)",
    border: "rgba(28, 25, 23, 0.12)",
  },
  {
    id: "paper",
    category: "editorial",
    label: "书摘纸感",
    desc: "文艺票根 · 温暖墨绿",
    swatch: "linear-gradient(135deg, #f6f1e3 0%, #e7dec8 70%, #2f6f4e 100%)",
    bg: "#efe8d6",
    bgSecondary: "#e4d9be",
    cardBg: "#fcf9f0",
    ink: "#23201a",
    muted: "#6f6759",
    accent: "#2f6f4e",
    accentSoft: "rgba(47, 111, 78, 0.12)",
    border: "rgba(35, 32, 26, 0.14)",
    pattern: "paper",
  },
  {
    id: "minimal",
    category: "editorial",
    label: "极简留白",
    desc: "美术馆画廊 · 精致克制",
    swatch: "linear-gradient(135deg, #ffffff 0%, #f1f5f9 75%, #0f172a 100%)",
    bg: "#f4f5f7",
    bgSecondary: "#e9ecf1",
    cardBg: "#ffffff",
    ink: "#0f172a",
    muted: "#64748b",
    accent: "#2563eb",
    accentSoft: "rgba(37, 99, 235, 0.09)",
    border: "rgba(15, 23, 42, 0.10)",
  },
  {
    id: "cinema",
    category: "editorial",
    label: "黑底电影感",
    desc: "暗调胶片 · 琥珀流金",
    swatch: "linear-gradient(135deg, #0c1018 0%, #1c2433 65%, #f59e0b 100%)",
    bg: "#0c1017",
    bgSecondary: "#161e2e",
    cardBg: "rgba(255, 255, 255, 0.05)",
    ink: "#f8fafc",
    muted: "#94a3b8",
    accent: "#f59e0b",
    accentSoft: "rgba(245, 158, 11, 0.16)",
    border: "rgba(248, 250, 252, 0.14)",
    isDark: true,
    pattern: "glow",
  },
];

export const COVER_LAYOUTS: readonly CoverLayoutSpec[] = [
  { id: "cute-sticker", label: "少女手帐贴纸", desc: "拍立得相框 + 软萌贴纸大字" },
  { id: "game-poster", label: "游戏安利海报", desc: "全幅实机主图 + 评分角标" },
  { id: "app-card", label: "APP 新品发布", desc: "上新徽标 + 悬浮界面预览卡" },
  { id: "big-number", label: "大数字爆款", desc: "醒目超大数字 + 干货大标题" },
  { id: "collage", label: "图格杂志", desc: "多张实拍/素材图拼贴 + 刊头" },
  { id: "editorial", label: "刊头社论", desc: "主视觉横幅 + 杂志感大字排版" },
];

export const CARD_SCENE_PRESETS: readonly CardScenePreset[] = [
  {
    id: "cute-girl",
    label: "女生可爱种草",
    badge: "🎀 热门",
    themeId: "cream-cute",
    coverLayout: "cute-sticker",
    defaultAngle: "面向小红书女生用户，语气软萌真诚、有治愈感和分享欲，标题带情绪钩子与高收藏价值",
    sampleKicker: "宝藏分享 · 少女心爆棚",
    sampleBigNumber: "TOP 1",
  },
  {
    id: "game-showcase",
    label: "游戏安利实机",
    badge: "🎮 游戏",
    themeId: "cozy-game",
    coverLayout: "game-poster",
    defaultAngle: "小红书游戏种草安利口吻，突出实机画面解压感、上手爽点与真实试玩体验，适合爱玩休闲/治愈游戏的女生",
    sampleKicker: "实机安利 · 根本停不下来",
    sampleBigNumber: "9.8★",
  },
  {
    id: "app-release",
    label: "APP / 产品上新",
    badge: "📱 发布",
    themeId: "app-launch",
    coverLayout: "app-card",
    defaultAngle: "新品 APP / 软件正式发布口吻，一眼讲清解决什么痛点、核心亮点功能与上手体验，清爽克制不夸张",
    sampleKicker: "NEW RELEASE · 正式上新",
    sampleBigNumber: "v1.0",
  },
  {
    id: "ai-guide",
    label: "AI 工具与干货",
    badge: "✨ AI",
    themeId: "ai-spark",
    coverLayout: "big-number",
    defaultAngle: "小红书 AI 工具与效率干货口吻，把复杂玩法拆解成 3 步立刻抄作业的实用攻略，适合收藏转发",
    sampleKicker: "AI 提效攻略 · 直接抄作业",
    sampleBigNumber: "3步",
  },
];
