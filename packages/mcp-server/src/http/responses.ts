/**
 * @input  依赖：Express Response 与 Zod 校验结果
 * @output 导出：统一 JSON 响应、二进制内联出站（sendInlineBytes，含视频 Range 206 分片）和 HTTP 错误类型
 * @pos    REST 契约与内部错误之间的安全隔离层；资产原图/视频/缩略图与项目图片共用同一套出站响应头
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createReadStream } from "node:fs";
import type { Response } from "express";
import type { ZodIssue } from "zod/v4";

export interface ValidationIssue {
  path: string;
  message: string;
}

export class HttpError extends Error {
  readonly status: number;
  readonly publicMessage: string;
  readonly issues?: ValidationIssue[];

  constructor(status: number, publicMessage: string, issues?: ValidationIssue[]) {
    super(publicMessage);
    this.name = "HttpError";
    this.status = status;
    this.publicMessage = publicMessage;
    this.issues = issues;
  }
}

export function validationIssues(issues: ZodIssue[]): ValidationIssue[] {
  return issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

export function sendSuccess<T>(
  response: Response,
  data: T,
  message = "success",
  status = 200,
): void {
  response.status(status).json({ code: 0, message, data, timestamp: Date.now() });
}

export interface InlineBytesPayload {
  mime: string;
  filename: string;
  bytes: Uint8Array;
}

/** RFC 6266：HTTP 响应头只接受 ASCII，中文/Unicode 文件名通过 filename*=UTF-8'' 编码，避免 Node.js setHeader 抛 ERR_INVALID_CHAR。 */
function formatInlineDisposition(filename: string): string {
  const asciiFallback = filename
    .replace(/["\\\r\n]/gu, "_")
    .replace(/[^\x20-\x7e]/gu, "_")
    || "file";
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** 字节只经这里出站：固定 no-store/nosniff；SVG 沙箱化禁脚本；视频支持 Range 206 拖动播放。 */
export function sendInlineBytes(
  response: Response,
  payload: InlineBytesPayload,
  rangeHeader?: string,
): void {
  response.setHeader("Content-Type", payload.mime);
  response.setHeader("Content-Disposition", formatInlineDisposition(payload.filename));
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (payload.mime === "image/svg+xml") {
    response.setHeader("Content-Security-Policy", "sandbox; script-src 'none'");
  }
  if (payload.mime.startsWith("video/")) {
    response.setHeader("Accept-Ranges", "bytes");
    const total = payload.bytes.byteLength;
    if (rangeHeader && total > 0) {
      const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
      if (!match || (match[1] === "" && match[2] === "")) {
        response.setHeader("Content-Range", `bytes */${String(total)}`);
        response.status(416).end();
        return;
      }
      const start = match[1] === "" ? Math.max(0, total - Number(match[2])) : Number(match[1]);
      const end = match[1] === "" || match[2] === "" ? total - 1 : Math.min(total - 1, Number(match[2]));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
        response.setHeader("Content-Range", `bytes */${String(total)}`);
        response.status(416).end();
        return;
      }
      const slice = payload.bytes.subarray(start, end + 1);
      response.setHeader("Content-Range", `bytes ${String(start)}-${String(end)}/${String(total)}`);
      response.setHeader("Content-Length", String(slice.byteLength));
      response.status(206).end(slice);
      return;
    }
  }
  response.setHeader("Content-Length", String(payload.bytes.byteLength));
  response.status(200).end(payload.bytes);
}

export interface InlineFilePayload {
  mime: string;
  filename: string;
  absolutePath: string;
  byteSize: number;
}

/**
 * 大体积媒体（尤其是 MP4/WebM 视频）按 Range 流式出站，避免把几十 MB 文件整块读进内存；
 * 响应头与 sendInlineBytes 对齐（no-store / nosniff / Accept-Ranges / 206 Partial Content）。
 */
export function sendInlineFile(
  response: Response,
  payload: InlineFilePayload,
  rangeHeader?: string,
): void {
  response.setHeader("Content-Type", payload.mime);
  response.setHeader("Content-Disposition", formatInlineDisposition(payload.filename));
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Accept-Ranges", "bytes");

  const total = payload.byteSize;
  let start = 0;
  let end = total - 1;
  let status = 200;

  if (rangeHeader && total > 0) {
    const match = /^bytes=(\d*)-(\d*)$/iu.exec(rangeHeader.trim());
    if (!match || (match[1] === "" && match[2] === "")) {
      response.setHeader("Content-Range", `bytes */${String(total)}`);
      response.status(416).end();
      return;
    }
    start = match[1] === "" ? Math.max(0, total - Number(match[2])) : Number(match[1]);
    end = match[1] === "" || match[2] === "" ? total - 1 : Math.min(total - 1, Number(match[2]));
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
      response.setHeader("Content-Range", `bytes */${String(total)}`);
      response.status(416).end();
      return;
    }
    status = 206;
    response.setHeader("Content-Range", `bytes ${String(start)}-${String(end)}/${String(total)}`);
  }

  if (total === 0) {
    response.setHeader("Content-Length", "0");
    response.status(200).end();
    return;
  }

  response.setHeader("Content-Length", String(end - start + 1));
  response.status(status);
  const stream = createReadStream(payload.absolutePath, { start, end });
  stream.on("error", () => {
    if (!response.headersSent) {
      response.status(500).end();
    } else {
      response.destroy();
    }
  });
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

export function sendError(
  response: Response,
  status: number,
  message: string,
  issues?: ValidationIssue[],
): void {
  response.status(status).json({
    code: status,
    message,
    ...(issues ? { data: { issues } } : {}),
    timestamp: Date.now(),
  });
}
