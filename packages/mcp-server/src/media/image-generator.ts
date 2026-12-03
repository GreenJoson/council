/**
 * @input  依赖：MediaSettingsStore 配置快照、AssetService（读取参考图）、可选 CodexRuntime 与 media-http-utils
 * @output 导出：generateImageBytes（统一适配 OpenAI 兼容 / 火山豆包 Seedream / OpenAI 官方 / 硅基流动 / 本机 Codex CLI，含严格 Base64 预判与 outDir 沙箱隔离读取）
 * @pos    多模态生图的协议执行层：拒绝符号链接/越界/超限/截断图像，返回经完整校验的原始图像二进制
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssetService } from "../assets/asset-service.js";
import { imageBytesComplete, sniffAssetMime } from "../assets/asset-sniff.js";
import type { CodexRuntime } from "../codex-runtime.js";
import { DEFAULT_CODEX_IMAGE_IDLE_TIMEOUT_MS, DEFAULT_CODEX_IMAGE_TIMEOUT_MS } from "../config.js";
import { CouncilValidationError } from "../errors.js";
import {
  assetManifestJsonSchema,
  parseCouncilAssetManifest,
  renderImageBriefPrompt,
  type CouncilBrief,
} from "../pipelines/brief-protocol.js";
import type { GenerateMediaInput, ImageGenerationSettings } from "./media-catalog.js";
import {
  downloadMediaBytes,
  joinEndpoint,
  normalizeProviderBaseUrl,
  requestProviderJson,
  type DnsLookupAllFn,
} from "./media-http-utils.js";

const IMAGE_REQUEST_TIMEOUT_MS = 180_000;

export interface ImageGenerationExecutionInput {
  settings: ImageGenerationSettings;
  apiKey?: string;
  request: GenerateMediaInput;
  assets: AssetService;
  maxAssetBytes: number;
  codexRuntime?: CodexRuntime;
  dnsLookup?: DnsLookupAllFn;
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
}

function buildEffectivePrompt(prompt: string, negativePrompt?: string): string {
  const trimmed = prompt.trim();
  const neg = negativePrompt?.trim();
  return neg ? `${trimmed}\n\nAvoid / Negative constraints: ${neg}` : trimmed;
}

async function readReferenceDataUrl(assets: AssetService, assetId: string): Promise<string> {
  const record = assets.get(assetId);
  if (record.kind !== "image") {
    throw new CouncilValidationError(`参考资产 ${assetId} 不是图像类型。`);
  }
  const payload = await assets.content(assetId);
  return `data:${payload.mime};base64,${Buffer.from(payload.bytes).toString("base64")}`;
}

function estimateBase64DecodedBytes(cleaned: string): number {
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

async function extractImageBytesFromJson(input: {
  data: Record<string, unknown>;
  configuredBaseUrl: string;
  apiKey?: string;
  maxBytes: number;
  dnsLookup?: DnsLookupAllFn;
  signal?: AbortSignal;
}): Promise<Uint8Array[]> {
  const candidates: Array<{ b64?: string; url?: string }> = [];
  if (Array.isArray(input.data.data)) {
    for (const item of input.data.data) {
      if (typeof item === "object" && item !== null) {
        const rec = item as Record<string, unknown>;
        candidates.push({
          ...(typeof rec.b64_json === "string" ? { b64: rec.b64_json } : {}),
          ...(typeof rec.url === "string" ? { url: rec.url } : {}),
        });
      }
    }
  }
  if (Array.isArray(input.data.images)) {
    for (const item of input.data.images) {
      if (typeof item === "object" && item !== null) {
        const rec = item as Record<string, unknown>;
        candidates.push({
          ...(typeof rec.b64_json === "string" ? { b64: rec.b64_json } : {}),
          ...(typeof rec.url === "string" ? { url: rec.url } : {}),
        });
      } else if (typeof item === "string" && item.startsWith("http")) {
        candidates.push({ url: item });
      }
    }
  }

  if (candidates.length === 0) {
    throw new Error("生图接口未返回有效的 data[].b64_json 或图片 URL。");
  }

  const results: Uint8Array[] = [];
  for (const candidate of candidates.slice(0, 4)) {
    if (candidate.b64) {
      const cleaned = candidate.b64.replace(/^data:[^;]+;base64,/iu, "").replace(/\s+/gu, "");
      const estimatedBytes = estimateBase64DecodedBytes(cleaned);
      if (estimatedBytes === 0 || estimatedBytes > input.maxBytes) {
        throw new Error(`生图返回的 Base64 图像大小超出允许范围（上限 ${String(input.maxBytes)} 字节）。`);
      }
      const bytes = Buffer.from(cleaned, "base64");
      if (bytes.byteLength === 0 || bytes.byteLength > input.maxBytes) {
        throw new Error("生图返回的 Base64 图像大小超出允许范围。");
      }
      const mime = sniffAssetMime(bytes);
      if (!mime || !mime.startsWith("image/") || !imageBytesComplete(bytes)) {
        throw new Error("生图返回的 Base64 内容不是完整合法的图像格式。");
      }
      results.push(bytes);
      continue;
    }
    if (candidate.url) {
      const bytes = await downloadMediaBytes({
        url: candidate.url,
        configuredBaseUrl: input.configuredBaseUrl,
        apiKey: input.apiKey,
        maxBytes: input.maxBytes,
        timeoutMs: IMAGE_REQUEST_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      const mime = sniffAssetMime(bytes);
      if (!mime || !mime.startsWith("image/") || !imageBytesComplete(bytes)) {
        throw new Error("从生图 URL 下载的内容不是完整合法的图像文件。");
      }
      results.push(bytes);
    }
  }

  if (results.length === 0) {
    throw new Error("未能从上游响应解析出有效图像。");
  }
  return results;
}

/**
 * 在 Codex 生图隔离工作区内安全读取产物：
 * 1) 必须位于 realOutDir 内部（lstat 拒绝符号链接，realpath 二次锁定防父目录链接逃逸）；
 * 2) 必须是普通文件且大小 ∈ (0, maxBytes]；
 * 3) O_NOFOLLOW 打开核对 inode 后限长读取，校验文件头与结尾完整性（imageBytesComplete）。
 */
