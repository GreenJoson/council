/** 隔离委派的文本编辑工具。精确匹配后原子替换，回执只记录路径与内容指纹。 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { ModelToolCall, ModelToolDefinition } from "./openai-compatible-model-client.js";
import { ReadOnlyToolHostError } from "./read-only-tool-host.js";
import { checkDraftPath, checkDraftContent } from "./workspace-draft-policy.js";

export interface EditReceipt {
  path: string;
  operation: "edited" | "created";
  bytes: number;
  sha256: string;
}

export const EDIT_TOOL = "council_edit_text";
export const editDefinition: ModelToolDefinition = {
  type: "function",
  function: {
    name: EDIT_TOOL,
    description: "在当前工作区精确替换唯一一段原文。oldText 为空时仅可新建文件；可创建父目录。请先读取现有文件再编辑。",
    parameters: {
      type: "object", additionalProperties: false, required: ["path", "oldText", "newText"],
      properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
    },
  },
};

function refuse(message: string): never {
  throw new ReadOnlyToolHostError(message, "edit_rejected");
}

export async function editWorkspaceText(
  root: string, call: ModelToolCall, maxBytes: number, signal?: AbortSignal,
): Promise<EditReceipt> {
  let value: unknown;
  try { value = JSON.parse(call.arguments); } catch { refuse("编辑参数必须是 JSON 对象。"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) refuse("编辑参数必须是对象。");
  const args = value as Record<string, unknown>;
  const { path: name, oldText, newText } = args;
  if (typeof name !== "string" || typeof oldText !== "string" || typeof newText !== "string"
    || Object.keys(args).length !== 3) refuse("编辑参数无效。");
  const parts = name.split("/");
  if (path.isAbsolute(name) || /[\\:\x00-\x1f]/u.test(name) || parts.some(p => !p || p === "." || p === "..")
    || parts.some(p => [".council", ".gitmodules", ".gitattributes"].includes(p.toLowerCase()))) {
    refuse("只能编辑当前工作区中的普通项目文件。");
  }
  try { checkDraftPath(name); checkDraftContent(newText); } catch { refuse("此路径或内容不允许写入。"); }
  if (Buffer.byteLength(newText) > maxBytes) refuse("写入内容超过单文件预算。");
  let parent = root;
  for (const segment of parts.slice(0, -1)) {
    signal?.throwIfAborted();
    parent = path.join(parent, segment);
    if (!oldText) {
      await mkdir(parent).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    }
    if ((await realpath(parent)) !== parent) refuse("不能穿过符号链接编辑文件。");
  }
  const target = path.join(parent, parts.at(-1)!);
  let content: string = newText;
  let mode = 0o644;
  let previous: { dev: number; ino: number; ctimeMs: number } | undefined;
  if (oldText) {
    const info = await lstat(target);
    if (!info.isFile() || info.size > maxBytes) refuse("目标必须是预算内的普通文本文件。");
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes) refuse("目标文件已变化，请重新读取。");
      const original = await file.readFile("utf8");
      try { checkDraftContent(original); } catch { refuse("目标不是可编辑的普通文本。"); }
      const index = original.indexOf(oldText);
      if (index < 0 || index !== original.lastIndexOf(oldText)) refuse("原文缺失或匹配多处，请重新读取并选择唯一片段。");
      content = original.slice(0, index) + newText + original.slice(index + oldText.length);
      mode = stat.mode & 0o777;
      previous = stat;
    } finally { await file.close(); }
  }
  try { checkDraftContent(content); } catch { refuse("结果内容不允许写入。"); }
  if (Buffer.byteLength(content) > maxBytes) refuse("结果超过单文件预算。");
  const temporary = path.join(parent, ".council-edit-" + randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    try { await file.writeFile(content); await file.chmod(mode); } finally { await file.close(); }
    signal?.throwIfAborted();
    if ((await realpath(parent)) !== parent) refuse("目标目录已变化，请重新读取。");
    if (previous) {
      const latest = await lstat(target);
      if (previous.dev !== latest.dev || previous.ino !== latest.ino || previous.ctimeMs !== latest.ctimeMs) {
        refuse("写入前目标已变化，请重新读取文件。");
      }
      await rename(temporary, target);
    } else await link(temporary, target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") refuse("目标已存在；请先读取并提供唯一原文。");
      throw error;
    });
  } finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; }); }
  return { path: name, operation: oldText ? "edited" : "created",
    bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
}
