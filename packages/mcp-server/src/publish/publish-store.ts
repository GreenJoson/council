/**
 * @input  依赖：dataDir 与 publish-catalog 类型
 * @output 导出：PublishTaskRecord、PublishTaskStatus、CreatePublishTaskInput、UpdatePublishTaskInput、PublishTaskStore
 * @pos    多平台内容发布任务的本地持久化存储（原子落盘到 <dataDir>/publish-tasks.json）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  PublishContentMode,
  PublishPlatformId,
  PublishSubmitMode,
} from "./publish-catalog.js";

export type PublishTaskStatus =
  | "draft"
  | "running"
  | "needs_login"
  | "ready_to_publish"
  | "draft_saved"
  | "failed";

export interface PublishMediaRef {
  /** 项目相对路径（优先）或资产库 assetId。 */
  relativePath?: string;
  assetId?: string;
  name: string;
  kind: "video" | "image";
}

export interface PublishTaskRecord {
  id: string;
  topicId: string;
  projectPath?: string;
  platformId: PublishPlatformId;
  mode: PublishContentMode;
  submitMode: PublishSubmitMode;
  media: PublishMediaRef[];
  cover?: PublishMediaRef;
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
  status: PublishTaskStatus;
  lastMessage?: string;
  lastUrl?: string;
  uploadedFiles?: number;
  filledFields?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreatePublishTaskInput {
  topicId: string;
  projectPath?: string;
  platformId: PublishPlatformId;
  mode: PublishContentMode;
  submitMode: PublishSubmitMode;
  media: PublishMediaRef[];
  cover?: PublishMediaRef;
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
}

export interface UpdatePublishTaskInput {
  mode?: PublishContentMode;
  submitMode?: PublishSubmitMode;
  media?: PublishMediaRef[];
  cover?: PublishMediaRef | null;
  title?: string;
  shortTitle?: string;
  description?: string;
  tags?: string[];
  collectionHint?: string;
  status?: PublishTaskStatus;
  lastMessage?: string;
  lastUrl?: string;
  uploadedFiles?: number;
  filledFields?: string[];
}

interface PublishTaskFile {
  version: 1;
  tasks: PublishTaskRecord[];
}

const MAX_TASKS_STORED = 400;

export class PublishTaskStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, "publish-tasks.json");
  }

  #readAll(): PublishTaskRecord[] {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PublishTaskFile>;
      if (!Array.isArray(parsed.tasks)) return [];
      return parsed.tasks;
    } catch {
      return [];
    }
  }

  #writeAll(tasks: PublishTaskRecord[]): void {
    const trimmed = tasks.slice(0, MAX_TASKS_STORED);
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `.publish-tasks.${randomUUID()}.tmp`);
    const payload: PublishTaskFile = { version: 1, tasks: trimmed };
    writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.filePath);
  }

  listByTopic(topicId: string): PublishTaskRecord[] {
    return this.#readAll().filter((task) => task.topicId === topicId);
  }

  get(taskId: string): PublishTaskRecord | undefined {
    return this.#readAll().find((task) => task.id === taskId);
  }

  create(input: CreatePublishTaskInput): PublishTaskRecord {
    const now = new Date().toISOString();
    const record: PublishTaskRecord = {
      id: `pub_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      topicId: input.topicId,
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
      platformId: input.platformId,
      mode: input.mode,
      submitMode: input.submitMode,
      media: input.media,
      ...(input.cover ? { cover: input.cover } : {}),
      title: input.title,
      ...(input.shortTitle ? { shortTitle: input.shortTitle } : {}),
      description: input.description,
      tags: input.tags,
      ...(input.collectionHint ? { collectionHint: input.collectionHint } : {}),
      status: "draft",
      createdAt: now,
      updatedAt: now,
    };
    const existing = this.#readAll();
    this.#writeAll([record, ...existing]);
    return record;
  }

  update(taskId: string, patch: UpdatePublishTaskInput): PublishTaskRecord | undefined {
    const all = this.#readAll();
    const index = all.findIndex((item) => item.id === taskId);
    if (index < 0) return undefined;
    const current = all[index]!;
    const next: PublishTaskRecord = {
      ...current,
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.submitMode !== undefined ? { submitMode: patch.submitMode } : {}),
      ...(patch.media !== undefined ? { media: patch.media } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.shortTitle !== undefined ? { shortTitle: patch.shortTitle || undefined } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.collectionHint !== undefined ? { collectionHint: patch.collectionHint || undefined } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
      ...(patch.lastUrl !== undefined ? { lastUrl: patch.lastUrl } : {}),
      ...(patch.uploadedFiles !== undefined ? { uploadedFiles: patch.uploadedFiles } : {}),
      ...(patch.filledFields !== undefined ? { filledFields: patch.filledFields } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.cover === null) {
      delete next.cover;
    } else if (patch.cover !== undefined) {
      next.cover = patch.cover;
    }
    all[index] = next;
    this.#writeAll(all);
    return next;
  }

  delete(taskId: string): boolean {
    const all = this.#readAll();
    const next = all.filter((item) => item.id !== taskId);
    if (next.length === all.length) return false;
    this.#writeAll(next);
    return true;
  }
}