export async function readSandboxedOutputImage(
  candidatePath: string,
  realOutDir: string,
  maxBytes: number,
): Promise<Uint8Array | undefined> {
  let info;
  try {
    info = await lstat(candidatePath);
  } catch {
    return undefined;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("拒绝读取非普通文件或符号链接生图产物。");
  }
  if (info.size <= 0 || info.size > maxBytes) {
    throw new Error(`Codex 生图产物大小超出允许上限（${String(maxBytes)} 字节）。`);
  }
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidatePath);
  } catch {
    throw new Error("无法解析生图产物真实路径。");
  }
  const rel = path.relative(realOutDir, resolvedPath);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("拒绝读取越出 .council/out 隔离目录的生图产物。");
  }

  const handle = await open(
    resolvedPath,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new Error("生图产物文件在校验期间发生变化，已拒绝读取。");
    }
    if (opened.size <= 0 || opened.size > maxBytes) {
      throw new Error(`Codex 生图产物大小超出允许上限（${String(maxBytes)} 字节）。`);
    }
    const buffer = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset === 0 || offset > maxBytes) {
      throw new Error(`Codex 生图产物大小超出允许上限（${String(maxBytes)} 字节）。`);
    }
    const bytes = buffer.subarray(0, offset);
    const mime = sniffAssetMime(bytes);
    if (!mime || !mime.startsWith("image/") || !imageBytesComplete(bytes)) {
      return undefined;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function generateViaCodexCli(input: ImageGenerationExecutionInput): Promise<Uint8Array[]> {
  if (!input.codexRuntime) {
    throw new Error("当前服务未启用本机 Codex CLI 生图运行时。");
  }
  const workDir = await mkdtemp(path.join(tmpdir(), "council-media-codex-"));
  try {
    const inDir = path.join(workDir, ".council", "in");
    const outDir = path.join(workDir, ".council", "out");
    await Promise.all([
      mkdir(inDir, { recursive: true }),
      mkdir(outDir, { recursive: true }),
    ]);
    const realOutDir = await realpath(outDir);

    const refPaths: string[] = [];
    for (const [idx, refId] of (input.request.referenceAssetIds ?? []).slice(0, 4).entries()) {
      const payload = await input.assets.content(refId);
      const ext = payload.mime === "image/jpeg" ? "jpg" : payload.mime === "image/webp" ? "webp" : "png";
      const target = path.join(inDir, `ref-${String(idx + 1)}.${ext}`);
      await writeFile(target, payload.bytes);
      refPaths.push(target);
    }

    const size = input.request.size?.trim() || input.settings.defaultSize || "1024x1024";
    const transparent = input.request.transparentBackground ?? input.settings.transparentBackground;
    const brief: CouncilBrief = {
      schemaVersion: 1,
      kind: "custom",
      goal: input.request.prompt.trim().slice(0, 500),
      deliverables: [{
        id: "studio-image",
        description: buildEffectivePrompt(input.request.prompt, input.request.negativePrompt).slice(0, 1000),
        size,
        ...(transparent ? { transparent: true } : {}),
        count: 1,
      }],
      acceptance: ["画面清晰、符合提示词描述且无乱码与畸变"],
    };

    const schemaPath = path.join(workDir, "manifest-schema.json");
    const lastMessagePath = path.join(workDir, "last-message.json");
    await writeFile(schemaPath, JSON.stringify(assetManifestJsonSchema()), "utf8");

    input.onProgress?.("正在调用本机 Codex CLI 生成图像…");
    const renderedPrompt = renderImageBriefPrompt(brief, {
      outputDir: ".council/out",
      inputs: refPaths.map((fullPath, idx) => ({
        assetId: input.request.referenceAssetIds?.[idx] ?? `ref_${String(idx)}`,
        relativePath: path.relative(workDir, fullPath).split(path.sep).join("/"),
      })),
    });
    const result = await input.codexRuntime.generateImages({
      worktreeDir: workDir,
      prompt: renderedPrompt,
      outputSchemaPath: schemaPath,
      lastMessagePath,
      inputImagePaths: refPaths,
      ...(input.settings.model.trim() ? { model: input.settings.model.trim() } : {}),
      timeoutMs: DEFAULT_CODEX_IMAGE_TIMEOUT_MS,
      idleTimeoutMs: DEFAULT_CODEX_IMAGE_IDLE_TIMEOUT_MS,
      signal: input.signal,
    });

    const outDirStat = await lstat(outDir);
    if (outDirStat.isSymbolicLink() || !outDirStat.isDirectory() || (await realpath(outDir)) !== realOutDir) {
      throw new Error("Codex 输出目录状态异常，已拒绝收集产物。");
    }

    const outputs: Uint8Array[] = [];
    let manifestParsed = false;
    try {
      const manifest = parseCouncilAssetManifest(result.lastMessage, { brief });
      manifestParsed = true;
      for (const entry of manifest.outputs) {
        const candidate = path.resolve(workDir, entry.path);
        const lexRel = path.relative(outDir, candidate);
        if (!lexRel || lexRel === ".." || lexRel.startsWith(`..${path.sep}`) || path.isAbsolute(lexRel)) {
          throw new Error("拒绝读取越出 .council/out 隔离目录的生图清单条目。");
        }
        const bytes = await readSandboxedOutputImage(candidate, realOutDir, input.maxAssetBytes);
        if (bytes) outputs.push(bytes);
      }
    } catch (error) {
      if (manifestParsed) throw error;
      // 清单 JSON 未能解析时扫描 .council/out 兜底，但安全拒绝错误仍原样抛出
    }
    if (outputs.length === 0) {
      const files = await readdir(realOutDir).catch(() => [] as string[]);
      for (const file of files.slice(0, 8)) {
        const bytes = await readSandboxedOutputImage(path.join(realOutDir, file), realOutDir, input.maxAssetBytes);
        if (bytes) outputs.push(bytes);
      }
    }
    if (outputs.length === 0) {
      throw new Error("Codex CLI 未产出可识别的完整图像文件。");
    }
    return outputs;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function generateImageBytes(input: ImageGenerationExecutionInput): Promise<Uint8Array[]> {
  if (!input.settings.enabled) {
    throw new CouncilValidationError("生图功能当前已停用，请先在「模型路由 → 多模态生图/生视频」中启用。");
  }
  const templateId = input.settings.templateId;
  if (templateId === "codex-cli") {
    return await generateViaCodexCli(input);
  }

  const apiKey = input.apiKey?.trim();
  if (!apiKey) {
    throw new CouncilValidationError("尚未配置生图 API Key，请先在设置中保存密钥。");
  }
  const baseUrl = normalizeProviderBaseUrl(input.settings.baseUrl, "生图 Base URL");
  const model = input.settings.model.trim();
  if (!model) {
    throw new CouncilValidationError("尚未配置生图模型名称。");
  }

  const size = input.request.size?.trim() || input.settings.defaultSize || "1024x1024";
  const transparent = input.request.transparentBackground ?? input.settings.transparentBackground;
  const prompt = buildEffectivePrompt(input.request.prompt, input.request.negativePrompt);
  const firstRefId = input.request.referenceAssetIds?.[0];
  const refDataUrl = firstRefId ? await readReferenceDataUrl(input.assets, firstRefId) : undefined;

  input.onProgress?.(`正在请求 ${model} 生成高清图像…`);
  const url = joinEndpoint(baseUrl, "/images/generations");

  let body: Record<string, unknown>;
  if (templateId === "siliconflow") {
    body = {
      model,
      prompt: input.request.prompt.trim(),
      ...(input.request.negativePrompt?.trim() ? { negative_prompt: input.request.negativePrompt.trim() } : {}),
      image_size: size,
      batch_size: 1,
      ...(refDataUrl ? { image: refDataUrl } : {}),
    };
  } else if (templateId === "volcengine-seedream") {
    body = {
      model,
      prompt,
      size,
      response_format: "b64_json",
      watermark: false,
      ...(refDataUrl ? { image: refDataUrl } : {}),
    };
  } else if (templateId === "openai-official" && model.startsWith("gpt-image")) {
    body = {
      model,
      prompt,
      size,
      quality: input.settings.quality === "hd" ? "high" : input.settings.quality === "standard" ? "medium" : "high",
      output_format: "png",
      ...(transparent ? { background: "transparent" } : {}),
      n: 1,
    };
  } else {
    body = {
      model,
      prompt,
      size,
      quality: input.settings.quality === "high" ? "hd" : input.settings.quality,
      response_format: "b64_json",
      ...(transparent ? { background: "transparent" } : {}),
      ...(refDataUrl ? { image: refDataUrl } : {}),
      n: 1,
    };
  }

  // Base64 编码约膨胀 4/3 倍，JSON 响应上限按 maxAssetBytes * 1.5 + 1MB 并封顶 150MB
  const maxJsonBytes = Math.min(Math.ceil(input.maxAssetBytes * 1.5) + 1_048_576, 150 * 1024 * 1024);
  const { data } = await requestProviderJson({
    url,
    method: "POST",
    apiKey,
    body,
    maxResponseBytes: maxJsonBytes,
    timeoutMs: IMAGE_REQUEST_TIMEOUT_MS,
    dnsLookup: input.dnsLookup,
    signal: input.signal,
  });

  return await extractImageBytesFromJson({
    data,
    configuredBaseUrl: baseUrl,
    apiKey,
    maxBytes: input.maxAssetBytes,
    dnsLookup: input.dnsLookup,
    signal: input.signal,
  });
}
