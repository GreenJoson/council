/**
 * @input  依赖：CouncilDatabase、AssetService、MediaSettingsStore、image-generator、video-generator 与 prompt-enhancer
 * @output 导出：MediaStudioService（含全局/单项目并发上限 429、活跃任务计数 activeTaskCount、优雅中止停机 shutdown、闭环挂接）与 MediaRateLimitError
 * @pos    后端多模态创作工坊门面：生成产物经 AssetService 安全嗅探入库后，自动挂接关联决策/任务并回写产品工作流轮次
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { randomUUID } from "node:crypto";
import type { AssetService } from "../assets/asset-service.js";
import type { CodexRuntime } from "../codex-runtime.js";
import type { CouncilDatabase } from "../database.js";
import { CouncilConflictError, CouncilNotFoundError, CouncilValidationError } from "../errors.js";
import { normalizeProjectPath } from "../project-path.js";
import type { Asset } from "../types.js";
import { generateImageBytes } from "./image-generator.js";
import type {
  EnhanceMediaPromptInput,
  EnhancedMediaPrompt,
  GenerateMediaInput,
  MediaClosedLoopBinding,
  MediaConnectionTestResult,
  MediaGenerationJob,
  MediaModality,
  MediaSettingsSnapshot,
  UpdateMediaSettingsInput,
} from "./media-catalog.js";
import type { DnsLookupAllFn } from "./media-http-utils.js";
import type { MediaExecutionSnapshot, MediaSettingsStore } from "./media-settings-store.js";
import { enhanceMediaPrompt, type PromptEnhancerAgentPort } from "./prompt-enhancer.js";
import { generateVideoBytes } from "./video-generator.js";

const MAX_RETAINED_TERMINAL_JOBS = 100;
const DEFAULT_MAX_ACTIVE_TOTAL = 6;
const DEFAULT_MAX_ACTIVE_PER_PROJECT = 3;
const SHORT_SYNC_WAIT_MS = 1_500;

export class MediaRateLimitError extends Error {
  override readonly name = "MediaRateLimitError";
  constructor(message: string) {
    super(message);
  }
}

interface ManagedJob {
  record: MediaGenerationJob;
  controller: AbortController;
  settled: Promise<void>;
}

function localDateIso(): string {
  const now = new Date();
  return `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export class MediaStudioService {
  readonly #database: CouncilDatabase;
  readonly #assets: AssetService;
  readonly #settings: MediaSettingsStore;
  readonly #agents?: PromptEnhancerAgentPort;
  readonly #codexRuntime?: CodexRuntime;
  readonly #dnsLookup?: DnsLookupAllFn;
  readonly #maxAssetBytes: number;
  readonly #pollIntervalMs?: number;
  readonly #maxActiveTotal: number;
  readonly #maxActivePerProject: number;
  readonly #jobs = new Map<string, ManagedJob>();
  readonly #activeJobIds = new Set<string>();
  #shuttingDown = false;

  constructor(deps: {
    database: CouncilDatabase;
    assets: AssetService;
    settings: MediaSettingsStore;
    maxAssetBytes: number;
    agents?: PromptEnhancerAgentPort;
    codexRuntime?: CodexRuntime;
    dnsLookup?: DnsLookupAllFn;
    pollIntervalMs?: number;
    maxActiveTotal?: number;
    maxActivePerProject?: number;
  }) {
    this.#database = deps.database;
    this.#assets = deps.assets;
    this.#settings = deps.settings;
    this.#maxAssetBytes = deps.maxAssetBytes;
    this.#agents = deps.agents;
    this.#codexRuntime = deps.codexRuntime;
    this.#dnsLookup = deps.dnsLookup;
    this.#pollIntervalMs = deps.pollIntervalMs;
    this.#maxActiveTotal = deps.maxActiveTotal ?? DEFAULT_MAX_ACTIVE_TOTAL;
    this.#maxActivePerProject = deps.maxActivePerProject ?? DEFAULT_MAX_ACTIVE_PER_PROJECT;
  }

  /** 正在运行或排队的多模态任务数；供后台服务保活与停止门禁查询。 */
  get activeTaskCount(): number {
    return this.#activeJobIds.size;
  }

  /** 服务停止时中止全部进行中的多模态请求并有界等待收尾，防止关闭数据库后仍有异步写入。 */
  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.#shuttingDown = true;
    const activePromises: Promise<void>[] = [];
    for (const id of this.#activeJobIds) {
      const managed = this.#jobs.get(id);
      if (!managed) continue;
      managed.controller.abort(new Error("服务正在关闭，多模态生成任务已中止。"));
      activePromises.push(managed.settled);
    }
    if (activePromises.length === 0) return;
    await Promise.race([
      Promise.allSettled(activePromises).then(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(100, timeoutMs));
        timer.unref?.();
      }),
    ]);
  }

  async getSettings(): Promise<MediaSettingsSnapshot> {
    return await this.#settings.snapshot();
  }

  async updateSettings(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot> {
    return await this.#settings.update(input);
  }

  async testConnection(modality: MediaModality): Promise<MediaConnectionTestResult> {
    return await this.#settings.testConnection(modality);
  }

  async enhancePrompt(input: EnhanceMediaPromptInput): Promise<EnhancedMediaPrompt> {
    const promptAssistant = await this.#settings.promptAssistantSnapshot();
    return await enhanceMediaPrompt({
      database: this.#database,
      input,
      preferredAgentId: promptAssistant.preferredAgentId,
      defaultLanguage: promptAssistant.defaultLanguage,
      agents: this.#agents,
    });
  }

  async startGeneration(input: GenerateMediaInput): Promise<MediaGenerationJob> {
    if (this.#shuttingDown) {
      throw new CouncilConflictError("服务正在停止，无法发起新的生图或生视频任务。");
    }
    const projectPath = normalizeProjectPath(input.projectPath);
    if (!projectPath) {
      throw new CouncilValidationError("生成资产必须归属一个有效的项目目录。");
    }
    const prompt = input.prompt.trim();
    if (!prompt) {
      throw new CouncilValidationError("生成提示词不能为空。");
    }
    const referenceIds = [...new Set(input.referenceAssetIds ?? [])].slice(0, 4);
    for (const refId of referenceIds) {
      const refRecord = this.#database.getAssetRecord(refId);
      if (refRecord.projectPath !== projectPath || refRecord.asset.deletedAt) {
        throw new CouncilValidationError(`参考资产 ${refId} 不属于当前项目或已删除。`);
      }
      if (refRecord.asset.kind !== "image") {
        throw new CouncilValidationError(`参考资产 ${refId} 必须是图像类型。`);
      }
    }

    const paired = await this.#settings.executionSnapshot(input.modality);
    if (this.#shuttingDown) {
      throw new CouncilConflictError("服务正在停止，无法发起新的生图或生视频任务。");
    }
    if (paired.modality === "image" && !paired.settings.enabled) {
      throw new CouncilValidationError("生图功能已停用，请先在设置中开启。");
    }
    if (paired.modality === "video" && !paired.settings.enabled) {
      throw new CouncilValidationError("视频生成功能已停用，请先在设置中开启。");
    }

    // 在 await 完成后同一事件循环 tick 原子校验并占位配额，杜绝 Promise.all 并发越过上限。
    if (this.#activeJobIds.size >= this.#maxActiveTotal) {
      throw new MediaRateLimitError(
        `当前进行中的多模态生成任务已达全局上限（${String(this.#maxActiveTotal)} 个），请等待现有任务完成或取消后再试。`,
      );
    }
    let projectActive = 0;
    for (const id of this.#activeJobIds) {
      if (this.#jobs.get(id)?.record.projectPath === projectPath) {
        projectActive += 1;
      }
    }
    if (projectActive >= this.#maxActivePerProject) {
      throw new MediaRateLimitError(
        `当前项目进行中的生成任务已达上限（${String(this.#maxActivePerProject)} 个），请等待完成后再试。`,
      );
    }

    const now = new Date().toISOString();
    const jobId = `media_job_${randomUUID()}`;
    const controller = new AbortController();
    const record: MediaGenerationJob = {
      id: jobId,
      projectPath,
      modality: input.modality,
      providerTemplateId: paired.settings.templateId,
      model: paired.modality === "video" ? paired.settings.model : (paired.settings.model || "codex-cli"),
      prompt,
      status: "running",
      progressText: input.modality === "video" ? "视频任务已创建，正在请求上游模型…" : "图像任务已创建，正在生成…",
      outputAssets: [],
      createdAt: now,
      updatedAt: now,
    };

    this.#activeJobIds.add(jobId);
    const settled = this.#executeJob(record, controller, {
      ...input,
      projectPath,
      prompt,
      referenceAssetIds: referenceIds,
    }, paired).finally(() => {
      this.#activeJobIds.delete(jobId);
      this.#pruneOldJobs();
    });
    this.#jobs.set(jobId, { record, controller, settled });
    this.#pruneOldJobs();

    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SHORT_SYNC_WAIT_MS);
        timer.unref?.();
      }),
    ]);

    return structuredClone(record);
  }

  getJob(jobId: string): MediaGenerationJob {
    const managed = this.#jobs.get(jobId);
    if (!managed) {
      throw new CouncilNotFoundError(`多模态生成任务 ${jobId} 不存在。`);
    }
    return structuredClone(managed.record);
  }

  listJobs(projectPath: string, limit = 20): readonly MediaGenerationJob[] {
    const normalized = normalizeProjectPath(projectPath);
    if (!normalized) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    return [...this.#jobs.values()]
      .map((item) => item.record)
      .filter((job) => job.projectPath === normalized)
      .reverse()
      .slice(0, safeLimit)
      .map((job) => structuredClone(job));
  }

  cancelJob(jobId: string): MediaGenerationJob {
    const managed = this.#jobs.get(jobId);
    if (!managed) {
      throw new CouncilNotFoundError(`多模态生成任务 ${jobId} 不存在。`);
    }
    if (managed.record.status === "queued" || managed.record.status === "running") {
      managed.controller.abort(new Error("用户已取消生成任务。"));
      managed.record.status = "cancelled";
      managed.record.progressText = "已取消生成";
      managed.record.updatedAt = new Date().toISOString();
    }
    return structuredClone(managed.record);
  }

  async #executeJob(
    record: MediaGenerationJob,
    controller: AbortController,
    request: GenerateMediaInput,
    paired: MediaExecutionSnapshot,
  ): Promise<void> {
    const updateProgress = (text: string): void => {
      if (record.status !== "running" || this.#shuttingDown) return;
      record.progressText = text;
      record.updatedAt = new Date().toISOString();
    };

    try {
      const rawOutputs: Uint8Array[] = [];

      if (paired.modality === "image") {
        const bytesList = await generateImageBytes({
          settings: paired.settings,
          apiKey: paired.apiKey,
          request,
          assets: this.#assets,
          maxAssetBytes: this.#maxAssetBytes,
          codexRuntime: this.#codexRuntime,
          dnsLookup: this.#dnsLookup,
          onProgress: updateProgress,
          signal: controller.signal,
        });
        rawOutputs.push(...bytesList);
      } else {
        const videoBytes = await generateVideoBytes({
          settings: paired.settings,
          apiKey: paired.apiKey,
          request,
          assets: this.#assets,
          maxAssetBytes: this.#maxAssetBytes,
          dnsLookup: this.#dnsLookup,
          ...(this.#pollIntervalMs !== undefined ? { pollIntervalMs: this.#pollIntervalMs } : {}),
          onProgress: updateProgress,
          signal: controller.signal,
        });
        rawOutputs.push(videoBytes);
      }

      if (controller.signal.aborted || this.#shuttingDown) {
        record.status = "cancelled";
        record.progressText = "已取消生成";
        record.updatedAt = new Date().toISOString();
        return;
      }

      const savedAssets: Asset[] = [];
      for (const bytes of rawOutputs) {
        const ingested = await this.#assets.ingestBytes({
          projectPath: request.projectPath,
          bytes,
          origin: { actorId: "human" },
          prompt: request.prompt,
          acceptKinds: [request.modality],
        });
        let latestAsset = ingested.asset;
        if (request.binding?.assetLink) {
          try {
            this.#assets.addLink(
              latestAsset.id,
              request.binding.assetLink.targetKind,
              request.binding.assetLink.targetId,
              request.binding.assetLink.role ?? "output",
            );
            latestAsset = this.#assets.get(latestAsset.id);
          } catch {
            // 目标已删或跨项目时不阻断资产本身入库
          }
        }
        savedAssets.push(latestAsset);
      }

      const attachedToWorkflow = savedAssets[0]
        ? this.#attachToWorkflowRound(request.projectPath, request.modality, request.prompt, savedAssets, request.binding)
        : false;

      record.outputAssets = savedAssets;
      record.workflowRoundAttached = attachedToWorkflow;
      record.status = "succeeded";
      record.progressText = attachedToWorkflow
        ? "生成完成，已入库并自动挂接至当前产品工作流轮次"
        : "生成完成并已写入项目资产库";
      record.updatedAt = new Date().toISOString();
    } catch (error) {
      if (controller.signal.aborted || this.#shuttingDown || record.status === "cancelled") {
        record.status = "cancelled";
        record.progressText = "已取消生成";
        record.updatedAt = new Date().toISOString();
        return;
      }
      record.status = "failed";
      record.error = error instanceof Error ? error.message.slice(0, 300) : "多模态生成失败。";
      record.progressText = "生成失败";
      record.updatedAt = new Date().toISOString();
    }
  }

  #attachToWorkflowRound(
    projectPath: string,
    modality: MediaModality,
    prompt: string,
    savedAssets: readonly Asset[],
    binding?: MediaClosedLoopBinding,
  ): boolean {
    const roundRef = binding?.workflowRound;
    const primary = savedAssets[0];
    if (!roundRef?.roundId || !primary) return false;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const board = this.#database.workflows.read(projectPath);
        const round = board.rounds.find((item) => item.id === roundRef.roundId);
        if (!round || round.stage === "closed") return false;
        const baseTitle = roundRef.entryTitle?.trim() || `${round.product} · ${round.edition}`;
        const title = `${baseTitle} · ${modality === "video" ? "AI 视频" : "AI 视觉稿"}`.slice(0, 220);
        const evidence = prompt.slice(0, 1_500);
        const date = localDateIso();
        const assetIds = savedAssets.map((item) => item.id);
        this.#database.workflows.apply(projectPath, {
          type: "entry",
          roundId: round.id,
          expectedVersion: round.version,
          entry: modality === "video"
            ? {
                id: `wf_media_${randomUUID()}`,
                kind: "video",
                title,
                evidence,
                assetIds,
                date,
              }
            : {
                id: `wf_media_${randomUUID()}`,
                kind: "asset",
                title,
                evidence,
                reference: primary.id,
                assetIds,
                date,
              },
        });
        return true;
      } catch {
        // 版本竞争时重试一次，仍失败不回滚已入库的资产
      }
    }
    return false;
  }

  #pruneOldJobs(): void {
    let terminalCount = 0;
    for (const item of this.#jobs.values()) {
      if (item.record.status !== "running" && item.record.status !== "queued") {
        terminalCount += 1;
      }
    }
    if (terminalCount <= MAX_RETAINED_TERMINAL_JOBS) return;
    for (const [id, item] of this.#jobs) {
      if (terminalCount <= MAX_RETAINED_TERMINAL_JOBS) break;
      if (item.record.status !== "running" && item.record.status !== "queued") {
        this.#jobs.delete(id);
        terminalCount -= 1;
      }
    }
  }
}
