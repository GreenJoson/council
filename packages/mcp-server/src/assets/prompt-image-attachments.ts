/**
 * @input  依赖：CouncilDatabase（只读 assets 记录）、AssetConfig（资产根目录与附图张数/单张字节上限）、
 *         本轮实际进入提示词的消息正文与本轮指令
 * @output 导出：AssetPromptImageResolver（council-asset 引用 → 本机图片文件）、preparePromptImages
 *         （选图 + 生成「可看图 / 不可看图」两套占位改写）、PreparedPromptImages、readPromptImageBase64、PromptImage
 * @pos    召唤 Bot 时让模型真正「看到」讨论区引用图片的唯一入口：提示词里的 `![说明](council-asset:id)`
 *         改写为人能读懂的「[图片 k：说明]」占位，图片本身由各运行时按自己的多模态通道附带。
 *         本机绝对路径与图片字节只在本进程内交给运行时，绝不进入提示词正文、日志、公开消息或事件流；日志只记数量
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { readFile, stat } from "node:fs/promises";
import type { AgentInvocation } from "council-orchestrator";
import type { CouncilDatabase } from "../database.js";
import { CouncilNotFoundError } from "../errors.js";
import { logger } from "../logger.js";
import { normalizeProjectPath } from "../project-path.js";
import type { AssetConfig } from "../types.js";
import { AssetStorage } from "./asset-storage.js";

/** 各家多模态接口普遍支持的位图；SVG/PDF/视频等只保留文字占位。 */
const PROMPT_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALT_MAX_CHARS = 80;
// 与 asset-references.ts 同一字符集；先匹配完整 Markdown 图片语法，再兜底裸引用（含被摘录截断后残留的片段）。
const MARKDOWN_IMAGE_PATTERN = /!\[([^\]\n]*)\]\(\s*council-asset:(asset_[A-Za-z0-9_-]+)\s*\)/gu;
const BARE_REFERENCE_PATTERN = /council-asset:(asset_[A-Za-z0-9_-]+)/gu;
const ANY_REFERENCE_PATTERN = /council-asset:(asset_[A-Za-z0-9_-]+)/gu;

export interface PromptImage {
  /** 1 起的序号，对应提示词里的「[图片 k]」占位。 */
  index: number;
  assetId: string;
  mime: string;
  /** 只交给本进程启动的运行时（CLI 参数/读取字节），不得写入日志或公开内容。 */
  absolutePath: string;
  byteSize: number;
}

/**
 * attached：运行时会随调用附带图片（Claude/Codex CLI、OpenAI 兼容视觉模型、声明 image 能力的 ACP）；
 * unsupported：运行时看不到图片，占位明确告诉模型不要臆测。
 */
export type PromptImageMode = "attached" | "unsupported";

export interface PromptImageResolver {
  /** orderedIds 按出现先后排列；返回被采用的图片（按出现先后，最多 N 张，取最近的）。 */
  select(projectPath: string | undefined, orderedIds: readonly string[]): Promise<Array<Omit<PromptImage, "index">>>;
}

export class AssetPromptImageResolver implements PromptImageResolver {
  readonly #storage: AssetStorage;

  constructor(
    private readonly database: CouncilDatabase,
    private readonly config: AssetConfig,
  ) {
    this.#storage = new AssetStorage(config, database);
  }

  async select(projectPath: string | undefined, orderedIds: readonly string[]): Promise<Array<Omit<PromptImage, "index">>> {
    const project = normalizeProjectPath(projectPath);
    const limit = this.config.promptImageMaxCount;
    if (!project || limit <= 0) return [];
    const accepted: Array<Omit<PromptImage, "index">> = [];
    // 从最近的引用往前挑，满额即停；最后按出现先后返回，序号与正文阅读顺序一致。
    for (let i = orderedIds.length - 1; i >= 0 && accepted.length < limit; i--) {
      const image = await this.#resolve(project, orderedIds[i]!);
      if (image) accepted.unshift(image);
    }
    return accepted;
  }

  async #resolve(project: string, assetId: string): Promise<Omit<PromptImage, "index"> | undefined> {
    let record;
    try {
      record = this.database.getAssetRecord(assetId);
    } catch (error) {
      if (error instanceof CouncilNotFoundError) return undefined;
      throw error;
    }
    const { asset } = record;
    if (asset.kind !== "image" || !PROMPT_IMAGE_MIMES.has(asset.mime)) return undefined;
    // 跨项目引用不附带：资产只对所属项目的议题可见。
    if (normalizeProjectPath(record.projectPath) !== project) return undefined;
    if (asset.byteSize > this.config.promptImageMaxBytes) return undefined;
    let absolutePath: string;
    try {
      absolutePath = this.#storage.absolutePath(record.storageRelPath);
    } catch {
      return undefined;
    }
    const file = await stat(absolutePath).catch(() => undefined);
    if (!file?.isFile() || file.size > this.config.promptImageMaxBytes) return undefined;
    return { assetId, mime: asset.mime, absolutePath, byteSize: file.size };
  }
}

function cleanAlt(alt: string | undefined): string {
  const text = (alt ?? "").replace(/[[\]\r\n]+/gu, " ").replace(/\s+/gu, " ").trim();
  return text.length > ALT_MAX_CHARS ? `${text.slice(0, ALT_MAX_CHARS - 1)}…` : text;
}

