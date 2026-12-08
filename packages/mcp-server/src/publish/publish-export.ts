/**
 * @input  依赖：topic.projectPath、PNG 原始字节流与受控子目录/文件名
 * @output 导出：ExportedCardFile、saveExportedCardPng
 * @pos    把小红书封面/图文工坊在浏览器 Canvas 渲染的高清 PNG 原子落盘到项目 `upload/<folder>/<filename>`，
 *         严格校验 PNG 魔数、大小上限与无符号链接越界，落盘后立即被议题资产与持久化浏览器上传共用
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { CouncilValidationError } from "../errors.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_BYTES = 12 * 1024 * 1024;
const SAFE_SEGMENT = /^[\u4e00-\u9fa5a-zA-Z0-9._-]{1,80}$/u;

export interface ExportedCardFile {
  name: string;
  folderRelativePath: string;
  relativePath: string;
  byteSize: number;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[/\\:*?"<>|]+/gu, "-")
    .replace(/\.{2,}/gu, ".")
    .replace(/^\.+|\.+$/gu, "")
    .slice(0, 72);
  if (!cleaned || !SAFE_SEGMENT.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function assertInsideRoot(rootReal: string, target: string): void {
  const rel = path.relative(rootReal, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CouncilValidationError("导出路径越出当前项目目录边界。");
  }
}

export async function saveExportedCardPng(options: {
  projectPath: string;
  folderName: string;
  fileName: string;
  bytes: Buffer;
}): Promise<ExportedCardFile> {
  const { projectPath, bytes } = options;
  if (!Buffer.isBuffer(bytes) || bytes.byteLength < PNG_MAGIC.byteLength) {
    throw new CouncilValidationError("卡片图片内容为空或格式无效。");
  }
  if (bytes.byteLength > MAX_PNG_BYTES) {
    throw new CouncilValidationError("单张卡片 PNG 超过 12 MB 上限。");
  }
  if (!bytes.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    throw new CouncilValidationError("仅支持导出标准 PNG 图片。");
  }

  const rootStat = await lstat(projectPath).catch(() => undefined);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new CouncilValidationError("当前议题未绑定有效的本机项目目录，无法导出卡片图片。");
  }
  const rootReal = await realpath(projectPath);

  const folderSegment = sanitizeSegment(options.folderName, `小红书组图-${Date.now()}`);
  const rawName = options.fileName.toLowerCase().endsWith(".png")
    ? options.fileName
    : `${options.fileName}.png`;
  const fileSegment = sanitizeSegment(rawName, `card-${Date.now()}.png`);
  const finalName = fileSegment.toLowerCase().endsWith(".png") ? fileSegment : `${fileSegment}.png`;

  const uploadDir = path.join(rootReal, "upload");
  const targetDir = path.join(uploadDir, folderSegment);
  assertInsideRoot(rootReal, targetDir);

  await mkdir(targetDir, { recursive: true });
  const realTargetDir = await realpath(targetDir);
  assertInsideRoot(rootReal, realTargetDir);

  const targetFile = path.join(realTargetDir, finalName);
  assertInsideRoot(rootReal, targetFile);
  const existing = await lstat(targetFile).catch(() => undefined);
  if (existing?.isSymbolicLink()) {
    throw new CouncilValidationError("目标文件是符号链接，已拒绝覆盖。");
  }

  const tempFile = path.join(realTargetDir, `.council-card-${randomUUID()}.tmp`);
  await writeFile(tempFile, bytes, { mode: 0o644 });
  await rename(tempFile, targetFile);

  const folderRelativePath = path.posix.join("upload", folderSegment);
  const relativePath = path.posix.join(folderRelativePath, finalName);
  return {
    name: finalName,
    folderRelativePath,
    relativePath,
    byteSize: bytes.byteLength,
  };
}
