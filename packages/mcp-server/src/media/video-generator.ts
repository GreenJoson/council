/**
 * @input  依赖：VideoGenerationSettings、AssetService（读取首帧参考图）、media-http-utils 与嗅探校验
 * @output 导出：generateVideoBytes（统一适配火山豆包 Seedance / OpenAI 兼容视频 / OpenAI Sora / 硅基流动 Wan2.1 / 可灵 Kling / MiniMax 海螺异步轮询与下载）
 * @pos    多模态视频生成的协议执行层：负责提交异步任务、支持取消的状态轮询与安全字节流下载
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { setTimeout as delay } from "node:timers/promises";
import type { AssetService } from "../assets/asset-service.js";
import { sniffAssetMime } from "../assets/asset-sniff.js";
import { CouncilValidationError } from "../errors.js";
import type { GenerateMediaInput, VideoGenerationSettings } from "./media-catalog.js";
import {
  downloadMediaBytes,
  joinEndpoint,
  normalizeProviderBaseUrl,
  requestProviderJson,
  type DnsLookupAllFn,
} from "./media-http-utils.js";

const SUBMIT_TIMEOUT_MS = 45_000;
const POLL_HTTP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 2_500;
const DEFAULT_MAX_WAIT_MS = 600_000;

export interface VideoGenerationExecutionInput {
  settings: VideoGenerationSettings;
  apiKey?: string;
  request: GenerateMediaInput;
  assets: AssetService;
  maxAssetBytes: number;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  dnsLookup?: DnsLookupAllFn;
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
}

function sizeForAspectAndResolution(
  aspectRatio: "16:9" | "9:16" | "1:1",
  resolution: "720p" | "1080p",
): string {
  if (resolution === "1080p") {
    if (aspectRatio === "9:16") return "1080x1920";
    if (aspectRatio === "1:1") return "1080x1080";
    return "1920x1080";
  }
  if (aspectRatio === "9:16") return "720x1280";
  if (aspectRatio === "1:1") return "720x720";
  return "1280x720";
}

async function readFirstFrameDataUrl(assets: AssetService, assetId: string): Promise<string> {
  const record = assets.get(assetId);
  if (record.kind !== "image") {
    throw new CouncilValidationError(`首帧参考资产 ${assetId} 必须是图像类型。`);
  }
  const payload = await assets.content(assetId);
  return `data:${payload.mime};base64,${Buffer.from(payload.bytes).toString("base64")}`;
}

function pickString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function assertValidVideoBytes(bytes: Uint8Array): Uint8Array {
  const mime = sniffAssetMime(bytes);
  if (mime !== "video/mp4" && mime !== "video/webm") {
    throw new Error("下载的视频产物不是合法的 MP4 或 WebM 文件。");
  }
  return bytes;
}

export async function generateVideoBytes(input: VideoGenerationExecutionInput): Promise<Uint8Array> {
  if (!input.settings.enabled) {
    throw new CouncilValidationError("视频生成功能当前已停用，请先在「模型路由 → 多模态生图/生视频」中启用。");
  }
  const apiKey = input.apiKey?.trim();
  if (!apiKey) {
    throw new CouncilValidationError("尚未配置视频生成 API Key，请先在设置中保存密钥。");
  }
  const baseUrl = normalizeProviderBaseUrl(input.settings.baseUrl, "视频生成 Base URL");
  const model = input.settings.model.trim();
  if (!model) {
    throw new CouncilValidationError("尚未配置视频生成模型名称。");
  }

  const aspectRatio = input.request.aspectRatio ?? input.settings.aspectRatio;
  const resolution = input.request.resolution ?? input.settings.resolution;
  const durationSeconds = input.request.durationSeconds ?? input.settings.durationSeconds;
  const prompt = input.request.prompt.trim();
  const negativePrompt = input.request.negativePrompt?.trim();
  const firstRefId = input.request.referenceAssetIds?.[0];
  const refDataUrl = firstRefId ? await readFirstFrameDataUrl(input.assets, firstRefId) : undefined;
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + (input.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);

  const templateId = input.settings.templateId;
  input.onProgress?.(`正在向 ${model} 提交视频生成任务…`);

  if (templateId === "volcengine-seedance") {
    const textWithFlags = [
      prompt,
      ...(negativePrompt ? [`避免出现：${negativePrompt}`] : []),
      `--ratio ${aspectRatio}`,
      `--resolution ${resolution}`,
      `--dur ${String(durationSeconds)}`,
    ].join(" ");
    const content: Array<Record<string, unknown>> = [{ type: "text", text: textWithFlags }];
    if (refDataUrl) {
      content.push({ type: "image_url", image_url: { url: refDataUrl } });
    }
    const submitted = await requestProviderJson({
      url: joinEndpoint(baseUrl, "/contents/generations/tasks"),
      method: "POST",
      apiKey,
      body: { model, content },
      timeoutMs: SUBMIT_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    const taskId = pickString(submitted.data, ["id", "task_id"]);
    if (!taskId) throw new Error("火山方舟视频接口未返回任务 ID。");

    while (Date.now() < deadline) {
      await delay(pollIntervalMs, undefined, { signal: input.signal });
      const polled = await requestProviderJson({
        url: joinEndpoint(baseUrl, `/contents/generations/tasks/${encodeURIComponent(taskId)}`),
        method: "GET",
        apiKey,
        timeoutMs: POLL_HTTP_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      const status = String(polled.data.status ?? "").toLowerCase();
      input.onProgress?.(`火山 Seedance 生成中（状态：${status || "running"}）…`);
      if (status === "succeeded" || status === "completed") {
        const contentObj = (typeof polled.data.content === "object" && polled.data.content !== null)
          ? (polled.data.content as Record<string, unknown>)
          : polled.data;
        const videoUrl = pickString(contentObj, ["video_url", "url"]);
        if (!videoUrl) throw new Error("火山方舟任务已完成但未返回 video_url。");
        input.onProgress?.("视频已生成，正在安全下载并入库…");
        const bytes = await downloadMediaBytes({
          url: videoUrl,
          configuredBaseUrl: baseUrl,
          apiKey,
          maxBytes: input.maxAssetBytes,
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          dnsLookup: input.dnsLookup,
          signal: input.signal,
        });
        return assertValidVideoBytes(bytes);
      }
      if (status === "failed" || status === "cancelled" || status === "canceled" || status === "expired") {
        throw new Error(`火山方舟视频生成失败（状态：${status}）。`);
      }
    }
    throw new Error("视频生成等待超时，请稍后重试。");
  }

  if (templateId === "siliconflow-video") {
    const submitted = await requestProviderJson({
      url: joinEndpoint(baseUrl, "/video/submit"),
      method: "POST",
      apiKey,
      body: {
        model,
        prompt,
        ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
        image_size: sizeForAspectAndResolution(aspectRatio, resolution),
        ...(refDataUrl ? { image: refDataUrl } : {}),
      },
      timeoutMs: SUBMIT_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    const requestId = pickString(submitted.data, ["requestId", "id", "task_id"]);
    if (!requestId) throw new Error("硅基流动视频接口未返回 requestId。");

    while (Date.now() < deadline) {
      await delay(pollIntervalMs, undefined, { signal: input.signal });
      const polled = await requestProviderJson({
        url: joinEndpoint(baseUrl, "/video/status"),
        method: "POST",
        apiKey,
        body: { requestId },
        timeoutMs: POLL_HTTP_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      const status = String(polled.data.status ?? "").toLowerCase();
      input.onProgress?.(`硅基流动视频生成中（状态：${status || "inprogress"}）…`);
      if (status === "succeed" || status === "succeeded" || status === "completed") {
        const resultsObj = (typeof polled.data.results === "object" && polled.data.results !== null)
          ? (polled.data.results as Record<string, unknown>)
          : {};
        const firstVideo = Array.isArray(resultsObj.videos) && typeof resultsObj.videos[0] === "object" && resultsObj.videos[0] !== null
          ? (resultsObj.videos[0] as Record<string, unknown>)
          : polled.data;
        const videoUrl = pickString(firstVideo, ["url", "video_url"]);
        if (!videoUrl) throw new Error("硅基流动视频已完成但未返回下载链接。");
        const bytes = await downloadMediaBytes({
          url: videoUrl,
          configuredBaseUrl: baseUrl,
          apiKey,
          maxBytes: input.maxAssetBytes,
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          dnsLookup: input.dnsLookup,
          signal: input.signal,
        });
        return assertValidVideoBytes(bytes);
      }
      if (status === "failed" || status === "error" || status === "cancelled") {
        throw new Error(`硅基流动视频生成失败（${String(polled.data.reason ?? status)}）。`);
      }
    }
    throw new Error("硅基流动视频生成等待超时。");
  }

  if (templateId === "kling") {
    const endpointMode = refDataUrl ? "image2video" : "text2video";
    const submitted = await requestProviderJson({
      url: joinEndpoint(baseUrl, `/v1/videos/${endpointMode}`),
      method: "POST",
      apiKey,
      body: {
        model_name: model,
        prompt,
        ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
        aspect_ratio: aspectRatio,
        duration: String(durationSeconds),
        mode: resolution === "1080p" ? "pro" : "std",
        ...(refDataUrl ? { image: refDataUrl.replace(/^data:[^;]+;base64,/iu, "") } : {}),
      },
      timeoutMs: SUBMIT_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    const dataObj = typeof submitted.data.data === "object" && submitted.data.data !== null
      ? (submitted.data.data as Record<string, unknown>)
      : submitted.data;
    const taskId = pickString(dataObj, ["task_id", "id"]);
    if (!taskId) throw new Error("可灵视频接口未返回 task_id。");

    while (Date.now() < deadline) {
      await delay(pollIntervalMs, undefined, { signal: input.signal });
      const polled = await requestProviderJson({
        url: joinEndpoint(baseUrl, `/v1/videos/${endpointMode}/${encodeURIComponent(taskId)}`),
        method: "GET",
        apiKey,
        timeoutMs: POLL_HTTP_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      const inner = typeof polled.data.data === "object" && polled.data.data !== null
        ? (polled.data.data as Record<string, unknown>)
        : polled.data;
      const status = String(inner.task_status ?? inner.status ?? "").toLowerCase();
      input.onProgress?.(`可灵视频生成中（状态：${status || "processing"}）…`);
      if (status === "succeed" || status === "succeeded" || status === "completed") {
        const resultObj = typeof inner.task_result === "object" && inner.task_result !== null
          ? (inner.task_result as Record<string, unknown>)
          : {};
        const firstVideo = Array.isArray(resultObj.videos) && typeof resultObj.videos[0] === "object" && resultObj.videos[0] !== null
          ? (resultObj.videos[0] as Record<string, unknown>)
          : inner;
        const videoUrl = pickString(firstVideo, ["url", "video_url"]);
        if (!videoUrl) throw new Error("可灵任务已完成但未返回视频地址。");
        const bytes = await downloadMediaBytes({
          url: videoUrl,
          configuredBaseUrl: baseUrl,
          apiKey,
          maxBytes: input.maxAssetBytes,
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          dnsLookup: input.dnsLookup,
          signal: input.signal,
        });
        return assertValidVideoBytes(bytes);
      }
      if (status === "failed" || status === "error") {
        throw new Error(`可灵视频生成失败（${String(inner.task_status_msg ?? status)}）。`);
      }
    }
    throw new Error("可灵视频生成等待超时。");
  }

  if (templateId === "minimax") {
    const submitted = await requestProviderJson({
      url: joinEndpoint(baseUrl, "/video_generation"),
      method: "POST",
      apiKey,
      body: {
        model,
        prompt,
        ...(refDataUrl ? { first_frame_image: refDataUrl } : {}),
      },
      timeoutMs: SUBMIT_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    const taskId = pickString(submitted.data, ["task_id", "id"]);
    if (!taskId) throw new Error("MiniMax 视频接口未返回 task_id。");

    while (Date.now() < deadline) {
      await delay(pollIntervalMs, undefined, { signal: input.signal });
      const polled = await requestProviderJson({
        url: `${joinEndpoint(baseUrl, "/query/video_generation")}?task_id=${encodeURIComponent(taskId)}`,
        method: "GET",
        apiKey,
        timeoutMs: POLL_HTTP_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      const status = String(polled.data.status ?? "").toLowerCase();
      input.onProgress?.(`MiniMax 海螺视频生成中（状态：${status || "processing"}）…`);
      if (status === "success" || status === "succeeded" || status === "completed") {
        const directUrl = pickString(polled.data, ["video_url", "download_url", "url"]);
        let downloadUrl = directUrl;
        if (!downloadUrl) {
          const fileId = pickString(polled.data, ["file_id"]);
          if (!fileId) throw new Error("MiniMax 已完成但未返回 file_id 或下载链接。");
          const retrieved = await requestProviderJson({
            url: `${joinEndpoint(baseUrl, "/files/retrieve")}?file_id=${encodeURIComponent(fileId)}`,
            method: "GET",
            apiKey,
            timeoutMs: POLL_HTTP_TIMEOUT_MS,
            dnsLookup: input.dnsLookup,
            signal: input.signal,
          });
          const fileObj = typeof retrieved.data.file === "object" && retrieved.data.file !== null
            ? (retrieved.data.file as Record<string, unknown>)
            : retrieved.data;
          downloadUrl = pickString(fileObj, ["download_url", "url"]);
        }
        if (!downloadUrl) throw new Error("MiniMax 文件检索未返回 download_url。");
        const bytes = await downloadMediaBytes({
          url: downloadUrl,
          configuredBaseUrl: baseUrl,
          apiKey,
          maxBytes: input.maxAssetBytes,
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          dnsLookup: input.dnsLookup,
          signal: input.signal,
        });
        return assertValidVideoBytes(bytes);
      }
      if (status === "fail" || status === "failed" || status === "error") {
        throw new Error(`MiniMax 视频生成失败（状态：${status}）。`);
      }
    }
    throw new Error("MiniMax 视频生成等待超时。");
  }

  // openai-sora & openai-compatible-video（标准 /videos 异步任务与直接返回 URL 兼容）
  const size = sizeForAspectAndResolution(aspectRatio, resolution);
  const submitted = await requestProviderJson({
    url: joinEndpoint(baseUrl, "/videos"),
    method: "POST",
    apiKey,
    body: {
      model,
      prompt: negativePrompt ? `${prompt}\nAvoid: ${negativePrompt}` : prompt,
      size,
      seconds: String(durationSeconds),
      aspect_ratio: aspectRatio,
      duration: durationSeconds,
      ...(refDataUrl ? { image_url: refDataUrl } : {}),
    },
    timeoutMs: SUBMIT_TIMEOUT_MS,
    dnsLookup: input.dnsLookup,
    signal: input.signal,
  });

  const immediateUrl = pickString(submitted.data, ["video_url", "output_url", "url"]);
  if (immediateUrl && String(submitted.data.status ?? "completed").toLowerCase() === "completed") {
    const bytes = await downloadMediaBytes({
      url: immediateUrl,
      configuredBaseUrl: baseUrl,
      apiKey,
      maxBytes: input.maxAssetBytes,
      timeoutMs: DOWNLOAD_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    return assertValidVideoBytes(bytes);
  }

  const videoJobId = pickString(submitted.data, ["id", "task_id"]);
  if (!videoJobId) {
    throw new Error("视频网关未返回任务 ID 或直接产物链接。");
  }

  while (Date.now() < deadline) {
    await delay(pollIntervalMs, undefined, { signal: input.signal });
    const polled = await requestProviderJson({
      url: joinEndpoint(baseUrl, `/videos/${encodeURIComponent(videoJobId)}`),
      method: "GET",
      apiKey,
      timeoutMs: POLL_HTTP_TIMEOUT_MS,
      dnsLookup: input.dnsLookup,
      signal: input.signal,
    });
    const status = String(polled.data.status ?? "").toLowerCase();
    const progress = typeof polled.data.progress === "number" ? ` ${String(Math.round(polled.data.progress))}%` : "";
    input.onProgress?.(`视频生成中（${status || "in_progress"}${progress}）…`);
    if (status === "completed" || status === "succeeded" || status === "success") {
      const directUrl = pickString(polled.data, ["video_url", "output_url", "download_url", "url"]);
      const contentUrl = directUrl ?? joinEndpoint(baseUrl, `/videos/${encodeURIComponent(videoJobId)}/content`);
      const bytes = await downloadMediaBytes({
        url: contentUrl,
        configuredBaseUrl: baseUrl,
        apiKey,
        includeAuthHeader: !directUrl,
        maxBytes: input.maxAssetBytes,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        dnsLookup: input.dnsLookup,
        signal: input.signal,
      });
      return assertValidVideoBytes(bytes);
    }
    if (status === "failed" || status === "cancelled" || status === "canceled" || status === "error") {
      throw new Error(`视频生成任务失败（状态：${status}）。`);
    }
  }
  throw new Error("视频生成等待超时。");
}
