/**
 * @input  依赖：<dataDir>/media-settings.json 严格 Schema 校验与原子写盘、SecretStore（Keychain 凭据存储）、media-catalog 与 media-http-utils
 * @output 导出：MediaSettingsStore（单进程互斥串行化、credentialId 双射绑定、持久化异常/删除失败/回滚失败跨重启 Fail-Closed 与配对执行快照）及 MediaExecutionSnapshot
 * @pos    多模态生图/生视频配置的持久化安全边界：配置文件与凭据库通过版本化 credentialId 严格一一对应，任何失步、损坏、删除失败或回滚失败一律 Fail-Closed（零上游请求）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import type { CodexRuntime } from "../codex-runtime.js";
import { CouncilConflictError, CouncilValidationError } from "../errors.js";
import type { SecretStore } from "../keychain-secret-store.js";
import {
  findImageTemplate,
  findVideoTemplate,
  IMAGE_PROVIDER_TEMPLATE_IDS,
  IMAGE_PROVIDER_TEMPLATES,
  PROMPT_OUTPUT_LANGUAGES,
  VIDEO_PROVIDER_TEMPLATE_IDS,
  VIDEO_PROVIDER_TEMPLATES,
  type ImageGenerationSettings,
  type ImageProviderTemplateId,
  type MediaConnectionTestResult,
  type MediaModality,
  type MediaSettingsSnapshot,
  type PromptAssistantSettings,
  type UpdateMediaSettingsInput,
  type VideoGenerationSettings,
  type VideoProviderTemplateId,
} from "./media-catalog.js";
import {
  normalizeProviderBaseUrl,
  probeProviderHttpStatus,
  type DnsLookupAllFn,
} from "./media-http-utils.js";

const IMAGE_SECRET_ACCOUNT = "media:image";
const VIDEO_SECRET_ACCOUNT = "media:video";
const PROBE_TIMEOUT_MS = 8_000;

export type MediaExecutionSnapshot =
  | { modality: "image"; settings: ImageGenerationSettings; apiKey?: string }
  | { modality: "video"; settings: VideoGenerationSettings; apiKey?: string };

interface StoredImageSection extends Omit<ImageGenerationSettings, "hasApiKey"> {
  credentialId: string | null;
}

interface StoredVideoSection extends Omit<VideoGenerationSettings, "hasApiKey"> {
  credentialId: string | null;
}

interface StoredMediaDocument {
  schemaVersion: 1;
  image: StoredImageSection;
  video: StoredVideoSection;
  promptAssistant: PromptAssistantSettings;
  updatedAt?: string;
}

const storedMediaDocumentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  image: z.strictObject({
    enabled: z.boolean(),
    templateId: z.enum(IMAGE_PROVIDER_TEMPLATE_IDS),
    baseUrl: z.string().max(500),
    model: z.string().max(200),
    defaultSize: z.string().regex(/^\d{3,4}x\d{3,4}$/u),
    quality: z.enum(["standard", "hd", "high"]),
    transparentBackground: z.boolean(),
    credentialId: z.string().min(1).max(128).nullable(),
  }),
  video: z.strictObject({
    enabled: z.boolean(),
    templateId: z.enum(VIDEO_PROVIDER_TEMPLATE_IDS),
    baseUrl: z.string().min(1).max(500),
    model: z.string().min(1).max(200),
    aspectRatio: z.enum(["16:9", "9:16", "1:1"]),
    resolution: z.enum(["720p", "1080p"]),
    durationSeconds: z.int().min(2).max(30),
    credentialId: z.string().min(1).max(128).nullable(),
  }),
  promptAssistant: z.strictObject({
    preferredAgentId: z.string().max(128),
    defaultLanguage: z.enum(PROMPT_OUTPUT_LANGUAGES),
  }),
  updatedAt: z.string().max(64).optional(),
});

const packedSecretEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  credentialId: z.string().min(1).max(128),
  origin: z.string().min(1).max(256),
  apiKey: z.string().min(1).max(4_096),
});

interface UnpackedSecret {
  credentialId: string;
  origin: string;
  apiKey: string;
}

function originOfUrl(rawUrl: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return undefined;
  }
}

function packSecretEnvelope(credentialId: string, baseUrl: string, apiKey: string): string {
  const origin = originOfUrl(baseUrl);
  if (!origin) {
    throw new CouncilValidationError("绑定 API Key 时必须具备合法的网关地址。");
  }
  return JSON.stringify({ v: 1, credentialId, origin, apiKey });
}

function unpackSecretEnvelope(raw: string | undefined): UnpackedSecret | "invalid" | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = packedSecretEnvelopeSchema.parse(JSON.parse(raw));
    return { credentialId: parsed.credentialId, origin: parsed.origin, apiKey: parsed.apiKey };
  } catch {
    return "invalid";
  }
}

function verifySecretBijection(
  expectedCredentialId: string | null,
  expectedBaseUrl: string,
  rawSecret: string | undefined,
): { ok: true; apiKey?: string } | { ok: false } {
  if (expectedCredentialId === null) {
    return rawSecret === undefined ? { ok: true } : { ok: false };
  }
  const expectedOrigin = originOfUrl(expectedBaseUrl);
  const unpacked = unpackSecretEnvelope(rawSecret);
  if (
    !expectedOrigin
    || !unpacked
    || unpacked === "invalid"
    || unpacked.credentialId !== expectedCredentialId
    || unpacked.origin !== expectedOrigin
  ) {
    return { ok: false };
  }
  return { ok: true, apiKey: unpacked.apiKey };
}

type PersistedDocumentState =
  | { status: "ok"; doc: StoredMediaDocument }
  | { status: "missing" }
  | { status: "corrupted"; reason: string };

function defaultDocument(): StoredMediaDocument {
  return {
    schemaVersion: 1,
    image: {
      enabled: true,
      templateId: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-image-1",
      defaultSize: "1024x1024",
      quality: "high",
      transparentBackground: false,
      credentialId: null,
    },
    video: {
      enabled: true,
      templateId: "volcengine-seedance",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: "doubao-seedance-1-0-pro-250528",
      aspectRatio: "16:9",
      resolution: "720p",
      durationSeconds: 5,
      credentialId: null,
    },
    promptAssistant: {
      preferredAgentId: "",
      defaultLanguage: "bilingual",
    },
  };
}

function validateStoredDocument(raw: unknown): StoredMediaDocument {
  const parsed = storedMediaDocumentSchema.parse(raw);
  const imageBaseUrl = parsed.image.templateId === "codex-cli"
    ? ""
    : normalizeProviderBaseUrl(parsed.image.baseUrl, "生图 Base URL");
  if (parsed.image.templateId === "codex-cli" && (parsed.image.baseUrl !== "" || parsed.image.credentialId !== null)) {
    throw new Error("codex-cli 模板不应包含远程 Base URL 或凭据绑定。");
  }
  const imageModel = parsed.image.model.trim();
  if (parsed.image.templateId !== "codex-cli" && !imageModel) {
    throw new Error("生图模型名称不能为空。");
  }
  const videoBaseUrl = normalizeProviderBaseUrl(parsed.video.baseUrl, "视频生成 Base URL");
  const videoModel = parsed.video.model.trim();
  if (!videoModel) {
    throw new Error("视频模型名称不能为空。");
  }
  return {
    schemaVersion: 1,
    image: {
      ...parsed.image,
      baseUrl: imageBaseUrl,
      model: imageModel,
    },
    video: {
      ...parsed.video,
      baseUrl: videoBaseUrl,
      model: videoModel,
    },
    promptAssistant: {
      preferredAgentId: parsed.promptAssistant.preferredAgentId.trim(),
      defaultLanguage: parsed.promptAssistant.defaultLanguage,
    },
    ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}),
  };
}

function publicImageSettings(section: StoredImageSection, hasApiKey: boolean): ImageGenerationSettings {
  const { credentialId: _credentialId, ...rest } = section;
  return { ...rest, hasApiKey };
}

function publicVideoSettings(section: StoredVideoSection, hasApiKey: boolean): VideoGenerationSettings {
  const { credentialId: _credentialId, ...rest } = section;
  return { ...rest, hasApiKey };
}

function sameOrigin(urlA: string, urlB: string): boolean {
  if (!urlA || !urlB) return urlA === urlB;
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

export class MediaSettingsStore {
  readonly #filePath: string;
  readonly #secrets: SecretStore;
  readonly #codexRuntime?: CodexRuntime;
  readonly #dnsLookup?: DnsLookupAllFn;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    dataDir: string;
    secrets: SecretStore;
    codexRuntime?: CodexRuntime;
    dnsLookup?: DnsLookupAllFn;
  }) {
    this.#filePath = path.join(options.dataDir, "media-settings.json");
    this.#secrets = options.secrets;
    this.#codexRuntime = options.codexRuntime;
    this.#dnsLookup = options.dnsLookup;
  }

  async #withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  #readRawState(): PersistedDocumentState {
    let rawText: string;
    try {
      rawText = readFileSync(this.#filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing" };
      }
      return {
        status: "corrupted",
        reason: "多模态配置文件不可读取，已拒绝回退默认网关以防 API Key 泄露。",
      };
    }

    try {
      const parsed: unknown = JSON.parse(rawText);
      const doc = validateStoredDocument(parsed);
      return { status: "ok", doc };
    } catch {
      return {
        status: "corrupted",
        reason: "多模态配置文件已损坏或 Schema 校验未通过，已拒绝回退默认网关以防 API Key 泄露；请重新保存完整配置或清除旧密钥。",
      };
    }
  }

  /**
   * Fail-Closed 读取已验证文档及经 credentialId 双射核验的配对密钥：
   * - 配置文件损坏/不可读 → 抛 CouncilConflictError（409）；
   * - SecretStore 读取抛错 → 抛 CouncilConflictError（409）；
   * - 配置文件缺失但 SecretStore 仍有任一密钥 → 抛 CouncilConflictError（409）；
   * - 配置文件 credentialId 与 SecretStore 封装 credentialId 不一致（如写盘失败且回滚失败后重启）→ 抛 CouncilConflictError（409）；
   * - 仅当配置文件缺失且 SecretStore 明确为空时，才允许返回默认配置。
   */
  async #loadVerifiedStateUnlocked(): Promise<{
    doc: StoredMediaDocument;
    imageApiKey?: string;
    videoApiKey?: string;
  }> {
    const state = this.#readRawState();
    if (state.status === "corrupted") {
      throw new CouncilConflictError(state.reason);
    }

    let rawImageSecret: string | undefined;
    let rawVideoSecret: string | undefined;
    try {
      [rawImageSecret, rawVideoSecret] = await Promise.all([
        this.#secrets.get(IMAGE_SECRET_ACCOUNT),
        this.#secrets.get(VIDEO_SECRET_ACCOUNT),
      ]);
    } catch {
      throw new CouncilConflictError(
        "无法确认系统凭据库中的多模态密钥状态，已拒绝加载配置以防密钥泄露。",
      );
    }

    if (state.status === "missing") {
      if (rawImageSecret !== undefined || rawVideoSecret !== undefined) {
        throw new CouncilConflictError(
          "多模态配置文件缺失但系统凭据库仍存有历史 API Key，已拒绝回退默认网关以防密钥串号泄露；请重新保存目标网关与密钥或清除旧密钥。",
        );
      }
      return { doc: defaultDocument() };
    }

    const imgCheck = verifySecretBijection(state.doc.image.credentialId, state.doc.image.baseUrl, rawImageSecret);
    const vidCheck = verifySecretBijection(state.doc.video.credentialId, state.doc.video.baseUrl, rawVideoSecret);
    if (!imgCheck.ok || !vidCheck.ok) {
      throw new CouncilConflictError(
        "多模态配置文件与系统凭据库版本不一致，已进入 Fail-Closed 安全锁定状态以防密钥泄露；请重新保存目标网关与密钥或清除旧密钥。",
      );
    }

    return {
      doc: state.doc,
      ...(imgCheck.apiKey ? { imageApiKey: imgCheck.apiKey } : {}),
      ...(vidCheck.apiKey ? { videoApiKey: vidCheck.apiKey } : {}),
    };
  }

  #writeDocument(doc: StoredMediaDocument): void {
    const dir = path.dirname(this.#filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, `.media-settings.${randomUUID()}.tmp`);
    writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, this.#filePath);
  }

  async snapshot(): Promise<MediaSettingsSnapshot> {
    return await this.#withLock(async () => await this.#snapshotUnlocked());
  }

  /** 仅读取非敏感提示词助手偏好，供提示词润色在未配置多模态密钥时无损使用。 */
  async promptAssistantSnapshot(): Promise<PromptAssistantSettings> {
    return await this.#withLock(async () => {
      const state = this.#readRawState();
      if (state.status === "ok") {
        return { ...state.doc.promptAssistant };
      }
      return { ...defaultDocument().promptAssistant };
    });
  }

  /**
   * 在同一 #withLock 互斥区内原子读取经过 credentialId 双射核验的配置与对应 API Key。
   */
  async executionSnapshot(modality: "image"): Promise<{ modality: "image"; settings: ImageGenerationSettings; apiKey?: string }>;
  async executionSnapshot(modality: "video"): Promise<{ modality: "video"; settings: VideoGenerationSettings; apiKey?: string }>;
  async executionSnapshot(modality: MediaModality): Promise<MediaExecutionSnapshot>;
  async executionSnapshot(modality: MediaModality): Promise<MediaExecutionSnapshot> {
    return await this.#withLock(async () => {
      const { doc, imageApiKey, videoApiKey } = await this.#loadVerifiedStateUnlocked();
      if (modality === "image") {
        const effectiveKey = (!doc.image.enabled || doc.image.templateId === "codex-cli")
          ? undefined
          : imageApiKey;
        return {
          modality: "image",
          settings: publicImageSettings(doc.image, Boolean(imageApiKey)),
          ...(effectiveKey ? { apiKey: effectiveKey } : {}),
        };
      }
      const effectiveKey = doc.video.enabled ? videoApiKey : undefined;
      return {
        modality: "video",
        settings: publicVideoSettings(doc.video, Boolean(videoApiKey)),
        ...(effectiveKey ? { apiKey: effectiveKey } : {}),
      };
    });
  }

  async #snapshotUnlocked(): Promise<MediaSettingsSnapshot> {
    const { doc, imageApiKey, videoApiKey } = await this.#loadVerifiedStateUnlocked();
    return {
      image: publicImageSettings(doc.image, Boolean(imageApiKey)),
      video: publicVideoSettings(doc.video, Boolean(videoApiKey)),
      promptAssistant: { ...doc.promptAssistant },
      catalog: {
        imageTemplates: IMAGE_PROVIDER_TEMPLATES,
        videoTemplates: VIDEO_PROVIDER_TEMPLATES,
      },
      ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
    };
  }

  async update(input: UpdateMediaSettingsInput): Promise<MediaSettingsSnapshot> {
    return await this.#withLock(async () => {
      if (input.image?.apiKey?.trim() && input.image?.clearApiKey) {
        throw new CouncilValidationError("不能同时设置和清除生图 API Key。");
      }
      if (input.video?.apiKey?.trim() && input.video?.clearApiKey) {
        throw new CouncilValidationError("不能同时设置和清除视频 API Key。");
      }

      const rawState = this.#readRawState();
      let prevImageRaw: string | undefined;
      let prevVideoRaw: string | undefined;
      try {
        [prevImageRaw, prevVideoRaw] = await Promise.all([
          this.#secrets.get(IMAGE_SECRET_ACCOUNT),
          this.#secrets.get(VIDEO_SECRET_ACCOUNT),
        ]);
      } catch {
        throw new CouncilConflictError("无法读取系统凭据库状态，已拒绝更新多模态配置以防密钥错配。");
      }

      const imageConsistent = rawState.status === "ok"
        ? verifySecretBijection(rawState.doc.image.credentialId, rawState.doc.image.baseUrl, prevImageRaw).ok
        : prevImageRaw === undefined;
      const videoConsistent = rawState.status === "ok"
        ? verifySecretBijection(rawState.doc.video.credentialId, rawState.doc.video.baseUrl, prevVideoRaw).ok
        : prevVideoRaw === undefined;

      if (rawState.status === "corrupted" && !input.image && !input.video) {
        throw new CouncilConflictError(rawState.reason);
      }

      // 任何模态处于配置损坏、文件丢失带密钥或 credentialId 失步状态时，必须显式重绑（baseUrl + apiKey）或清除旧密钥后才能写入
      if (!imageConsistent) {
        const rebindsOrClearsImage = Boolean(
          input.image?.clearApiKey
          || input.image?.templateId === "codex-cli"
          || (input.image?.baseUrl?.trim() && input.image?.apiKey?.trim()),
        );
        if (!rebindsOrClearsImage) {
          throw new CouncilConflictError(
            "生图配置与系统凭据库状态不一致（文件缺失、损坏或密钥暂不可读）；请显式重填生图 Base URL 与 API Key，或清除旧密钥后再保存。",
          );
        }
      }

      if (!videoConsistent) {
        const rebindsOrClearsVideo = Boolean(
          input.video?.clearApiKey
          || (input.video?.baseUrl?.trim() && input.video?.apiKey?.trim()),
        );
        if (!rebindsOrClearsVideo) {
          throw new CouncilConflictError(
            "视频配置与系统凭据库状态不一致（文件缺失、损坏或密钥暂不可读）；请显式重填视频 Base URL 与 API Key，或清除旧密钥后再保存。",
          );
        }
      }

      const baseDoc = rawState.status === "ok" ? rawState.doc : defaultDocument();
      const nextDoc: StoredMediaDocument = structuredClone(baseDoc);
      if (rawState.status !== "ok") {
        // 故障恢复时，未重设密钥的模态不得凭空携带无效 credentialId
        nextDoc.image.credentialId = null;
        nextDoc.video.credentialId = null;
      }

      const existingImgHasKey = prevImageRaw !== undefined;
      const existingVidHasKey = prevVideoRaw !== undefined;
      let clearImageSecret = Boolean(input.image?.clearApiKey);
      const setImageSecretValue = input.image?.apiKey?.trim() || undefined;
      const clearVideoSecret = Boolean(input.video?.clearApiKey);
      const setVideoSecretValue = input.video?.apiKey?.trim() || undefined;

      // 1. 先完整校验全部字段与域名切换约束，任何校验错误绝不改动密钥或磁盘
      if (input.image) {
        const nextTemplateId: ImageProviderTemplateId = input.image.templateId ?? nextDoc.image.templateId;
        const template = findImageTemplate(nextTemplateId);
        const rawBaseUrl = input.image.baseUrl !== undefined ? input.image.baseUrl : nextDoc.image.baseUrl;
        const baseUrl = nextTemplateId === "codex-cli"
          ? ""
          : normalizeProviderBaseUrl(rawBaseUrl || template.defaultBaseUrl, "生图 Base URL");
        if (
          rawState.status === "ok"
          && (existingImgHasKey || baseDoc.image.credentialId !== null)
          && nextTemplateId !== "codex-cli"
          && !sameOrigin(baseUrl, baseDoc.image.baseUrl)
          && !setImageSecretValue
          && !clearImageSecret
        ) {
          throw new CouncilValidationError("切换生图服务网关域名时，请同时填写新网关的 API Key 或清除旧密钥。");
        }
        if (nextTemplateId === "codex-cli") {
          clearImageSecret = true;
        }
        const model = (input.image.model !== undefined ? input.image.model : nextDoc.image.model).trim();
        if (nextTemplateId !== "codex-cli" && !model) {
          throw new CouncilValidationError("请填写生图模型名称。");
        }
        const defaultSize = (input.image.defaultSize ?? nextDoc.image.defaultSize).trim() || "1024x1024";
        if (!/^\d{3,4}x\d{3,4}$/u.test(defaultSize)) {
          throw new CouncilValidationError("生图默认尺寸格式需形如 1024x1024。");
        }
        const nextImageCredentialId = clearImageSecret
          ? null
          : setImageSecretValue
            ? `imgcred_${randomUUID()}`
            : nextDoc.image.credentialId;
        nextDoc.image = {
          enabled: input.image.enabled ?? nextDoc.image.enabled,
          templateId: nextTemplateId,
          baseUrl,
          model,
          defaultSize,
          quality: input.image.quality ?? nextDoc.image.quality,
          transparentBackground: input.image.transparentBackground ?? nextDoc.image.transparentBackground,
          credentialId: nextImageCredentialId,
        };
      }

      if (input.video) {
        const nextTemplateId: VideoProviderTemplateId = input.video.templateId ?? nextDoc.video.templateId;
        const template = findVideoTemplate(nextTemplateId);
        const rawBaseUrl = input.video.baseUrl !== undefined ? input.video.baseUrl : nextDoc.video.baseUrl;
        const baseUrl = normalizeProviderBaseUrl(rawBaseUrl || template.defaultBaseUrl, "视频生成 Base URL");
        if (
          rawState.status === "ok"
          && (existingVidHasKey || baseDoc.video.credentialId !== null)
          && !sameOrigin(baseUrl, baseDoc.video.baseUrl)
          && !setVideoSecretValue
          && !clearVideoSecret
        ) {
          throw new CouncilValidationError("切换视频生成网关域名时，请同时填写新网关的 API Key 或清除旧密钥。");
        }
        const model = (input.video.model !== undefined ? input.video.model : nextDoc.video.model).trim();
        if (!model) {
          throw new CouncilValidationError("请填写视频生成模型名称。");
        }
        const durationSeconds = input.video.durationSeconds ?? nextDoc.video.durationSeconds;
        if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 2 || durationSeconds > 30) {
          throw new CouncilValidationError("视频默认时长需在 2–30 秒之间。");
        }
        const nextVideoCredentialId = clearVideoSecret
          ? null
          : setVideoSecretValue
            ? `vidcred_${randomUUID()}`
            : nextDoc.video.credentialId;
        nextDoc.video = {
          enabled: input.video.enabled ?? nextDoc.video.enabled,
          templateId: nextTemplateId,
          baseUrl,
          model,
          aspectRatio: input.video.aspectRatio ?? nextDoc.video.aspectRatio,
          resolution: input.video.resolution ?? nextDoc.video.resolution,
          durationSeconds,
          credentialId: nextVideoCredentialId,
        };
      }

      if (input.promptAssistant) {
        nextDoc.promptAssistant = {
          preferredAgentId: (input.promptAssistant.preferredAgentId ?? nextDoc.promptAssistant.preferredAgentId).trim(),
          defaultLanguage: input.promptAssistant.defaultLanguage ?? nextDoc.promptAssistant.defaultLanguage,
        };
      }

      // 2. 执行凭据写入/删除并严格核查 delete 返回值；写盘失败时补偿回滚，回滚失败绝不静默吞掉且跨重启靠 credentialId 失步自动锁定
      let imageSecretMutated = false;
      let videoSecretMutated = false;

      try {
        if (clearImageSecret) {
          if (existingImgHasKey) {
            let deleted = false;
            try {
              deleted = await this.#secrets.delete(IMAGE_SECRET_ACCOUNT);
            } catch {
              throw new CouncilConflictError("系统凭据库删除旧生图 API Key 时发生故障，已拒绝更新配置以防密钥跨供应商泄露。");
            }
            if (!deleted) {
              throw new CouncilConflictError("系统凭据库未能删除旧生图 API Key，已拒绝更新配置以防密钥跨供应商泄露。");
            }
            imageSecretMutated = true;
          }
        } else if (setImageSecretValue && nextDoc.image.credentialId) {
          await this.#secrets.set(
            IMAGE_SECRET_ACCOUNT,
            packSecretEnvelope(nextDoc.image.credentialId, nextDoc.image.baseUrl, setImageSecretValue),
          );
          imageSecretMutated = true;
        }

        if (clearVideoSecret) {
          if (existingVidHasKey) {
            let deleted = false;
            try {
              deleted = await this.#secrets.delete(VIDEO_SECRET_ACCOUNT);
            } catch {
              throw new CouncilConflictError("系统凭据库删除旧视频 API Key 时发生故障，已拒绝更新配置以防密钥跨供应商泄露。");
            }
            if (!deleted) {
              throw new CouncilConflictError("系统凭据库未能删除旧视频 API Key，已拒绝更新配置以防密钥跨供应商泄露。");
            }
            videoSecretMutated = true;
          }
        } else if (setVideoSecretValue && nextDoc.video.credentialId) {
          await this.#secrets.set(
            VIDEO_SECRET_ACCOUNT,
            packSecretEnvelope(nextDoc.video.credentialId, nextDoc.video.baseUrl, setVideoSecretValue),
          );
          videoSecretMutated = true;
        }

        nextDoc.updatedAt = new Date().toISOString();
        this.#writeDocument(nextDoc);
      } catch (error) {
        let rollbackFailed = false;
        if (imageSecretMutated) {
          try {
            if (prevImageRaw !== undefined) {
              await this.#secrets.set(IMAGE_SECRET_ACCOUNT, prevImageRaw);
            } else {
              const deleted = await this.#secrets.delete(IMAGE_SECRET_ACCOUNT);
              if (!deleted) rollbackFailed = true;
            }
          } catch {
            rollbackFailed = true;
          }
        }
        if (videoSecretMutated) {
          try {
            if (prevVideoRaw !== undefined) {
              await this.#secrets.set(VIDEO_SECRET_ACCOUNT, prevVideoRaw);
            } else {
              const deleted = await this.#secrets.delete(VIDEO_SECRET_ACCOUNT);
              if (!deleted) rollbackFailed = true;
            }
          } catch {
            rollbackFailed = true;
          }
        }
        if (rollbackFailed) {
          throw new CouncilConflictError(
            "多模态配置保存失败，且系统凭据库未能恢复原密钥；配置已通过 credentialId 双射进入跨重启 Fail-Closed 锁定状态，请修复环境后重新保存完整设置或清除密钥。",
          );
        }
        throw error;
      }

      return await this.#snapshotUnlocked();
    });
  }

  async testConnection(modality: MediaModality): Promise<MediaConnectionTestResult> {
    const started = Date.now();
    let paired: MediaExecutionSnapshot;
    try {
      paired = await this.executionSnapshot(modality);
    } catch (error) {
      return {
        modality,
        ok: false,
        summary: error instanceof Error ? `配置安全校验未通过：${error.message.slice(0, 140)}` : "读取多模态配置失败。",
        latencyMs: Date.now() - started,
      };
    }

    if (paired.modality === "image") {
      if (!paired.settings.enabled) {
        return { modality, ok: false, summary: "生图配置当前处于停用状态。", latencyMs: Date.now() - started };
      }
      if (paired.settings.templateId === "codex-cli") {
        if (!this.#codexRuntime) {
          return { modality, ok: false, summary: "当前进程未挂载本机 Codex CLI 运行时。", latencyMs: Date.now() - started };
        }
        const status = await this.#codexRuntime.checkAvailability();
        return {
          modality,
          ok: status.available && status.authenticated && status.imageGeneration.available,
          summary: status.imageGeneration.available
            ? "本机 Codex CLI 生图能力就绪。"
            : `本机 Codex CLI 生图暂不可用（${status.imageGeneration.diagnosticCode ?? "未就绪"}）。`,
          latencyMs: Date.now() - started,
        };
      }
      if (!paired.apiKey) {
        return { modality, ok: false, summary: "尚未保存生图 API Key。", latencyMs: Date.now() - started };
      }
      return await this.#probeHttpGateway(modality, paired.settings.baseUrl, paired.apiKey, started);
    }

    if (!paired.settings.enabled) {
      return { modality, ok: false, summary: "视频生成配置当前处于停用状态。", latencyMs: Date.now() - started };
    }
    if (!paired.apiKey) {
      return { modality, ok: false, summary: "尚未保存视频生成 API Key。", latencyMs: Date.now() - started };
    }
    return await this.#probeHttpGateway(modality, paired.settings.baseUrl, paired.apiKey, started);
  }

  async #probeHttpGateway(
    modality: MediaModality,
    baseUrl: string,
    apiKey: string,
    started: number,
  ): Promise<MediaConnectionTestResult> {
    try {
      const status = await probeProviderHttpStatus({
        baseUrl,
        apiKey,
        timeoutMs: PROBE_TIMEOUT_MS,
        dnsLookup: this.#dnsLookup,
      });
      const latencyMs = Date.now() - started;
      if (status === 401 || status === 403) {
        return { modality, ok: false, summary: `鉴权被拒绝（HTTP ${String(status)}），请检查 API Key。`, latencyMs };
      }
      if (status >= 200 && status < 300) {
        return { modality, ok: true, summary: "网关鉴权与网络连通正常。", latencyMs };
      }
      if (status === 404 || status === 405) {
        return { modality, ok: true, summary: `网关网络可达（HTTP ${String(status)}），生成时按任务端点调用。`, latencyMs };
      }
      return { modality, ok: false, summary: `网关返回异常状态（HTTP ${String(status)}）。`, latencyMs };
    } catch (error) {
      return {
        modality,
        ok: false,
        summary: error instanceof Error ? `连接失败：${error.message.slice(0, 140)}` : "网关网络不可达。",
        latencyMs: Date.now() - started,
      };
    }
  }
}