/** 本轮选图结果与两套占位改写；无引用时 rewrite/invocation 原样返回，零开销。 */
export class PreparedPromptImages {
  readonly #indexById: ReadonlyMap<string, number>;

  constructor(
    readonly images: readonly PromptImage[],
    /** 本轮提示词里出现的不同资产引用数（含未能附带的）。 */
    readonly referenceCount: number,
  ) {
    this.#indexById = new Map(images.map((image) => [image.assetId, image.index]));
  }

  get hasReferences(): boolean {
    return this.referenceCount > 0;
  }

  #placeholder(assetId: string, alt: string | undefined, mode: PromptImageMode): string {
    const label = cleanAlt(alt);
    if (mode === "unsupported") {
      return `[图片${label ? `：${label}` : ""}（当前 Bot 无法查看图片内容）]`;
    }
    const index = this.#indexById.get(assetId);
    if (index !== undefined) return `[图片 ${String(index)}${label ? `：${label}` : ""}]`;
    return `[图片${label ? `：${label}` : ""}（未随本轮附带，无法查看）]`;
  }

  rewrite(text: string, mode: PromptImageMode): string {
    if (!this.hasReferences || !text.includes("council-asset:")) return text;
    return text
      .replace(MARKDOWN_IMAGE_PATTERN, (_match, alt: string, id: string) => this.#placeholder(id, alt, mode))
      .replace(BARE_REFERENCE_PATTERN, (_match, id: string) => this.#placeholder(id, undefined, mode));
  }

  /** 追加在本轮指令末尾的可信说明；无引用时为空串。 */
  note(mode: PromptImageMode): string {
    if (!this.hasReferences) return "";
    if (mode === "unsupported") {
      return "[Council：正文中的图片引用已替换为文字占位，当前 Bot 无法查看图片内容；涉及图片时请如实说明，不要臆测。]";
    }
    if (this.images.length === 0) {
      return "[Council：正文引用的图片未能随本轮附带（不是位图、不属于本项目、文件缺失或超出大小/张数上限），请勿臆测图片内容。]";
    }
    const count = this.images.length;
    const range = count === 1 ? "「图片 1」" : `「图片 1」至「图片 ${String(count)}」`;
    return `[Council：本轮随提示词附带 ${String(count)} 张图片附件，按顺序对应正文中的${range}占位，请直接查看图片内容作答。]`;
  }

  /** 指令末尾追加说明后的改写；指令为空时只返回说明。 */
  instruction(instruction: string, mode: PromptImageMode): string {
    const rewritten = this.rewrite(instruction, mode);
    const note = this.note(mode);
    return note ? `${rewritten}\n\n${note}` : rewritten;
  }

  /** 返回只改写正文与指令的调用副本；原调用对象不变（授权解析等仍读原文）。 */
  invocation(input: AgentInvocation, mode: PromptImageMode): AgentInvocation {
    if (!this.hasReferences) return input;
    return {
      ...input,
      instruction: this.instruction(input.instruction, mode),
      context: {
        ...input.context,
        messages: input.context.messages.map((message) =>
          message.content.includes("council-asset:")
            ? { ...message, content: this.rewrite(message.content, mode) }
            : message),
      },
    };
  }
}

/** 按出现先后、以最后一次出现为准去重：同一张图被反复引用时按最近一次计算「最近」。 */
function orderedReferences(texts: readonly string[]): string[] {
  const all: string[] = [];
  for (const text of texts) {
    for (const match of text.matchAll(ANY_REFERENCE_PATTERN)) all.push(match[1]!);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const id = all[i]!;
    if (seen.has(id)) continue;
    seen.add(id);
    result.unshift(id);
  }
  return result;
}

/**
 * texts 是本轮实际进入提示词的正文，按时间先后排列（历史/增量消息在前，本轮请求/指令在后）。
 * 请求消息正文既在 context.messages 里，也以 instruction 形式进入可信前缀；两者去重后只算一次。
 */
export async function preparePromptImages(
  texts: readonly string[],
  projectPath: string | undefined,
  resolver: PromptImageResolver | undefined,
  scope = "prompt-images",
): Promise<PreparedPromptImages> {
  const ids = orderedReferences(texts);
  if (ids.length === 0) return new PreparedPromptImages([], 0);
  let selected: Array<Omit<PromptImage, "index">> = [];
  if (resolver) {
    try {
      selected = await resolver.select(projectPath, ids);
    } catch (error) {
      // 选图失败只降级为文字占位，不让整次回复失败；原因只记错误类型。
      logger.warn(scope, `解析提示词图片引用失败，改为文字占位：${error instanceof Error ? error.name : "unknown"}`);
      selected = [];
    }
  }
  const images = selected.map((image, i) => ({ ...image, index: i + 1 }));
  logger.info(scope, `提示词图片引用 ${String(ids.length)} 个，附带 ${String(images.length)} 张`);
  return new PreparedPromptImages(images, ids.length);
}

/** 编排调用的提示词来源：本轮上下文消息（含请求消息、批次发言）+ 本轮指令。 */
export function invocationPromptTexts(input: AgentInvocation): string[] {
  return [...input.context.messages.map((message) => message.content), input.instruction];
}

export async function readPromptImageBase64(image: Pick<PromptImage, "absolutePath">): Promise<string> {
  return (await readFile(image.absolutePath)).toString("base64");
}
