/**
 * @input  依赖：project-files 的 resolveApiBaseUrl、http-client 的 createApiUrl 与浏览器 File/Canvas API
 * @output 导出：CUSTOM_AVATAR_ACCEPT、isCustomAvatarId、uploadCustomAvatar（前端居中裁切 256×256 后上传至 /api/v1/settings/avatars，
 *         mock 模式存内存 data URL）、resolveCustomAvatarUrl、getCachedCustomAvatarUrl、primeCustomAvatarBaseUrl
 * @pos    Agent 自定义头像的前端接入层；不修改现有资产库接口，跨项目全局复用
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createApiUrl, requestApiData } from "./http-client";
import { resolveApiBaseUrl } from "./project-files";

export const CUSTOM_AVATAR_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";

const SERVER_CUSTOM_AVATAR = /^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MOCK_CUSTOM_AVATAR = /^custom:mock-[A-Za-z0-9_-]+$/u;
const AVATAR_OUTPUT_SIZE = 256;

const mockAvatarUrls = new Map<string, string>();
let mockSequence = 0;
let cachedBaseUrl: string | undefined;
let baseUrlPromise: Promise<string | undefined> | undefined;

export function isCustomAvatarId(value: string | null | undefined): value is string {
  return typeof value === "string" && (SERVER_CUSTOM_AVATAR.test(value) || MOCK_CUSTOM_AVATAR.test(value));
}

export async function primeCustomAvatarBaseUrl(): Promise<string | undefined> {
  if (cachedBaseUrl) return cachedBaseUrl;
  if ((import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock") === "mock") return undefined;
  baseUrlPromise ??= resolveApiBaseUrl()
    .then((url) => {
      if (url) cachedBaseUrl = url;
      else baseUrlPromise = undefined;
      return url;
    })
    .catch(() => {
      baseUrlPromise = undefined;
      return undefined;
    });
  return baseUrlPromise;
}

export function getCachedCustomAvatarUrl(avatarId: string): string | undefined {
  if (MOCK_CUSTOM_AVATAR.test(avatarId)) {
    return mockAvatarUrls.get(avatarId);
  }
  if (!SERVER_CUSTOM_AVATAR.test(avatarId) || !cachedBaseUrl) {
    return undefined;
  }
  return createApiUrl(cachedBaseUrl, `/api/v1/settings/avatars/${encodeURIComponent(avatarId)}`).toString();
}

export async function resolveCustomAvatarUrl(avatarId: string): Promise<string | undefined> {
  const cached = getCachedCustomAvatarUrl(avatarId);
  if (cached) return cached;
  if (!SERVER_CUSTOM_AVATAR.test(avatarId)) return undefined;
  const baseUrl = await primeCustomAvatarBaseUrl();
  if (!baseUrl) return undefined;
  return createApiUrl(baseUrl, `/api/v1/settings/avatars/${encodeURIComponent(avatarId)}`).toString();
}

/** 静态位图在浏览器侧居中裁切为 256×256 PNG，避免超大原图上传失败或头像变形；GIF 保留原字节。 */
async function prepareAvatarBlob(file: File): Promise<Blob> {
  if (file.type === "image/gif" || typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
    return file;
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("无法解码图片"));
      img.src = objectUrl;
    });
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (width <= 0 || height <= 0) return file;
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_OUTPUT_SIZE;
    canvas.height = AVATAR_OUTPUT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    const side = Math.min(width, height);
    const sx = Math.floor((width - side) / 2);
    const sy = Math.floor((height - side) / 2);
    ctx.drawImage(image, sx, sy, side, side, 0, 0, AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob ?? file;
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

function parseUploadedAvatar(data: unknown): { avatarId: string } {
  if (!data || typeof data !== "object" || typeof (data as { avatarId?: unknown }).avatarId !== "string") {
    throw new Error("服务端未返回有效的自定义头像 ID。");
  }
  return { avatarId: (data as { avatarId: string }).avatarId };
}

export async function uploadCustomAvatar(file: File): Promise<string> {
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
    throw new Error("自定义头像仅支持 PNG、JPEG、WebP 或 GIF 图片。");
  }
  const payload = await prepareAvatarBlob(file);
  if ((import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock") === "mock") {
    const avatarId = `custom:mock-${++mockSequence}`;
    mockAvatarUrls.set(avatarId, await blobToDataUrl(payload));
    return avatarId;
  }
  const baseUrl = await primeCustomAvatarBaseUrl();
  if (!baseUrl) {
    throw new Error("本地 Agent 服务暂不可用，请稍后重试上传头像。");
  }
  const result = await requestApiData(
    globalThis.fetch.bind(globalThis),
    createApiUrl(baseUrl, "/api/v1/settings/avatars"),
    parseUploadedAvatar,
    {
      method: "POST",
      headers: { "Content-Type": payload.type || "image/png" },
      body: payload,
    },
  );
  return result.avatarId;
}
