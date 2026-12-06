/**
 * @input  依赖：数据目录 avatars/、原始图片字节（PNG/JPEG/WebP/GIF）与 UUID 标识
 * @output 导出：CUSTOM_AVATAR_ID_PATTERN、isCustomAvatarId、DEFAULT_CUSTOM_AVATAR_MAX_BYTES、
 *         CustomAvatarError、CustomAvatarStore（嗅探、原子写入、存在性校验、读取字节）
 * @pos    全局 Agent 自定义头像存储：Agent 跨项目共享，不绑定单个项目的 assets 表，
 *         独立存于数据目录下的 avatars/，仅允许安全位图格式（禁止 SVG 防脚本注入）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** 自定义头像 ID 格式：严格限定 `custom:<uuid>`，杜绝路径穿越。 */
export const CUSTOM_AVATAR_ID_PATTERN = /^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** 单张自定义头像上限 2MB（前端会先裁切压缩为 256×256，这里仍保留服务端硬上限）。 */
export const DEFAULT_CUSTOM_AVATAR_MAX_BYTES = 2_000_000;

const ALLOWED_TYPES = [
  { ext: ".png", mime: "image/png" },
  { ext: ".jpg", mime: "image/jpeg" },
  { ext: ".webp", mime: "image/webp" },
  { ext: ".gif", mime: "image/gif" },
] as const;

export function isCustomAvatarId(value: string): boolean {
  return CUSTOM_AVATAR_ID_PATTERN.test(value);
}

export class CustomAvatarError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "CustomAvatarError";
  }
}

function sniffRasterImage(bytes: Buffer): (typeof ALLOWED_TYPES)[number] | undefined {
  if (bytes.byteLength < 12) return undefined;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return ALLOWED_TYPES[0];
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return ALLOWED_TYPES[1];
  }
  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ALLOWED_TYPES[2];
  }
  // GIF87a / GIF89a
  const gifHead = bytes.subarray(0, 6).toString("ascii");
  if (gifHead === "GIF87a" || gifHead === "GIF89a") {
    return ALLOWED_TYPES[3];
  }
  return undefined;
}

export class CustomAvatarStore {
  readonly #rootDir: string;
  readonly #maxBytes: number;

  constructor(dataDir: string, maxBytes = DEFAULT_CUSTOM_AVATAR_MAX_BYTES) {
    this.#rootDir = path.join(dataDir, "avatars");
    this.#maxBytes = maxBytes;
  }

  get maxBytes(): number {
    return this.#maxBytes;
  }

  /** 将上传的图片字节落盘为不可变自定义头像，返回 `custom:<uuid>`。 */
  async save(bytes: Buffer): Promise<{ avatarId: string; mime: string; byteSize: number }> {
    if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0) {
      throw new CustomAvatarError(400, "头像图片不能为空。");
    }
    if (bytes.byteLength > this.#maxBytes) {
      throw new CustomAvatarError(413, `头像文件过大，单张不能超过 ${Math.round(this.#maxBytes / 1_000_000)} MB。`);
    }
    const detected = sniffRasterImage(bytes);
    if (!detected) {
      throw new CustomAvatarError(415, "自定义头像仅支持 PNG、JPEG、WebP 或 GIF 图片。");
    }
    await mkdir(this.#rootDir, { recursive: true, mode: 0o700 });
    const uuid = randomUUID();
    const avatarId = `custom:${uuid}`;
    const targetPath = path.join(this.#rootDir, `${uuid}${detected.ext}`);
    const tempPath = `${targetPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, bytes, { mode: 0o600 });
      await rename(tempPath, targetPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { avatarId, mime: detected.mime, byteSize: bytes.byteLength };
  }

  exists(avatarId: string): boolean {
    if (!isCustomAvatarId(avatarId)) return false;
    const uuid = avatarId.slice("custom:".length);
    return ALLOWED_TYPES.some(({ ext }) => existsSync(path.join(this.#rootDir, `${uuid}${ext}`)));
  }

  async read(avatarId: string): Promise<{ bytes: Buffer; mime: string; byteSize: number; filename: string } | undefined> {
    if (!isCustomAvatarId(avatarId)) return undefined;
    const uuid = avatarId.slice("custom:".length);
    for (const { ext, mime } of ALLOWED_TYPES) {
      const filename = `${uuid}${ext}`;
      const filePath = path.join(this.#rootDir, filename);
      try {
        const bytes = await readFile(filePath);
        return { bytes, mime, byteSize: bytes.byteLength, filename };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
    }
    return undefined;
  }
}
