/**
 * @input  依赖：模型路由 REST API 的未知 JSON data
 * @output 导出：ModelRouter、Provider、Agent 与连接测试严格解析器
 * @pos    Model Router UI 的唯一运行时协议校验入口
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type {
  AgentConnectionTest,
  DiagnosticCheck,
  ProviderModels,
  AgentDefinition,
  BrandAsset,
  ModelRouterSnapshot,
  ProviderCatalogEntry,
  ProviderProfile,
  ProviderProtocol,
} from "../types/model-router";

const PROTOCOLS: readonly ProviderProtocol[] = [
  "claude-cli",
  "codex-cli",
  "acp",
  "openai-compatible",
];

function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function stringValue(record: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = record[key];
  if (typeof value !== "string" || (!allowEmpty && !value)) {
    throw new Error(`${key} 必须是${allowEmpty ? "字符串" : "非空字符串"}`);
  }
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !value) {
    throw new Error(`${key} 必须是非空字符串`);
  }
  return value;
}

function booleanValue(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new Error(`${key} 必须是布尔值`);
  }
  return value;
}

function protocolValue(record: Record<string, unknown>): ProviderProtocol {
  const value = stringValue(record, "protocol");
  if (!PROTOCOLS.includes(value as ProviderProtocol)) {
    throw new Error("protocol 包含不支持的值");
  }
  return value as ProviderProtocol;
}

export function parseBrandAsset(value: unknown): BrandAsset {
  const record = asRecord(value, "brand");
  const sourceKind = stringValue(record, "sourceKind");
  const status = stringValue(record, "status");
  if (
    (sourceKind !== "project-curated" && sourceKind !== "user-custom") ||
    (status !== "active" && status !== "inactive")
  ) {
    throw new Error("brand 枚举字段无效");
  }
  return {
    id: stringValue(record, "id"),
    slug: stringValue(record, "slug"),
    displayName: stringValue(record, "displayName"),
    glyphId: stringValue(record, "glyphId"),
    colorToken: stringValue(record, "colorToken"),
    sourceKind,
    sourceLabel: stringValue(record, "sourceLabel"),
    status,
    createdAt: stringValue(record, "createdAt"),
    updatedAt: stringValue(record, "updatedAt"),
  };
}

export function parseProviderProfile(value: unknown): ProviderProfile {
  const record = asRecord(value, "provider");
  const status = stringValue(record, "status");
  if (status !== "active" && status !== "inactive" && status !== "deleted") {
    throw new Error("provider.status 无效");
  }
  const baseUrl = optionalString(record, "baseUrl");
  const protocol = protocolValue(record);
  const runtimeDefinitionId = optionalString(record, "runtimeDefinitionId");
  if ((protocol === "acp") !== Boolean(runtimeDefinitionId)) {
    throw new Error("只有 ACP Provider 必须绑定 RuntimeDefinition");
  }
  return {
    id: stringValue(record, "id"),
    slug: stringValue(record, "slug"),
    displayName: stringValue(record, "displayName"),
    protocol,
    ...(baseUrl ? { baseUrl } : {}),
    requiresApiKey: booleanValue(record, "requiresApiKey"),
    hasApiKey: booleanValue(record, "hasApiKey"),
    brandAssetId: stringValue(record, "brandAssetId"),
    ...(runtimeDefinitionId ? { runtimeDefinitionId } : {}),
    status,
    createdAt: stringValue(record, "createdAt"),
    updatedAt: stringValue(record, "updatedAt"),
  };
}

function parsePersona(value: unknown) {
  const fields = asRecord(value, "persona");
  if (!Array.isArray(fields.memories) || !fields.memories.every((entry): entry is string => typeof entry === "string")) {
    throw new Error("Agent 记忆格式无效");
  }
  return { ...(fields.nightly === undefined ? {} : { nightly: booleanValue(fields, "nightly") }),
    profession: stringValue(fields, "profession", true), personality: stringValue(fields, "personality", true),
    allowed: stringValue(fields, "allowed", true), forbidden: stringValue(fields, "forbidden", true), memories: fields.memories };
}

export function parseAgentDefinition(value: unknown): AgentDefinition {
  const record = asRecord(value, "agent");
  const deletedAt = optionalString(record, "deletedAt");
  const permissionProfile = optionalString(record, "permissionProfile") ?? "read_only";
  const executionRole = optionalString(record, "executionRole") ?? "advisor";
  if (!(["read_only", "workspace_write", "danger_full_access"] as const).includes(
    permissionProfile as "read_only",
  )) {
    throw new Error("permissionProfile 无效");
  }
  if (!(["advisor", "executor", "reviewer", "hybrid"] as const).includes(
    executionRole as "advisor",
  )) {
    throw new Error("executionRole 无效");
  }
  return {
    id: stringValue(record, "id"),
    actorId: stringValue(record, "actorId"),
    configRevision: typeof record.configRevision === "number" ? record.configRevision : undefined,
    persona: record.persona === undefined ? undefined : parsePersona(record.persona),
    reasoningEffort: optionalString(record, "reasoningEffort"),
    avatarId: optionalString(record, "avatarId"),
    providerId: stringValue(record, "providerId"),
    slug: stringValue(record, "slug"),
    displayName: stringValue(record, "displayName"),
    model: stringValue(record, "model", true),
    mentionAlias: stringValue(record, "mentionAlias"),
    enabled: booleanValue(record, "enabled"),
    permissionProfile: permissionProfile as AgentDefinition["permissionProfile"],
    executionRole: executionRole as AgentDefinition["executionRole"],
    ...(deletedAt ? { deletedAt } : {}),
    createdAt: stringValue(record, "createdAt"),
    updatedAt: stringValue(record, "updatedAt"),
  };
}

function parseCatalogEntry(value: unknown): ProviderCatalogEntry {
  const record = asRecord(value, "provider catalog");
  const baseUrl = optionalString(record, "baseUrl");
  const protocol = protocolValue(record);
  const runtimeDefinitionId = optionalString(record, "runtimeDefinitionId");
  if (!Array.isArray(record.modelCandidates)) {
    throw new Error("modelCandidates 必须是数组");
  }
  if ((protocol === "acp") !== Boolean(runtimeDefinitionId)) {
    throw new Error("只有 ACP Provider 必须引用 RuntimeDefinition");
  }
  return {
    templateId: stringValue(record, "templateId"),
    slug: stringValue(record, "slug"),
    displayName: stringValue(record, "displayName"),
    protocol,
    ...(baseUrl ? { baseUrl } : {}),
    requiresApiKey: booleanValue(record, "requiresApiKey"),
    brandAssetId: stringValue(record, "brandAssetId"),
    ...(runtimeDefinitionId ? { runtimeDefinitionId } : {}),
    modelCandidates: record.modelCandidates.map((item) => {
      if (typeof item !== "string" || !item) {
        throw new Error("modelCandidates 项无效");
      }
      return item;
    }),
  };
}

export function parseModelRouterSnapshot(value: unknown): ModelRouterSnapshot {
  const record = asRecord(value, "model router");
  const catalog = asRecord(record.catalog, "catalog");
  if (
    !Array.isArray(record.providers) ||
    !Array.isArray(record.agents) ||
    !Array.isArray(record.brands) ||
    !Array.isArray(catalog.providers)
  ) {
    throw new Error("model router 数组字段无效");
  }
  return {
    providers: record.providers.map(parseProviderProfile),
    agents: record.agents.map(parseAgentDefinition),
    brands: record.brands.map(parseBrandAsset),
    catalog: {
      providers: catalog.providers.map(parseCatalogEntry),
    },
  };
}

export function parseAgentConnectionTest(value: unknown): AgentConnectionTest {
  const record = asRecord(value, "agent connection test");
  const latencyMs = record.latencyMs;
  if (typeof record.ok !== "boolean" || typeof latencyMs !== "number" || !Number.isSafeInteger(latencyMs)) {
    throw new Error("连接测试响应无效");
  }
  const diagnosis = record.diagnosis === undefined ? undefined : asRecord(record.diagnosis, "diagnosis");
  let checks: DiagnosticCheck[] = [];
  if (diagnosis) {
    if (!Array.isArray(diagnosis.checks)) throw new Error("诊断步骤无效");
    checks = diagnosis.checks.map(value => {
      const check = asRecord(value, "check");
      const stage = stringValue(check, "stage") as DiagnosticCheck["stage"];
      const status = stringValue(check, "status") as DiagnosticCheck["status"];
      if (!["runtime", "authentication", "model", "tools", "write_permission"].includes(stage)
        || !["passed", "failed", "unverified"].includes(status)) throw new Error("诊断步骤无效");
      return { stage, status, message: stringValue(check, "message"), code: optionalString(check, "code") };
    });
  }
  return { ok: record.ok, latencyMs, checkedAt: optionalString(record, "checkedAt"),
    ...(diagnosis ? { diagnosis: { ok: booleanValue(diagnosis, "ok"), checks,
      requestedModel: stringValue(diagnosis, "requestedModel", true), observedModel: optionalString(diagnosis, "observedModel") } } : {}) };
}

export function parseProviderModels(value: unknown): ProviderModels {
  const record = asRecord(value, "provider models");
  const status = stringValue(record, "status") as ProviderModels["status"];
  const source = stringValue(record, "source") as ProviderModels["source"];
  if (!["available", "unsupported", "failed"].includes(status) || !["provider", "catalog"].includes(source)
    || !Array.isArray(record.models) || !record.models.every(value => typeof value === "string" && value.length <= 200)) throw new Error("模型列表无效");
  const entries = Array.isArray(record.entries) ? record.entries.map(value => {
    const item = asRecord(value, "model entry");
    return { id: stringValue(item, "id"), displayName: optionalString(item, "displayName"),
      isDefault: item.isDefault === true, defaultReasoningEffort: optionalString(item, "defaultReasoningEffort"),
      reasoningEfforts: Array.isArray(item.reasoningEfforts) ? item.reasoningEfforts.filter((level): level is string => typeof level === "string") : undefined,
      description: optionalString(item, "description") };
  }) : undefined;
  return { status, source, entries, models: record.models as string[], checkedAt: stringValue(record, "checkedAt"),
    code: optionalString(record, "code"), message: stringValue(record, "message") };
}
