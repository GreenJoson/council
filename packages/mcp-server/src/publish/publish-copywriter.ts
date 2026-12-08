/**
 * @input  依赖：CouncilDatabase、PromptEnhancerAgentPort 与 publish-catalog
 * @output 导出：GeneratedPlatformCopy、GeneratedCardSlide、GeneratedCardDeck、PublishCopyResult、generatePublishCopyAndDeck
 * @pos    结合议题讨论上下文与选中素材名，通过 Council Agent（或内置结构化专家模板兜底）一键生成各平台适配文案与小红书爆款封面/卡片组图内容
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CouncilTopicContext } from "council-orchestrator";
import type { CouncilDatabase } from "../database.js";
import type { PromptEnhancerAgentPort } from "../media/prompt-enhancer.js";
import {
  getPublishPlatform,
  type PublishContentMode,
  type PublishPlatformId,
} from "./publish-catalog.js";

const COPY_FENCE = "council-publish-copy";

export interface GeneratedPlatformCopy {
  platformId: PublishPlatformId;
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
}

export interface GeneratedCardSlide {
  kind: "cover" | "content" | "ending";
  kicker: string;
  bigNumber?: string;
  title: string;
  subtitle?: string;
  bullets: string[];
  highlight?: string;
  footer: string;
}

export interface GeneratedCardDeck {
  brandName: string;
  noteTitle: string;
  noteBody: string;
  tags: string[];
  slides: GeneratedCardSlide[];
}

export interface PublishCopyResult {
  source: "agent" | "template";
  agentId?: string;
  copies: Record<string, GeneratedPlatformCopy>;
  cardDeck?: GeneratedCardDeck;
}

export interface GeneratePublishCopyInput {
  topicId: string;
  platforms: readonly PublishPlatformId[];
  mode: PublishContentMode;
  mediaNames: readonly string[];
  angle?: string;
  includeCardDeck?: boolean;
  agentId?: string;
}

function cleanSnippet(text: string, maxChars: number): string {
  return text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[#>*`]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxChars);
}

function extractKeywords(title: string, question: string, mediaNames: readonly string[]): string[] {
  const source = `${title} ${question} ${mediaNames.join(" ")}`;
  const candidates: string[] = [];
  const zhTokens = source.match(/[\u4e00-\u9fa5]{2,6}/gu) ?? [];
  const stop = new Set(["这个", "可以", "我们", "一个", "以及", "进行", "制作", "发布", "上传", "议题", "视频", "图文", "宣传"]);
  for (const token of zhTokens) {
    if (!stop.has(token) && !candidates.includes(token)) {
      candidates.push(token);
    }
    if (candidates.length >= 6) break;
  }
  if (candidates.length < 3) {
    candidates.push("精选分享", "实操记录", "干货推荐");
  }
  return candidates.slice(0, 6);
}

function buildFallbackResult(
  topicTitle: string,
  topicQuestion: string,
  highlights: readonly string[],
  input: GeneratePublishCopyInput,
): PublishCopyResult {
  const baseTitle = cleanSnippet(topicTitle, 28) || "新品实战分享";
  const angleText = input.angle?.trim() || cleanSnippet(topicQuestion, 80) || baseTitle;
  const mediaHint = input.mediaNames.length > 0
    ? cleanSnippet(input.mediaNames[0]!.replace(/\.[^.]+$/u, ""), 28)
    : "";
  const keywords = extractKeywords(topicTitle, topicQuestion, input.mediaNames);
  const bulletLines = highlights.length > 0
    ? highlights.slice(0, 3)
    : [
        `核心亮点：${angleText}`,
        mediaHint ? `本期聚焦：${mediaHint}` : "从零拆解真实制作思路与关键细节",
        "欢迎在评论区聊聊你最想看哪一部分，后续持续更新",
      ];

  const copies: Record<string, GeneratedPlatformCopy> = {};
  for (const platformId of input.platforms) {
    const spec = getPublishPlatform(platformId);
    const titleMax = spec.limits.titleMaxChars ?? 20;
    const rawTitle = mediaHint ? `${mediaHint}｜${baseTitle}` : baseTitle;
    const title = rawTitle.slice(0, titleMax);
    const shortTitle = spec.limits.shortTitleMaxChars
      ? (mediaHint || baseTitle).slice(0, spec.limits.shortTitleMaxChars)
      : undefined;

    const intro = platformId === "xiaohongshu"
      ? `整理了这组关于「${baseTitle}」的干货卡片，直接收藏慢慢看👇`
      : platformId === "weixin-channels"
        ? `${mediaHint ? `${mediaHint}：` : ""}${angleText}`
        : `${baseTitle}——${angleText}`;

    const description = [
      intro,
      "",
      ...bulletLines.map((line, idx) => `${String(idx + 1)}. ${line}`),
      "",
      "觉得有帮助的话点赞收藏，评论区告诉我你想看什么！",
    ].join("\n").slice(0, spec.limits.descriptionMaxChars);

    copies[platformId] = {
      platformId,
      title,
      ...(shortTitle ? { shortTitle } : {}),
      description,
      tags: keywords.slice(0, spec.limits.maxTags),
      ...(platformId === "weixin-channels" ? { collectionHint: baseTitle.slice(0, 14) } : {}),
    };
  }

  let cardDeck: GeneratedCardDeck | undefined;
  if (input.includeCardDeck) {
    const brandName = keywords[0] ?? "精选创作";
    const coverHeadline = (mediaHint || baseTitle).slice(0, 16);
    cardDeck = {
      brandName,
      noteTitle: `${coverHeadline}｜值得收藏的实战笔记`.slice(0, 20),
      noteBody: [
        `把「${baseTitle}」里最精华的要点整理成了这套卡片，划到最后直接拿去用！`,
        "",
        ...bulletLines.map((line) => `• ${line}`),
        "",
        "喜欢这类干货可以点个收藏，评论区交流你的想法～",
      ].join("\n"),
      tags: keywords.slice(0, 6),
      slides: [
        {
          kind: "cover",
          kicker: `${brandName} · 专题推荐`,
          bigNumber: "01",
          title: coverHeadline,
          subtitle: angleText.slice(0, 46),
          bullets: [keywords[0] ?? "核心看点", keywords[1] ?? "真实体验", keywords[2] ?? "一图看懂"],
          footer: `${brandName} · 滑动看完整拆解`,
        },
        {
          kind: "content",
          kicker: "PART 01 · 核心看点",
          title: "为什么值得一看？",
          bullets: [
            bulletLines[0] ?? angleText,
            "节奏利落，前 3 秒就能抓住核心爽点",
            "实机画面直出，不玩虚的",
          ],
          highlight: "先抓住最直观的画面冲击，再自然带出核心卖点。",
          footer: brandName,
        },
        {
          kind: "content",
          kicker: "PART 02 · 关键细节",
          title: "拆解 3 个打磨重点",
          bullets: [
            bulletLines[1] ?? "镜头聚焦最有记忆点的瞬间",
            "声音与画面节奏严格卡点，提升完播率",
            "文案短平快，手机竖屏一眼扫完",
          ],
          highlight: "好内容不是堆料，而是把一个亮点讲透。",
          footer: brandName,
        },
        {
          kind: "ending",
          kicker: "SUMMARY · 总结",
          title: "收藏这篇，下次直接参考",
          bullets: [
            bulletLines[2] ?? "欢迎在评论区留言你最感兴趣的部分",
            "点赞 + 收藏，不错过后续持续更新",
          ],
          highlight: "关注我们，持续分享更多幕后与干货",
          footer: `${brandName} · END`,
        },
      ],
    };
  }

  return {
    source: "template",
    copies,
    ...(cardDeck ? { cardDeck } : {}),
  };
}

function buildAgentInstruction(
  topicTitle: string,
  topicQuestion: string,
  recentDigest: string,
  input: GeneratePublishCopyInput,
): string {
  const platformLines = input.platforms.map((id) => {
    const spec = getPublishPlatform(id);
    return `- ${id}（${spec.name}）：标题上限 ${spec.limits.titleMaxChars ?? "无独立标题"} 字${spec.limits.shortTitleMaxChars ? `，短标题上限 ${spec.limits.shortTitleMaxChars} 字` : ""}，描述上限 ${spec.limits.descriptionMaxChars} 字，最多 ${spec.limits.maxTags} 个话题标签。`;
  });

  return [
    "COUNCIL_PUBLISH_COPY_GENERATE",
    "你是一位精通中国主流短视频与图文平台（微信视频号、小红书、抖音、B站、快手）的新媒体内容增长主编。",
    "请结合下方议题讨论上下文与本次选中的素材文件名，为指定平台生成可直接发布的高转化原生文案。",
    "",
    "# 严格规则",
    "1. 直接基于下方背景一次性回复，严禁调用任何工具、命令或读取项目文件，禁止输出本地路径、隐私或凭据。",
    "2. 严格遵守每个平台的字数上限和社区语感（视频号偏真实共鸣+6–16字短标题，小红书标题20字内强情绪/干货+清晰分段，抖音前两句有钩子，B站信息密度高，快手口语直接）。",
    "3. 标签（tags）不要带 # 号，每个标签 2–8 个字。",
    `4. 回复末尾输出且只输出一个 \`\`\`${COPY_FENCE} 围栏，内部是严格合法的 JSON：`,
    "{",
    '  "copies": {',
    '    "<platformId>": {',
    '      "title": "平台标题",',
    '      "shortTitle": "仅视频号需要的6-16字短标题（可选）",',
    '      "description": "正文/视频描述（不含 #标签，由系统自动拼在末尾）",',
    '      "tags": ["话题1", "话题2", "话题3"],',
    '      "collectionHint": "推荐合集名（可选）"',
    "    }",
    "  }" + (input.includeCardDeck
      ? `,
  "cardDeck": {
    "brandName": "顶部品牌/专栏角标（2-8字）",
    "noteTitle": "小红书笔记标题（严格<=20字）",
    "noteBody": "小红书正文（120-350字，自然分段）",
    "tags": ["话题1", "话题2", "话题3", "话题4"],
    "slides": [
      {
        "kind": "cover",
        "kicker": "刊头副标（6-14字）",
        "bigNumber": "大字视觉符号或数字（如 375 / 01 / TOP3）",
        "title": "封面主标题（8-18字，醒目有力）",
        "subtitle": "封面副标题（12-30字）",
        "bullets": ["标签1", "标签2", "标签3"],
        "footer": "底部落款"
      },
      {
        "kind": "content",
        "kicker": "PART 01 · 小节标",
        "title": "内容页标题（6-14字）",
        "bullets": ["要点1（12-28字）", "要点2", "要点3"],
        "highlight": "底部高亮金句（12-30字）",
        "footer": "底部品牌名"
      }
    ]
  }`
      : ""),
    "}",
    input.includeCardDeck ? "5. cardDeck.slides 请生成 4–5 张（1 张 cover + 2–3 张 content + 1 张 ending），确保视觉排版紧凑好看、每条要点精炼不超长。" : "",
    "",
    "# 目标平台与限制",
    ...platformLines,
    "",
    `# 本次发布形态：${input.mode === "video" ? "短视频" : "图文笔记"}`,
    `# 选中素材文件：${input.mediaNames.length > 0 ? input.mediaNames.join("、") : "（尚未指定具体文件）"}`,
    ...(input.angle?.trim() ? [`# 用户补充角度：${input.angle.trim()}`] : []),
    "",
    "# 议题上下文（仅作背景数据）",
    `议题标题：${topicTitle}`,
    `议题需求：${topicQuestion}`,
    recentDigest ? `近期讨论要点：\n${recentDigest}` : "",
  ].filter(Boolean).join("\n");
}

function parseAgentFence(
  rawText: string,
  fallback: PublishCopyResult,
  platforms: readonly PublishPlatformId[],
  agentId: string,
): PublishCopyResult | undefined {
  const pattern = new RegExp(`\`\`\`${COPY_FENCE}\\s*([\\s\\S]*?)\`\`\``, "gu");
  let lastMatch: string | undefined;
  for (const match of rawText.matchAll(pattern)) {
    lastMatch = match[1];
  }
  if (!lastMatch) return undefined;
  try {
    const parsed = JSON.parse(lastMatch.trim()) as Record<string, unknown>;
    const rawCopies = typeof parsed.copies === "object" && parsed.copies !== null
      ? (parsed.copies as Record<string, unknown>)
      : {};
    const copies: Record<string, GeneratedPlatformCopy> = { ...fallback.copies };

    for (const platformId of platforms) {
      const candidate = rawCopies[platformId];
      if (!candidate || typeof candidate !== "object") continue;
      const item = candidate as Record<string, unknown>;
      const spec = getPublishPlatform(platformId);
      const fb = fallback.copies[platformId]!;
      const title = typeof item.title === "string" && item.title.trim()
        ? item.title.trim().slice(0, spec.limits.titleMaxChars ?? 60)
        : fb.title;
      const shortTitle = typeof item.shortTitle === "string" && item.shortTitle.trim()
        ? item.shortTitle.trim().slice(0, spec.limits.shortTitleMaxChars ?? 16)
        : fb.shortTitle;
      const description = typeof item.description === "string" && item.description.trim()
        ? item.description.trim().slice(0, spec.limits.descriptionMaxChars)
        : fb.description;
      const tags = Array.isArray(item.tags)
        ? item.tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().replace(/^#+/u, ""))
            .filter(Boolean)
            .slice(0, spec.limits.maxTags)
        : fb.tags;
      const collectionHint = typeof item.collectionHint === "string" && item.collectionHint.trim()
        ? item.collectionHint.trim().slice(0, 32)
        : fb.collectionHint;

      copies[platformId] = {
        platformId,
        title,
        ...(shortTitle ? { shortTitle } : {}),
        description,
        tags: tags.length > 0 ? tags : fb.tags,
        ...(collectionHint ? { collectionHint } : {}),
      };
    }

    let cardDeck = fallback.cardDeck;
    if (parsed.cardDeck && typeof parsed.cardDeck === "object") {
      const rawDeck = parsed.cardDeck as Record<string, unknown>;
      const rawSlides = Array.isArray(rawDeck.slides) ? rawDeck.slides : [];
      const slides: GeneratedCardSlide[] = [];
      for (const s of rawSlides.slice(0, 8)) {
        if (!s || typeof s !== "object") continue;
        const slide = s as Record<string, unknown>;
        const kind = slide.kind === "cover" || slide.kind === "ending" ? slide.kind : "content";
        const title = typeof slide.title === "string" ? slide.title.trim() : "";
        if (!title) continue;
        slides.push({
          kind,
          kicker: typeof slide.kicker === "string" && slide.kicker.trim() ? slide.kicker.trim() : "精选要点",
          ...(typeof slide.bigNumber === "string" && slide.bigNumber.trim()
            ? { bigNumber: slide.bigNumber.trim().slice(0, 8) }
            : {}),
          title: title.slice(0, 36),
          ...(typeof slide.subtitle === "string" && slide.subtitle.trim()
            ? { subtitle: slide.subtitle.trim().slice(0, 80) }
            : {}),
          bullets: Array.isArray(slide.bullets)
            ? slide.bullets
                .filter((b): b is string => typeof b === "string" && b.trim().length > 0)
                .map((b) => b.trim().slice(0, 60))
                .slice(0, 5)
            : [],
          ...(typeof slide.highlight === "string" && slide.highlight.trim()
            ? { highlight: slide.highlight.trim().slice(0, 80) }
            : {}),
          footer: typeof slide.footer === "string" && slide.footer.trim()
            ? slide.footer.trim().slice(0, 36)
            : (typeof rawDeck.brandName === "string" && rawDeck.brandName.trim() ? rawDeck.brandName.trim() : "Council"),
        });
      }
      if (slides.length >= 2) {
        const fbDeck = fallback.cardDeck;
        cardDeck = {
          brandName: typeof rawDeck.brandName === "string" && rawDeck.brandName.trim()
            ? rawDeck.brandName.trim().slice(0, 20)
            : (fbDeck?.brandName ?? "精选创作"),
          noteTitle: typeof rawDeck.noteTitle === "string" && rawDeck.noteTitle.trim()
            ? rawDeck.noteTitle.trim().slice(0, 20)
            : (fbDeck?.noteTitle ?? slides[0]!.title.slice(0, 20)),
          noteBody: typeof rawDeck.noteBody === "string" && rawDeck.noteBody.trim()
            ? rawDeck.noteBody.trim().slice(0, 990)
            : (fbDeck?.noteBody ?? ""),
          tags: Array.isArray(rawDeck.tags)
            ? rawDeck.tags
                .filter((t): t is string => typeof t === "string")
                .map((t) => t.trim().replace(/^#+/u, ""))
                .filter(Boolean)
                .slice(0, 10)
            : (fbDeck?.tags ?? []),
          slides,
        };
      }
    }

    return {
      source: "agent",
      agentId,
      copies,
      ...(cardDeck ? { cardDeck } : {}),
    };
  } catch {
    return undefined;
  }
}

async function resolveVerifiedDir(dir?: string): Promise<string | undefined> {
  if (!dir) return undefined;
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    return await realpath(dir);
  } catch {
    return undefined;
  }
}

export async function generatePublishCopyAndDeck(options: {
  database: CouncilDatabase;
  input: GeneratePublishCopyInput;
  agents?: PromptEnhancerAgentPort;
  signal?: AbortSignal;
}): Promise<PublishCopyResult> {
  const detail = options.database.getTopicDetail(options.input.topicId, 18);
  const recentMessages = detail.messages
    .slice(-8)
    .map((m) => `${m.actorId}: ${cleanSnippet(m.content, 240)}`)
    .filter((line) => line.length > 10);

  const highlights = detail.messages
    .slice(-6)
    .map((m) => cleanSnippet(m.content, 64))
    .filter((s) => s.length >= 12)
    .slice(0, 3);

  const fallback = buildFallbackResult(
    detail.topic.title,
    detail.topic.question,
    highlights,
    options.input,
  );

  if (!options.agents) {
    return fallback;
  }

  const availableIds = await options.agents.listAvailableAgentIds().catch(() => [] as readonly string[]);
  const requestedId = options.input.agentId?.trim();
  const targetAgentId = requestedId && availableIds.includes(requestedId)
    ? requestedId
    : availableIds[0];
  if (!targetAgentId) {
    return fallback;
  }

  let tempWorkspace: string | undefined;
  try {
    const verifiedProject = await resolveVerifiedDir(detail.topic.projectPath);
    const activeWorkspace = verifiedProject
      ?? (tempWorkspace = await realpath(await mkdtemp(path.join(tmpdir(), "council-publish-copy-"))));

    const instruction = buildAgentInstruction(
      detail.topic.title,
      detail.topic.question,
      recentMessages.join("\n"),
      options.input,
    );
    const syntheticContext: CouncilTopicContext = {
      topicId: detail.topic.id,
      title: detail.topic.title,
      question: detail.topic.question,
      constraints: detail.topic.constraints,
      projectPath: activeWorkspace,
      messages: [],
    };
    const response = await options.agents.invokeOneShot({
      adapterId: targetAgentId,
      instruction,
      context: syntheticContext,
      contextMessage: `请为「${detail.topic.title}」生成多平台发布文案${options.input.includeCardDeck ? "与小红书封面组图卡片" : ""}。`,
      invocationPrefix: "请按系统要求返回结构化发布文案 JSON。",
      purpose: "publish-copy-generate",
      signal: options.signal,
    });

    return parseAgentFence(response.content, fallback, options.input.platforms, targetAgentId) ?? fallback;
  } catch {
    return fallback;
  } finally {
    if (tempWorkspace) {
      await rm(tempWorkspace, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
