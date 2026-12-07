/**
 * @input  依赖：已通过路径/魔数校验的视频文件元数据、本地 ffmpeg（或 macOS qlmanage 兜底）与数据目录 video-posters/
 * @output 导出：VideoPosterPayload、VideoPosterService（按路径+修改时间+字节数缓存抽帧 JPEG/PNG，去重并发且限流）
 * @pos    为讨论区视频卡、议题资产页与项目资产库提供真实的视频关键帧缩略图，解决 WKWebView/Safari 视频未播放前全黑屏问题
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const POSTER_MAX_WIDTH = 640;
const EXTRACT_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_EXTRACTIONS = 4;

export interface VideoPosterSource {
  absolutePath: string;
  updatedAt: string;
  byteSize: number;
  name: string;
}

export interface VideoPosterPayload {
  bytes: Buffer;
  mime: string;
  filename: string;
}

function resolveFfmpegBinary(): string {
  const candidates = [
    process.env.COUNCIL_FFMPEG_COMMAND?.trim(),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "ffmpeg",
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (candidate.includes("/") ? existsSync(candidate) : true) {
      return candidate;
    }
  }
  return "ffmpeg";
}

async function runFfmpegFrame(
  ffmpeg: string,
  videoPath: string,
  outputPath: string,
  seekSeconds: string,
): Promise<boolean> {
  try {
    await execFileAsync(
      ffmpeg,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        seekSeconds,
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        `scale='min(${String(POSTER_MAX_WIDTH)},iw)':-2`,
        "-q:v",
        "4",
        outputPath,
      ],
      { timeout: EXTRACT_TIMEOUT_MS },
    );
    const bytes = await readFile(outputPath).catch(() => undefined);
    return Boolean(bytes && bytes.byteLength > 256);
  } catch {
    return false;
  }
}

async function runMacQuickLookFrame(videoPath: string, workDir: string): Promise<{ filePath: string; mime: string } | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    await execFileAsync(
      "/usr/bin/qlmanage",
      ["-t", "-s", String(POSTER_MAX_WIDTH), "-o", workDir, videoPath],
      { timeout: EXTRACT_TIMEOUT_MS },
    );
    const entries = await readdir(workDir);
    const png = entries.find((entry) => entry.toLowerCase().endsWith(".png"));
    if (!png) return undefined;
    return { filePath: path.join(workDir, png), mime: "image/png" };
  } catch {
    return undefined;
  }
}

export class VideoPosterService {
  readonly #cacheDir: string;
  readonly #inFlight = new Map<string, Promise<VideoPosterPayload | undefined>>();
  readonly #waiters: Array<() => void> = [];
  #active = 0;

  constructor(dataDir: string) {
    this.#cacheDir = path.join(dataDir, "video-posters");
  }

  async extract(source: VideoPosterSource): Promise<VideoPosterPayload | undefined> {
    const key = createHash("sha256")
      .update(`${source.absolutePath}|${source.updatedAt}|${String(source.byteSize)}`)
      .digest("hex");

    const cached = await this.#readCached(key, source.name);
    if (cached) return cached;

    const existing = this.#inFlight.get(key);
    if (existing) return existing;

    const task = this.#runBounded(() => this.#generateAndCache(key, source))
      .finally(() => {
        this.#inFlight.delete(key);
      });
    this.#inFlight.set(key, task);
    return task;
  }

  async #runBounded<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= MAX_CONCURRENT_EXTRACTIONS) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    this.#active += 1;
    try {
      return await fn();
    } finally {
      this.#active -= 1;
      const next = this.#waiters.shift();
      if (next) next();
    }
  }

  async #readCached(key: string, originalName: string): Promise<VideoPosterPayload | undefined> {
    const base = originalName.replace(/\.[^.]+$/u, "") || "poster";
    for (const [ext, mime] of [[".jpg", "image/jpeg"], [".png", "image/png"]] as const) {
      const filePath = path.join(this.#cacheDir, `${key}${ext}`);
      try {
        const bytes = await readFile(filePath);
        if (bytes.byteLength > 0) {
          return { bytes, mime, filename: `${base}${ext}` };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      }
    }
    return undefined;
  }

  async #generateAndCache(key: string, source: VideoPosterSource): Promise<VideoPosterPayload | undefined> {
    await mkdir(this.#cacheDir, { recursive: true, mode: 0o700 });
    const workDir = await mkdtemp(path.join(tmpdir(), "council-poster-"));
    try {
      const ffmpeg = resolveFfmpegBinary();
      const jpgTmp = path.join(workDir, `${randomUUID()}.jpg`);
      // 优先取 1.0 秒处画面，避开剪辑片头 0 秒处的黑场淡入；短于 1 秒的视频回落到 0 秒。
      const ok = (await runFfmpegFrame(ffmpeg, source.absolutePath, jpgTmp, "00:00:01"))
        || (await runFfmpegFrame(ffmpeg, source.absolutePath, jpgTmp, "00:00:00"));
      let producedPath: string | undefined;
      let mime = "image/jpeg";
      let ext = ".jpg";
      if (ok) {
        producedPath = jpgTmp;
      } else {
        const ql = await runMacQuickLookFrame(source.absolutePath, workDir);
        if (ql) {
          producedPath = ql.filePath;
          mime = ql.mime;
          ext = ".png";
        }
      }
      if (!producedPath) return undefined;
      const bytes = await readFile(producedPath);
      if (bytes.byteLength === 0) return undefined;
      const cacheTarget = path.join(this.#cacheDir, `${key}${ext}`);
      const stageTarget = `${cacheTarget}.${randomUUID()}.tmp`;
      try {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(stageTarget, bytes, { mode: 0o600 });
        await rename(stageTarget, cacheTarget);
      } catch {
        await rm(stageTarget, { force: true }).catch(() => undefined);
      }
      const base = source.name.replace(/\.[^.]+$/u, "") || "poster";
      return { bytes, mime, filename: `${base}${ext}` };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
