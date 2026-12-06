/**
 * @input  依赖：ModelRouterStore、Agent 执行策略、系统 SecretStore、Provider catalog 与可注入连接测试器
 * @output 导出：公开模型路由快照、未删除 Agent 列表、含权限/职责的 Provider/Agent 增删改、配置修订绑定的模型发现/分项诊断和安全凭据操作
 * @pos    HTTP 设置 API、capabilities 与临时适配器工厂之间的模型路由应用服务
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { diagnosticFailure, type AgentProbeResult, type DiscoveredModel, type ProviderModels } from "./model-diagnostics.js";
import { isCustomAvatarId } from "./custom-avatars.js";
import { normalizePersona, type AgentPersona } from "./agent-persona.js";
import { randomUUID } from "node:crypto";
import type { SecretStore } from "./keychain-secret-store.js";
import {
  type AgentDefinition,
  type BrandAsset,
  ModelRouterStore,
  type ProviderProfile,
} from "./model-router-store.js";
import {
  PROVIDER_CATALOG,
  type ProviderCatalogEntry,
  type ProviderProtocol,
} from "./provider-catalog.js";
import {
  AGENT_EXECUTION_ROLES,
  AGENT_PERMISSION_PROFILES,
  canExecute,
  type AgentExecutionRole,
  type AgentPermissionProfile,
} from "./agent-execution-policy.js";

const SLUG_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const MENTION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;
const MAX_NAME_CHARS = 120;
const MAX_MODEL_CHARS = 200;
const MAX_API_KEY_CHARS = 4_096;

export class ModelRouterPublicError extends Error {
  override readonly name = "ModelRouterPublicError";

  constructor(
    readonly status: 400 | 409 | 500,
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new ModelRouterPublicError(400, message);
}

function conflict(message: string): never {
  throw new ModelRouterPublicError(409, message);
}

function compensationFailed(message: string): never {
  throw new ModelRouterPublicError(500, message);
}

export interface PublicProviderProfile extends Omit<ProviderProfile, "credentialRef"> {
  hasApiKey: boolean;
}

export interface ModelRouterSnapshot {
  providers: PublicProviderProfile[];
  agents: AgentDefinition[];
  brands: BrandAsset[];
  catalog: {
    providers: readonly ProviderCatalogEntry[];
  };
}

export interface CreateProviderInput {
  templateId: string;
  slug: string;
  displayName: string;
  baseUrl?: string;
  brandAssetId?: string;
  apiKey?: string;
  active: boolean;
}

export interface UpdateProviderInput {
  displayName: string;
  baseUrl?: string;
  brandAssetId: string;
  active: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface CreateAgentInput {
  persona?: AgentPersona;
  reasoningEffort?: string | null;
  avatarId?: string | null;
  providerId: string;
  slug: string;
  displayName: string;
  model: string;
  mentionAlias: string;
  enabled: boolean;
  permissionProfile?: AgentPermissionProfile;
  executionRole?: AgentExecutionRole;
}

export interface UpdateAgentDefinitionInput {
  expectedConfigRevision?: number;
  persona?: AgentPersona;
  reasoningEffort?: string | null;
  avatarId?: string | null;
  displayName: string;
  model: string;
  mentionAlias: string;
  enabled: boolean;
  permissionProfile?: AgentPermissionProfile;
  executionRole?: AgentExecutionRole;
}

export interface ModelRouterConnectionTest {
  ok: boolean;
  latencyMs: number;
  checkedAt: string;
  diagnosis?: AgentProbeResult;
}

export type ModelRouterConnectionTester = (
  agent: AgentDefinition,
  provider: ProviderProfile,
  apiKey: string | undefined,
) => Promise<void | AgentProbeResult>;

function normalizeName(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > MAX_NAME_CHARS) {
    invalid(`${label} 必须为 1-${String(MAX_NAME_CHARS)} 个字符。`);
  }
  return normalized;
}

function normalizeSlug(value: string, label: string): string {
  const normalized = value.trim().toLocaleLowerCase("en-US");
  if (!SLUG_PATTERN.test(normalized)) {
    invalid(`${label} 必须以小写字母开头，只能包含小写字母、数字和短横线。`);
  }
  return normalized;
}

function normalizeMention(value: string): string {
  const normalized = value.trim().replace(/^@/u, "").toLocaleLowerCase("en-US");
  if (!MENTION_PATTERN.test(normalized)) {
    invalid("@alias 格式无效。");
  }
  return normalized;
}

function validateExecutionPolicy(
  permissionProfile: AgentPermissionProfile,
  executionRole: AgentExecutionRole,
  provider: ProviderProfile,
): void {
  if (!AGENT_PERMISSION_PROFILES.includes(permissionProfile)) {
    invalid("Agent 执行权限无效。");
  }
  if (!AGENT_EXECUTION_ROLES.includes(executionRole)) {
    invalid("Agent 职责无效。");
  }
  if (permissionProfile !== "read_only" && !canExecute(executionRole)) {
    invalid("只有执行者或复合职责 Agent 才能取得写入权限。");
  }
  if (
    permissionProfile !== "read_only"
    && provider.protocol !== "claude-cli"
    && provider.protocol !== "codex-cli"
    && !((provider.protocol === "openai-compatible" || provider.runtimeDefinitionId === "antigravity" || provider.runtimeDefinitionId === "deepseek-harness") && permissionProfile === "workspace_write")
  ) {
    invalid("当前 Provider 不支持此执行权限。");
  }
}

function normalizeModel(value: string, protocol: ProviderProtocol, enabled: boolean): string {
  const normalized = value.trim();
  if (normalized.length > MAX_MODEL_CHARS) {
    invalid(`模型 ID 不能超过 ${String(MAX_MODEL_CHARS)} 个字符。`);
  }
  if (enabled && protocol === "openai-compatible" && !normalized) {
    invalid("启用该 Agent 前必须填写模型 ID。");
  }
  return normalized;
}

function normalizeApiKey(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > MAX_API_KEY_CHARS) {
    invalid("API Key 必须为非空文本且不能超过安全上限。");
  }
  return normalized;
}

function normalizeBaseUrl(
  value: string | undefined,
  protocol: ProviderProtocol,
  active: boolean,
): string | undefined {
  if (protocol !== "openai-compatible") {
    if (value?.trim()) {
      invalid("本机 Runtime Provider 不接受 API Base URL。");
    }
    return undefined;
  }
  const normalized = value?.trim();
  if (!normalized) {
    if (active) {
      invalid("启用远程 Provider 前必须填写 API Base URL。");
    }
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    invalid("API Base URL 必须是有效的绝对 URL。");
  }
  const loopback = url.hostname === "localhost"
    || url.hostname === "::1"
    || /^127(?:\.[0-9]{1,3}){3}$/u.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    invalid("API Base URL 只允许 HTTPS，或用于本地模型的 loopback HTTP。");
  }
  if (url.username || url.password || url.search || url.hash) {
    invalid("API Base URL 不能包含凭据、查询参数或片段。");
  }
  return normalized.replace(/\/+$/u, "");
}

function safeShortName(value: string): string {
  return value.replace(/[^A-Za-z0-9]/gu, "").slice(0, 3).toLocaleUpperCase("en-US") || "AI";
}

function publicConflict(error: unknown): never {
  if (error instanceof Error && /UNIQUE constraint failed/iu.test(error.message)) {
    conflict("slug 或 @alias 已被使用。");
  }
  throw error;
}

function publicProvider(
  provider: ProviderProfile,
  hasApiKey: boolean,
): PublicProviderProfile {
  const { credentialRef: _credentialRef, ...profile } = provider;
  return { ...profile, hasApiKey };
}

function catalogTemplateForProvider(provider: ProviderProfile): ProviderCatalogEntry | undefined {
  return PROVIDER_CATALOG.providers.find(
    (entry) =>
      entry.protocol === provider.protocol
      && (
        provider.runtimeDefinitionId
          ? entry.runtimeDefinitionId === provider.runtimeDefinitionId
          : entry.slug === provider.slug
      ),
  );
}

function isSystemProvider(provider: ProviderProfile): boolean {
  return provider.protocol === "claude-cli" || provider.protocol === "codex-cli";
}

function lockedSystemAgentIdentity(
  actorId: string,
): Readonly<{ displayName: string; mentionAlias: string }> | undefined {
  if (actorId === "claude") {
    return { displayName: "Claude", mentionAlias: "claude" };
  }
  if (actorId === "codex") {
    return { displayName: "Codex", mentionAlias: "codex" };
  }
  return undefined;
}

export class ModelRouterService {
  #tester: ModelRouterConnectionTester | undefined;
  #localLister?: (provider: ProviderProfile) => Promise<DiscoveredModel[]>;
  #modelLister?: (baseUrl: string, apiKey: string) => Promise<DiscoveredModel[]>;
  #customAvatarExists?: (avatarId: string) => boolean;

  constructor(
    private readonly store: ModelRouterStore,
    private readonly secrets: SecretStore,
  ) {}

  registerCustomAvatarValidator(exists: (avatarId: string) => boolean): void {
    this.#customAvatarExists = exists;
  }

  /** 返回全部 Agent（含历史已删除）的头像映射，保证旧消息不会因 Agent 被移除而丢失头像。 */
  listAllAgentAvatars(): Array<{ agentId: string; actorId: string; avatarId: string }> {
    return this.store.listAgents(true).flatMap((agent) =>
      agent.avatarId ? [{ agentId: agent.id, actorId: agent.actorId, avatarId: agent.avatarId }] : [],
    );
  }

  #assertAvatarValid(avatarId: string | null | undefined): void {
    if (!avatarId || !isCustomAvatarId(avatarId)) return;
    if (this.#customAvatarExists && !this.#customAvatarExists(avatarId)) {
      invalid("自定义头像不存在或尚未上传，请重新上传。");
    }
  }

  registerTester(tester: ModelRouterConnectionTester): void {
    this.#tester = tester;
  }

  registerModelLister(lister: (baseUrl: string, apiKey: string) => Promise<DiscoveredModel[]>): void { this.#modelLister = lister; }

  registerLocalModelLister(lister: (provider: ProviderProfile) => Promise<DiscoveredModel[]>): void { this.#localLister = lister; }

  async listModels(id: string): Promise<ProviderModels> {
    const provider = this.store.getProvider(id);
    if (!provider || provider.status !== "active") invalid("请先保存并启用 Provider。");
    const checkedAt = new Date().toISOString();
    const fallback = catalogTemplateForProvider(provider)?.modelCandidates ?? [];
    try {
      let entries: DiscoveredModel[];
      if (provider.protocol === "openai-compatible") {
        const key = provider.credentialRef ? await this.secrets.get(provider.credentialRef) : undefined;
        if (!provider.baseUrl || !key || !this.#modelLister) invalid("请先保存 Provider 地址和 API Key。");
        entries = await this.#modelLister(provider.baseUrl, key);
      } else {
        if (!this.#localLister) throw Object.assign(new Error(), { diagnosticCode: "models_unsupported" });
        entries = await this.#localLister(provider);
      }
      if (this.store.getProvider(id)?.configRevision !== provider.configRevision) conflict("Provider 配置已变化，请重新获取模型列表。");
      return { status: "available", source: "provider", models: entries.map(entry => entry.id), entries, checkedAt, message: "模型列表来自当前 Provider；列出不代表账号已获调用权限，请保存后测试。" };
    } catch (error) {
      if (error instanceof ModelRouterPublicError) throw error;
      const failure = diagnosticFailure(error);
      const unsupported = failure.code === "models_unsupported";
      return { status: unsupported ? "unsupported" : "failed", source: "catalog", models: [...fallback], checkedAt, ...failure };
    }
  }

  getAgent(id: string): AgentDefinition | undefined {
    return this.store.getAgent(id);
  }

  getProvider(id: string): ProviderProfile | undefined {
    return this.store.getProvider(id);
  }

  /** 未删除的 Agent 定义；图像委派按此挑选默认监督者。 */
  maintainMemories(hour: number): void { this.store.maintainMemories(hour); }

  listAgents(): AgentDefinition[] {
    return this.store.listAgents();
  }

  async getApiKeyForAgent(agentId: string): Promise<string | undefined> {
    const agent = this.store.getAgent(agentId);
    const provider = agent ? this.store.getProvider(agent.providerId) : undefined;
    return provider?.credentialRef
      ? await this.secrets.get(provider.credentialRef)
      : undefined;
  }

  async isAgentReady(id: string): Promise<boolean> {
    const agent = this.store.getAgent(id);
    if (!agent?.enabled || agent.deletedAt) {
      return false;
    }
    const provider = this.store.getProvider(agent.providerId);
    if (!provider || provider.status !== "active") {
      return false;
    }
    if (provider.protocol === "openai-compatible") {
      return Boolean(
        provider.baseUrl &&
        agent.model &&
        provider.credentialRef &&
        await this.secrets.has(provider.credentialRef),
      );
    }
    if (provider.requiresApiKey && (!provider.credentialRef || !await this.secrets.has(provider.credentialRef))) return false;
    return true;
  }

  async snapshot(): Promise<ModelRouterSnapshot> {
    const providers = await Promise.all(this.store.listProviders().map(async (provider) =>
      publicProvider(
        provider,
        Boolean(
          provider.requiresApiKey &&
          provider.credentialRef &&
          await this.secrets.has(provider.credentialRef),
        ),
      )));
    return {
      providers,
      agents: this.store.listAgents(),
      brands: this.store.listBrands(),
      catalog: {
        providers: PROVIDER_CATALOG.providers.filter(
          (entry) =>
            entry.protocol === "openai-compatible"
            || entry.protocol === "acp",
        ),
      },
    };
  }

  async createProvider(input: CreateProviderInput): Promise<PublicProviderProfile> {
    const template = PROVIDER_CATALOG.providers.find(
      (entry) => entry.templateId === input.templateId,
    );
    if (
      !template
      || (
        template.protocol !== "openai-compatible"
        && template.protocol !== "acp"
      )
    ) {
      invalid("Provider 模板不存在或不能由用户添加。");
    }
    const isCustom = template.templateId === "custom";
    if (
      !isCustom &&
      (
        (input.slug.trim() && input.slug.trim() !== template.slug) ||
        (input.displayName.trim() && input.displayName.trim() !== template.displayName) ||
        (input.brandAssetId !== undefined && input.brandAssetId !== template.brandAssetId)
      )
    ) {
      invalid("内置 Provider 模板的名称、slug 与品牌不能自定义。");
    }
    const slug = normalizeSlug(isCustom ? input.slug : template.slug, "Provider slug");
    if (
      isCustom &&
      PROVIDER_CATALOG.providers.some(
        (entry) => entry.templateId !== "custom" && entry.slug === slug,
      )
    ) {
      invalid("自定义 Provider 不能占用内置供应商 slug。");
    }
    const displayName = normalizeName(
      isCustom ? input.displayName : template.displayName,
      "Provider 名称",
    );
    const brandAssetId = isCustom
      ? input.brandAssetId ?? template.brandAssetId
      : template.brandAssetId;
    if (!this.store.getBrand(brandAssetId)) {
      invalid("BrandAsset 不存在。");
    }
    const baseUrl = normalizeBaseUrl(
      input.baseUrl ?? template.baseUrl,
      template.protocol,
      input.active,
    );
    const apiKey = normalizeApiKey(input.apiKey);
    if (input.active && template.requiresApiKey && !apiKey) {
      invalid("启用远程 Provider 前必须保存 API Key。");
    }
    const deletedProvider = this.store.getProviderBySlug(slug);
    if (deletedProvider && deletedProvider.status !== "deleted") {
      conflict("Provider slug 已被使用。");
    }
    if (deletedProvider && deletedProvider.protocol !== template.protocol) {
      conflict("已删除 Provider 的协议与当前模板不兼容。");
    }
    const id = deletedProvider?.id ?? `provider-${randomUUID()}`;
    const credentialRef = `credential-${randomUUID()}`;
    if (apiKey) {
      await this.secrets.set(credentialRef, apiKey);
    }
    try {
      const providerInput = {
        id,
        slug,
        displayName,
        protocol: template.protocol,
        ...(baseUrl ? { baseUrl } : {}),
        requiresApiKey: template.requiresApiKey,
        credentialRef,
        brandAssetId,
        ...(template.runtimeDefinitionId
          ? { runtimeDefinitionId: template.runtimeDefinitionId }
          : {}),
        status: input.active ? "active" : "inactive",
        now: new Date().toISOString(),
      } as const;
      const provider = deletedProvider
        ? this.store.reviveProvider(providerInput)
        : this.store.createProvider(providerInput);
      return publicProvider(provider, Boolean(apiKey));
    } catch (error) {
      if (apiKey) {
        try {
          const deleted = await this.secrets.delete(credentialRef);
          if (!deleted) {
            compensationFailed("Keychain 没有删除刚写入的凭据。");
          }
        } catch {
          compensationFailed("Provider 保存失败，且系统 Keychain 未能恢复原凭据状态。");
        }
      }
      return publicConflict(error);
    }
  }

  async updateProvider(
    id: string,
    input: UpdateProviderInput,
  ): Promise<PublicProviderProfile> {
    const current = this.store.getProvider(id);
    if (!current || current.status === "deleted") {
      conflict("Provider 不存在或已删除。");
    }
    if (this.store.hasActiveRunForProvider(id)) {
      conflict("Provider 正被活动 Run 使用，不能重绑、停用或修改连接。");
    }
    const template = catalogTemplateForProvider(current);
    if (input.apiKey !== undefined && input.clearApiKey) {
      invalid("不能同时设置和清除 API Key。");
    }
    if (
      template &&
      template.templateId !== "custom" &&
      (
        input.displayName.trim() !== template?.displayName ||
        input.brandAssetId !== template?.brandAssetId
      )
    ) {
      invalid("内置 Provider 模板的名称与品牌不能修改。");
    }
    const displayName = normalizeName(input.displayName, "Provider 名称");
    const brandAssetId = normalizeSlug(input.brandAssetId, "BrandAsset ID");
    if (!this.store.getBrand(brandAssetId)) {
      invalid("BrandAsset 不存在。");
    }
    const baseUrl = normalizeBaseUrl(input.baseUrl, current.protocol, input.active);
    const apiKey = normalizeApiKey(input.apiKey);
    if (
      input.active &&
      current.requiresApiKey &&
      !apiKey &&
      (input.clearApiKey || !current.credentialRef || !await this.secrets.has(current.credentialRef))
    ) {
      invalid("启用远程 Provider 前必须保存 API Key。");
    }
    const credentialRef = current.credentialRef;
    const changesSecret = Boolean(apiKey) || input.clearApiKey === true;
    const previousSecret = changesSecret && credentialRef
      ? await this.secrets.get(credentialRef)
      : undefined;
    if (apiKey && credentialRef) {
      await this.secrets.set(credentialRef, apiKey);
    } else if (input.clearApiKey && credentialRef) {
      const deleted = await this.secrets.delete(credentialRef);
      if (previousSecret && !deleted) {
        compensationFailed("系统 Keychain 未能删除 API Key，Provider 设置保持不变。");
      }
    }
    try {
      const provider = this.store.updateProvider({
        id,
        displayName,
        ...(baseUrl ? { baseUrl } : {}),
        brandAssetId,
        status: input.active ? "active" : "inactive",
        now: new Date().toISOString(),
      });
      return publicProvider(
        provider,
        Boolean(
          provider.credentialRef && await this.secrets.has(provider.credentialRef),
        ),
      );
    } catch (error) {
      if (changesSecret && credentialRef) {
        try {
          if (previousSecret) {
            await this.secrets.set(credentialRef, previousSecret);
          } else {
            const deleted = await this.secrets.delete(credentialRef);
            if (!deleted) {
              compensationFailed("Keychain 没有删除新写入的凭据。");
            }
          }
        } catch {
          compensationFailed("Provider 设置保存失败，且系统 Keychain 未能恢复原凭据状态。");
        }
      }
      return publicConflict(error);
    }
  }

  async removeProvider(id: string): Promise<PublicProviderProfile> {
    const current = this.store.getProvider(id);
    if (!current || current.status === "deleted") {
      conflict("Provider 不存在或已删除。");
    }
    if (this.store.hasActiveRunForProvider(id)) {
      conflict("Provider 正被活动 Run 使用，不能移除。");
    }
    if (isSystemProvider(current)) {
      conflict("Claude 与 Codex 系统 Provider 不能删除。");
    }
    const credentialRef = current.credentialRef;
    const previousSecret = credentialRef
      ? await this.secrets.get(credentialRef)
      : undefined;
    if (credentialRef && previousSecret !== undefined) {
      const deleted = await this.secrets.delete(credentialRef);
      if (!deleted) {
        compensationFailed("系统 Keychain 未能删除 API Key，Provider 保持不变。");
      }
    }
    try {
      const provider = this.store.softDeleteProvider(id, new Date().toISOString());
      return publicProvider(provider, false);
    } catch (error) {
      if (credentialRef && previousSecret !== undefined) {
        try {
          await this.secrets.set(credentialRef, previousSecret);
        } catch {
          compensationFailed("Provider 删除失败，且系统 Keychain 未能恢复原凭据状态。");
        }
      }
      throw error;
    }
  }

  createAgent(input: CreateAgentInput): AgentDefinition {
    const provider = this.store.getProvider(input.providerId);
    if (!provider || provider.status === "deleted") {
      conflict("Provider 不存在或已删除。");
    }
    if (input.enabled && provider.status !== "active") {
      invalid("启用 Agent 前必须先启用 Provider。");
    }
    if (input.reasoningEffort && provider.protocol !== "codex-cli") invalid("推理强度仅适用于 Codex Agent。");
    const slug = normalizeSlug(input.slug, "Agent slug");
    const mentionAlias = normalizeMention(input.mentionAlias);
    const displayName = normalizeName(input.displayName, "Agent 名称");
    const model = normalizeModel(input.model, provider.protocol, input.enabled);
    const permissionProfile = input.permissionProfile ?? "read_only";
    const executionRole = input.executionRole ?? "advisor";
    validateExecutionPolicy(permissionProfile, executionRole, provider);
    this.#assertAvatarValid(input.avatarId);
    const id = `agent-${randomUUID()}`;
    const actorId = `actor-${randomUUID()}`;
    try {
      return this.store.createAgent({
        id,
        actorId,
        actorSlug: actorId,
        reasoningEffort: input.reasoningEffort,
        persona: normalizePersona(input.persona),
        avatarId: input.avatarId,
        providerId: provider.id,
        slug,
        displayName,
        shortName: safeShortName(displayName),
        model,
        mentionAlias,
        enabled: input.enabled,
        permissionProfile,
        executionRole,
        now: new Date().toISOString(),
      });
    } catch (error) {
      return publicConflict(error);
    }
  }

  updateAgent(id: string, input: UpdateAgentDefinitionInput): AgentDefinition {
    const current = this.store.getAgent(id);
    if (!current || current.deletedAt) {
      conflict("Agent 不存在或已删除。");
    }
    const lockedIdentity = lockedSystemAgentIdentity(current.actorId);
    if (
      lockedIdentity &&
      normalizeMention(input.mentionAlias) !== lockedIdentity.mentionAlias
    ) {
      invalid("Claude/Codex 系统 Agent 的@alias 不能修改。");
    }
    if (input.expectedConfigRevision !== undefined && input.expectedConfigRevision !== current.configRevision) {
      conflict("Agent 配置或记忆已更新，请重新打开后再保存。");
    }
    this.#assertAvatarValid(input.avatarId);
    const persona = input.persona === undefined ? current.persona : normalizePersona(input.persona);
    const reasoningEffort = input.reasoningEffort === undefined
      ? (current.model === input.model ? current.reasoningEffort : undefined) : input.reasoningEffort ?? undefined;
    // 展示名称与头像独立于运行配置，历史消息继续使用当时的作者快照。
    if (reasoningEffort === current.reasoningEffort && JSON.stringify(persona) === JSON.stringify(current.persona) && input.model === current.model && input.mentionAlias === current.mentionAlias && input.enabled === current.enabled
      && (input.permissionProfile ?? current.permissionProfile) === current.permissionProfile
      && (input.executionRole ?? current.executionRole) === current.executionRole) {
      const name = normalizeName(input.displayName, "Agent 名称");
      return this.store.updateAgentPresentation(id, name, safeShortName(name),
        input.avatarId === undefined ? current.avatarId ?? null : input.avatarId, new Date().toISOString());
    }
    if (this.store.hasActiveRunForAgent(id)) {
      conflict("Agent 正被活动 Run 使用，不能重绑、停用或修改模型。");
    }
    const provider = this.store.getProvider(current.providerId);
    if (!provider || provider.status === "deleted") {
      conflict("Agent 对应 Provider 不存在或已删除。");
    }
    if (input.enabled && provider.status !== "active") {
      invalid("启用 Agent 前必须先启用 Provider。");
    }
    if (reasoningEffort && provider.protocol !== "codex-cli") invalid("推理强度仅适用于 Codex Agent。");
    const permissionProfile = input.permissionProfile ?? current.permissionProfile;
    const executionRole = input.executionRole ?? current.executionRole;
    validateExecutionPolicy(permissionProfile, executionRole, provider);
    try {
      return this.store.updateAgent({
        id,
        reasoningEffort,
        persona,
        avatarId: input.avatarId === undefined ? current.avatarId ?? null : input.avatarId,
        displayName: normalizeName(input.displayName, "Agent 名称"),
        shortName: safeShortName(input.displayName),
        model: normalizeModel(input.model, provider.protocol, input.enabled),
        mentionAlias: normalizeMention(input.mentionAlias),
        enabled: input.enabled,
        permissionProfile,
        executionRole,
        now: new Date().toISOString(),
      });
    } catch (error) {
      return publicConflict(error);
    }
  }

  removeAgent(id: string): AgentDefinition {
    const current = this.store.getAgent(id);
    if (!current || current.deletedAt) {
      conflict("Agent 不存在或已删除。");
    }
    if (lockedSystemAgentIdentity(current.actorId)) {
      conflict("Claude/Codex 系统 Agent 不能删除。");
    }
    if (this.store.hasActiveRunForAgent(id)) {
      conflict("Agent 正被活动 Run 使用，不能移除。");
    }
    return this.store.softDeleteAgent(id, new Date().toISOString());
  }

  async testAgent(id: string): Promise<ModelRouterConnectionTest> {
    const agent = this.store.getAgent(id);
    if (!agent || agent.deletedAt) {
      conflict("Agent 不存在或已删除。");
    }
    const provider = this.store.getProvider(agent.providerId);
    if (!provider || provider.status !== "active" || !agent.enabled) {
      invalid("请先启用 Agent 与 Provider。");
    }
    if (!this.#tester || !await this.isAgentReady(id)) {
      invalid("请先完成模型、Provider 地址和 API Key 配置。");
    }
    const apiKey = provider.credentialRef
      ? await this.secrets.get(provider.credentialRef)
      : undefined;
    const startedAt = Date.now();
    const diagnosis = await this.#tester(agent, provider, apiKey);
    if (this.store.getAgent(id)?.configRevision !== agent.configRevision
      || this.store.getProvider(provider.id)?.configRevision !== provider.configRevision) conflict("诊断期间配置已变化，请重新测试。");
    return { ok: diagnosis?.ok ?? true, latencyMs: Date.now() - startedAt, checkedAt: new Date().toISOString(), ...(diagnosis ? { diagnosis } : {}) };
  }

  close(): void {
    this.store.close();
  }
}
