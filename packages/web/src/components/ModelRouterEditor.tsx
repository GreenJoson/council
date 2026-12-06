/**
 * @input  依赖：界面语言上下文、Model Router 的 Agent/Provider/Brand、编辑草稿与保存测试回调
 * @output 导出：AgentDefinitionEditor、锁定系统身份的 ProviderProfileEditor 和两类草稿
 * @pos    模型路由台右侧单项编辑器；Provider 连接、受控品牌与 Agent 身份/模型职责分离
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import {
  AlertTriangle,
  AtSign,
  Bot,
  ImagePlus,
  KeyRound,
  LoaderCircle,
  Plus,
  Save,
  ShieldCheck,
  TestTube2,
  Trash2,
  X,
} from "lucide-react";
import { useRef } from "react";
import { CUSTOM_AVATAR_ACCEPT, isCustomAvatarId } from "../data/custom-avatars";
import type {
  AgentConnectionTest,
  ProviderModels,
  AgentExecutionRole,
  AgentDefinition,
  AgentPermissionProfile,
  BrandAsset,
  ProviderCatalogEntry,
  ProviderProfile,
} from "../types/model-router";
import { useI18n } from "../i18n/I18nProvider";
import { ModelRouterDiagnostics } from "./ModelRouterDiagnostics";
import { AgentPortrait, agentAvatarOptions } from "./AgentPortrait";
import { BrandGlyph } from "./BrandGlyph";

export interface AgentDefinitionDraft {
  persona?: AgentDefinition["persona"];
  reasoningEffort?: string;
  avatarId?: string;
  displayName: string;
  slug: string;
  model: string;
  mentionAlias: string;
  enabled: boolean;
  permissionProfile: AgentPermissionProfile;
  executionRole: AgentExecutionRole;
}

export interface ProviderProfileDraft {
  displayName: string;
  slug: string;
  baseUrl: string;
  brandAssetId: string;
  active: boolean;
  apiKey: string;
  clearApiKey: boolean;
}

interface CommonEditorProps {
  brand?: BrandAsset;
  busyAction: "save" | "test" | "models" | "remove" | null;
  isDirty: boolean;
  removeConfirming: boolean;
  onCancel: () => void;
  onRequestRemove: () => void;
  onCancelRemove: () => void;
  onRemove: () => void;
}

interface AgentDefinitionEditorProps extends CommonEditorProps {
  agent?: AgentDefinition;
  provider: ProviderProfile;
  /** 当前连接返回的模型；未提供列表时显示标明来源的目录候选。 */
  modelCandidates: readonly string[];
  modelDiscovery?: ProviderModels;
  diagnosticResult?: AgentConnectionTest;
  diagnosticError?: string;
  onRefreshModels?: () => void;
  draft: AgentDefinitionDraft;
  isAdding: boolean;
  identityLocked: boolean;
  removable: boolean;
  avatarBusy?: boolean;
  onSelectAvatar?: (avatarId: string | undefined) => void;
  onUploadAvatar?: (file: File) => void;
  onDraftChange: (patch: Partial<AgentDefinitionDraft>) => void;
  onSave: () => void;
  onTest: () => void;
}

interface ProviderProfileEditorProps extends CommonEditorProps {
  provider?: ProviderProfile;
  template?: ProviderCatalogEntry;
  draft: ProviderProfileDraft;
  isAdding: boolean;
  identityLocked: boolean;
  removable: boolean;
  onDraftChange: (patch: Partial<ProviderProfileDraft>) => void;
  onSave: () => void;
  onAddAgent: () => void;
}

function EditorHeader({
  brand,
  avatarId,
  title,
  subtitle,
  isAdding,
  active,
  onActiveChange,
}: {
  brand?: BrandAsset;
  avatarId?: string;
  title: string;
  subtitle: string;
  isAdding: boolean;
  active: boolean;
  onActiveChange: (active: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <header className="model-router-editor-head">
      <span className="model-router-editor-icon"><AgentPortrait avatarId={avatarId} size={30}><BrandGlyph brand={brand} size={22} /></AgentPortrait></span>
      <span className="model-router-editor-title">
        <span><strong>{title}</strong>{isAdding ? <em>NEW</em> : null}</span>
        <small>{subtitle}</small>
      </span>
      <label className="setting-switch">
        <input
          type="checkbox"
          checked={active}
          aria-label={active
            ? t("停用 {name}", { name: title })
            : t("启用 {name}", { name: title })}
          onChange={(event) => onActiveChange(event.target.checked)}
        />
        <span aria-hidden="true" />
        <em>{active ? t("启用") : t("停用")}</em>
      </label>
    </header>
  );
}

function RemoveConfirm({
  label,
  busy,
  onCancel,
  onRemove,
}: {
  label: string;
  busy: boolean;
  onCancel: () => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="model-router-remove-confirm" role="alert">
      <span><Trash2 size={16} />{t("将移除 {label}。进行中的调用不会被静默切换。", { label })}</span>
      <div>
        <button className="secondary-button compact-button" type="button" disabled={busy} onClick={onCancel}>
          {t("取消")}
        </button>
        <button className="danger-button compact-button" type="button" disabled={busy} onClick={onRemove}>
          {busy ? <LoaderCircle className="spinner" size={15} /> : <Trash2 size={15} />}{t("确认移除")}
        </button>
      </div>
    </div>
  );
}

export function AgentDefinitionEditor({
  agent,
  provider,
  modelCandidates, modelDiscovery, diagnosticResult, diagnosticError, onRefreshModels,
  brand,
  draft,
  busyAction,
  isAdding,
  isDirty,
  identityLocked,
  removable,
  removeConfirming,
  avatarBusy = false,
  onSelectAvatar,
  onUploadAvatar,
  onDraftChange,
  onSave,
  onTest,
  onCancel,
  onRequestRemove,
  onCancelRemove,
  onRemove,
}: AgentDefinitionEditorProps) {
  const { t } = useI18n();
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  // 刷新模型列表属于后台只读探测，不应锁死头像选择、名称编辑或保存按钮。
  const isModelsLoading = busyAction === "models";
  const isBusy = busyAction === "save" || busyAction === "test" || busyAction === "remove";
  const hasCustomAvatar = isCustomAvatarId(draft.avatarId);
  const modelOptional = provider.protocol !== "openai-compatible";
  const supportsReasoningEffort = provider.protocol === "codex-cli";
  const persona = draft.persona ?? { profession: "", personality: "", allowed: "", forbidden: "", memories: [] };
  const modelEntries = new Map(modelDiscovery?.entries?.map(entry => [entry.id, entry]));
  const effortModel = draft.model ? modelEntries.get(draft.model) : modelDiscovery?.entries?.find(entry => entry.isDefault);
  const levels = effortModel?.reasoningEfforts ?? [];
  const modelLabel = (id: string) => {
    const label = modelEntries.get(id)?.displayName;
    if (label) return label;
    const match = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?$/iu.exec(id);
    if (!match) return id;
    const family = match[1]!;
    return family[0]!.toUpperCase() + family.slice(1) + " " + [match[2], match[3]].filter(Boolean).join(".")
      + (match[4] ? " (" + match[4] + ")" : "");
  };
  const savedModel = agent?.model;
  const nativeExecution = provider.protocol === "claude-cli" || provider.protocol === "codex-cli";
  const compatible = provider.protocol === "openai-compatible";
  const boundedExecution = compatible || provider.runtimeDefinitionId === "antigravity" || provider.runtimeDefinitionId === "deepseek-harness";
  const permissionOptions: ReadonlyArray<{
    value: AgentPermissionProfile;
    label: string;
    detail: string;
  }> = [
    { value: "read_only", label: t("仅讨论"), detail: t("只能阅读、分析和审核，不修改项目") },
    { value: "workspace_write", label: t("工作区执行"), detail: compatible ? t("在隔离工作区读取和编辑文本文件") : t("在隔离 worktree 中改代码、运行测试") },
    { value: "danger_full_access", label: t("完全控制"), detail: t("跳过 CLI 权限确认与沙箱") },
  ];
  const roleOptions: ReadonlyArray<{ value: AgentExecutionRole; label: string }> = [
    { value: "advisor", label: t("顾问") },
    { value: "executor", label: t("执行者") },
    { value: "reviewer", label: t("审核者") },
    { value: "hybrid", label: t("执行 + 审核") },
  ];
  return (
    <article className="model-router-editor">
      <EditorHeader
        brand={brand}
        avatarId={draft.avatarId}
        title={isAdding
          ? t("添加 {provider} Agent", { provider: provider.displayName })
          : agent?.displayName ?? t("新 Agent")}
        subtitle={`${provider.displayName} · @${draft.mentionAlias || "alias"}`}
        isAdding={isAdding}
        active={draft.enabled}
        onActiveChange={(enabled) => onDraftChange({ enabled })}
      />
      <div className="model-router-editor-fields">
        <fieldset className="agent-avatar-picker" disabled={isBusy || avatarBusy}>
          <legend>{t("Agent 头像")}</legend>
          <div className="agent-avatar-options">
            {[["", "默认头像"] as const, ...agentAvatarOptions].map(([id, label]) => (
              <label key={id}>
                <input type="radio" name="agent-avatar" value={id} checked={(draft.avatarId ?? "") === id}
                  aria-label={t(label)} onChange={() => (onSelectAvatar ? onSelectAvatar(id || undefined) : onDraftChange({ avatarId: id || undefined }))} />
                <span title={t(label)}>
                  <AgentPortrait avatarId={id} size={27}><BrandGlyph brand={brand} size={23} /></AgentPortrait>
                </span>
              </label>
            ))}
            {hasCustomAvatar ? (
              <label key={draft.avatarId}>
                <input type="radio" name="agent-avatar" value={draft.avatarId} checked
                  aria-label={t("自定义头像")} onChange={() => undefined} />
                <span title={t("自定义头像")}>
                  <AgentPortrait avatarId={draft.avatarId} size={27}><BrandGlyph brand={brand} size={23} /></AgentPortrait>
                </span>
              </label>
            ) : null}
            {onUploadAvatar ? (
              <>
                <input
                  ref={avatarFileInputRef}
                  className="sr-only"
                  type="file"
                  accept={CUSTOM_AVATAR_ACCEPT}
                  aria-label={t("选择自定义头像图片")}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file) onUploadAvatar(file);
                  }}
                />
                <button
                  type="button"
                  className="agent-avatar-upload-btn"
                  disabled={isBusy || avatarBusy}
                  aria-label={t("上传自定义头像")}
                  title={t("上传自定义头像")}
                  onClick={() => avatarFileInputRef.current?.click()}
                >
                  {avatarBusy ? <LoaderCircle className="spinner" size={16} /> : <ImagePlus size={17} />}
                </button>
              </>
            ) : null}
          </div>
        </fieldset>
        <div className="model-router-field-grid">
          <label>
            <span>{t("Agent 名称")}</span>
            <small>{t("显示在消息卡和能力列表中的名称")}</small>
            <input
              value={draft.displayName}
              disabled={isBusy}
              onChange={(event) => onDraftChange({ displayName: event.target.value })}
            />
          </label>
          {isAdding ? (
            <label>
              <span>Agent slug</span>
              <small>{t("稳定内部标识，创建后不再变化")}</small>
              <input value={draft.slug} spellCheck={false} onChange={(event) => onDraftChange({ slug: event.target.value })} />
            </label>
          ) : null}
        </div>
        <div className="model-discovery">
          <label htmlFor="model-router-agent-model">{t("模型")}</label>
          <div className="model-discovery-controls">
            <select id="model-router-agent-model" value={draft.model}
              onChange={event => onDraftChange({ model: event.target.value, reasoningEffort: undefined })}>
              <option value="" disabled={!modelOptional}>
                {provider.protocol === "codex-cli"
                  ? t("跟随 Codex CLI 默认模型")
                  : modelOptional
                    ? t("跟随 CLI 默认模型")
                    : t("请选择模型")}
              </option>
              {savedModel && !modelCandidates.includes(savedModel) &&
                <option value={savedModel}>{modelLabel(savedModel)} · {t("已保存")}</option>}
              {draft.model && draft.model !== savedModel && !modelCandidates.includes(draft.model) &&
                <option value={draft.model} disabled>{modelLabel(draft.model)} · {t("列表已更新")}</option>}
              {modelCandidates.map(model => <option key={model} value={model} title={modelEntries.get(model)?.description}>{modelLabel(model)}</option>)}
            </select>
            {onRefreshModels && <button type="button" className="secondary-button compact-button" disabled={isBusy || isModelsLoading} onClick={onRefreshModels}>
              {isModelsLoading && <LoaderCircle className="spinner" size={14} />}
              {isModelsLoading ? t("正在获取模型") : t("刷新模型列表")}
            </button>}
          </div>
          <div className="model-discovery-result" role="status">
            {modelEntries.get(draft.model)?.description && <small>{modelEntries.get(draft.model)?.description}</small>}
            {modelDiscovery && <small>{t(modelDiscovery.status === "available"
            ? "当前连接返回 {count} 个模型" : modelDiscovery.message, { count: modelDiscovery.models.length })}</small>}
            {modelDiscovery?.stale && <small>{t("已沿用上次获取的模型列表，可再次刷新。")}</small>}
            {modelDiscovery?.source === "catalog" && modelCandidates.length > 0 && <small>{t("显示内置目录候选，账号权限待验证。")}</small>}
          </div>
        </div>
        {supportsReasoningEffort && <label>
          <span>{t("推理强度")}</span>
          <select value={draft.reasoningEffort ?? ""} disabled={isBusy}
            onChange={event => onDraftChange({ reasoningEffort: event.target.value || undefined })}>
            <option value="">{t("跟随模型默认")}{effortModel?.defaultReasoningEffort ? ` · ${effortModel.defaultReasoningEffort}` : ""}</option>
            {draft.reasoningEffort && !levels.includes(draft.reasoningEffort) && <option value={draft.reasoningEffort}>{draft.reasoningEffort} · {t("已保存")}</option>}
            {levels.map(level => <option key={level} value={level}>{level}</option>)}
          </select>
        </label>}
        <label>
          <span>{t("召唤别名")}</span>
          <small>{t("Composer 中直接使用；每个 Agent 必须唯一")}</small>
          <div className="secret-input-shell">
            <AtSign size={16} />
            <input
              value={draft.mentionAlias}
              disabled={identityLocked}
              aria-readonly={identityLocked}
              placeholder="agent-name"
              spellCheck={false}
              onChange={(event) => onDraftChange({ mentionAlias: event.target.value.replace(/^@/u, "") })}
            />
          </div>
        </label>
        <details className="agent-persona-editor">
          <summary>{t("灵魂与记忆")}</summary>
          <fieldset className="agent-policy-fieldset" disabled={isBusy}>
            <legend>{t("灵魂")}</legend>
            {([["profession", "职业", 100], ["personality", "个性与表达方式", 320],
              ["allowed", "能做的事", 320], ["forbidden", "不能做的事", 320]] as const).map(([field, label, limit]) => (
              <label key={field}><span>{t(label)}</span>
                <textarea aria-label={t(label)} rows={field === "profession" ? 1 : 2} maxLength={limit} value={persona[field]}
                  onChange={event => onDraftChange({ persona: { ...persona, [field]: event.target.value } })} />
              </label>
            ))}
            <small>{t("这些约定在当前执行权限内生效。")}</small>
            <label><span>{t("长期记忆")}</span>
              <textarea aria-label={t("长期记忆")} rows={5} value={persona.memories.join("\n")}
                onChange={event => onDraftChange({ persona: { ...persona, memories: event.target.value.split("\n") } })} />
            </label>
            <label className="agent-memory-toggle"><input type="checkbox" checked={Boolean(persona.nightly)}
              onChange={event => onDraftChange({ persona: { ...persona, nightly: event.target.checked } })} />
              {t("每晚维护记忆")}</label>
            {persona.nightly && <small>{t("在议题中单独发送「@{alias} 记住：内容」，将在下次维护时加入长期记忆。", { alias: draft.mentionAlias })}</small>}
            <small>{t("每行一条，可直接添加、修改或删除。最多 20 条，每条 200 字，保存时自动去重。")}</small>
          </fieldset>
        </details>
        <fieldset className="agent-policy-fieldset">
          <legend>{t("Agent 职责")}</legend>
          <small>{t("决定它能在委派链中担任执行者、审核者，或两者兼任")}</small>
          <div className="agent-role-options">
            {roleOptions.map((option) => (
              <label key={option.value} className={draft.executionRole === option.value ? "is-selected" : ""}>
                <input
                  type="radio"
                  name={`agent-role-${agent?.id ?? provider.id}`}
                  value={option.value}
                  checked={draft.executionRole === option.value}
                  onChange={() => onDraftChange({
                    executionRole: option.value,
                    ...(
                      (option.value === "advisor" || option.value === "reviewer")
                      && draft.permissionProfile !== "read_only"
                        ? { permissionProfile: "read_only" as const }
                        : {}
                    ),
                  })}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="agent-policy-fieldset">
          <legend>{t("执行权限")}</legend>
          <small>{t("作用于讨论区 @ 对话与委派任务；仅讨论保持只读，工作区执行与完全控制允许直接修改项目文件")}</small>
          <div className="agent-permission-options">
            {permissionOptions.map((option) => {
              const roleCanExecute = draft.executionRole === "executor" || draft.executionRole === "hybrid";
              const disabled = option.value !== "read_only" && (!roleCanExecute || !(nativeExecution || (boundedExecution && option.value === "workspace_write")));
              return (
                <label
                  key={option.value}
                  className={[
                    draft.permissionProfile === option.value ? "is-selected" : "",
                    option.value === "danger_full_access" ? "is-danger" : "",
                    disabled ? "is-disabled" : "",
                  ].filter(Boolean).join(" ")}
                >
                  <input
                    type="radio"
                    name={`agent-permission-${agent?.id ?? provider.id}`}
                    value={option.value}
                    disabled={disabled}
                    checked={draft.permissionProfile === option.value}
                    onChange={() => onDraftChange({ permissionProfile: option.value })}
                  />
                  <span><strong>{option.label}</strong><small>{option.detail}</small></span>
                </label>
              );
            })}
          </div>
          {!nativeExecution && !boundedExecution ? (
            <p className="agent-policy-note"><AlertTriangle size={14} />{t("此 Provider 仅支持只读调用。")}</p>
          ) : draft.permissionProfile === "danger_full_access" ? (
            <p className="agent-policy-note is-danger"><AlertTriangle size={14} />{t("完全控制可访问 worktree 之外的主机文件；只应给可信 Agent。")}</p>
          ) : null}
        </fieldset>
      </div>
      {!isAdding ? <p className="model-diagnostic-note">{t("测试会调用所选模型，可能产生费用；CLI 只读检查使用临时文件。")}</p> : null}
      {diagnosticError ? <p className="model-diagnostics" role="alert">{t(diagnosticError)}</p> : null}
      {diagnosticResult ? <ModelRouterDiagnostics result={diagnosticResult} modelLabel={modelLabel} /> : null}
      {removeConfirming ? (
        <RemoveConfirm
          label={agent?.displayName ?? draft.displayName}
          busy={busyAction === "remove"}
          onCancel={onCancelRemove}
          onRemove={onRemove}
        />
      ) : null}
      <footer className="model-router-editor-foot">
        <span className="credential-state is-ready"><Bot size={14} />{t("Actor 独立 · @{alias}", { alias: draft.mentionAlias || "alias" })}</span>
        <div className="model-router-editor-actions">
          {isAdding ? (
            <button className="secondary-button compact-button" type="button" disabled={isBusy} onClick={onCancel}>
              <X size={15} />{t("取消")}
            </button>
          ) : removable ? (
            <button className="text-danger-button compact-button" type="button" disabled={isBusy} onClick={onRequestRemove}>
              <Trash2 size={15} />{t("移除 Agent")}
            </button>
          ) : null}
          {!isAdding ? (
            <button className="secondary-button compact-button" type="button" disabled={isBusy || isDirty} onClick={onTest}>
              {busyAction === "test" ? <LoaderCircle className="spinner" size={15} /> : <TestTube2 size={15} />}{t("测试")}
            </button>
          ) : null}
          <button className="primary-button compact-button" type="button" disabled={isBusy || !isDirty || (draft.enabled && !modelOptional && !draft.model) || Boolean(draft.model && draft.model !== savedModel && !modelCandidates.includes(draft.model))} onClick={onSave}>
            {busyAction === "save" ? <LoaderCircle className="spinner" size={15} /> : <Save size={15} />}
            {isAdding ? t("添加 Agent") : t("保存 Agent")}
          </button>
        </div>
      </footer>
    </article>
  );
}

export function ProviderProfileEditor({
  provider,
  template,
  brand,
  draft,
  busyAction,
  isAdding,
  isDirty,
  identityLocked,
  removable,
  removeConfirming,
  onDraftChange,
  onSave,
  onAddAgent,
  onCancel,
  onRequestRemove,
  onCancelRemove,
  onRemove,
}: ProviderProfileEditorProps) {
  const { t } = useI18n();
  const isBusy = busyAction !== null;
  const requiresKey = provider?.requiresApiKey ?? template?.requiresApiKey ?? false;
  const hasApiKey = provider?.hasApiKey ?? false;
  const protocol = provider?.protocol ?? template?.protocol ?? "openai-compatible";
  const credentialReady = !requiresKey || hasApiKey || Boolean(draft.apiKey);
  const title = isAdding
    ? t("连接 {provider}", { provider: template?.displayName ?? "Provider" })
    : provider?.displayName ?? "Provider";
  return (
    <article className="model-router-editor">
      <EditorHeader
        brand={brand}
        title={title}
        subtitle={protocol === "openai-compatible"
          ? t("OpenAI 兼容 API 连接")
          : protocol === "acp"
            ? t("本机 ACP Agent 连接")
            : t("本机 CLI 连接")}
        isAdding={isAdding}
        active={draft.active}
        onActiveChange={(active) => onDraftChange({ active })}
      />
      <div className="model-router-editor-fields">
        <div className="model-router-field-grid">
          <label>
            <span>{t("Provider 名称")}</span>
            <small>{t("供应商名称保持原名，不退化为 Other")}</small>
            <input
              value={draft.displayName}
              disabled={identityLocked}
              aria-readonly={identityLocked}
              onChange={(event) => onDraftChange({ displayName: event.target.value })}
            />
          </label>
          {isAdding ? (
            <label>
              <span>Provider slug</span>
              <small>{t("稳定连接标识")}</small>
              <input
                value={draft.slug}
                disabled={identityLocked}
                aria-readonly={identityLocked}
                spellCheck={false}
                onChange={(event) => onDraftChange({ slug: event.target.value })}
              />
            </label>
          ) : null}
        </div>
        {protocol === "openai-compatible" ? (
          <>
            <label>
              <span>API Base URL</span>
              <small>{t("兼容 Chat Completions 的 HTTPS 地址；本地模型可用 loopback HTTP")}</small>
              <input value={draft.baseUrl} spellCheck={false} onChange={(event) => onDraftChange({ baseUrl: event.target.value })} />
            </label>
            <label>
              <span>API Key</span>
              <small>{t("只进入系统 Keychain，设置 API 永不回显")}</small>
              <div className="secret-input-shell">
                <KeyRound size={16} />
                <input
                  type="password"
                  autoComplete="new-password"
                  value={draft.apiKey}
                  disabled={draft.clearApiKey}
                  placeholder={hasApiKey ? t("已保存；留空保持不变") : t("输入 Provider API Key")}
                  onChange={(event) => onDraftChange({ apiKey: event.target.value })}
                />
              </div>
            </label>
            {hasApiKey ? (
              <label className="clear-secret-row">
                <input
                  type="checkbox"
                  checked={draft.clearApiKey}
                  onChange={(event) => onDraftChange({ clearApiKey: event.target.checked, apiKey: "" })}
                />
                {t("清除已保存的 API Key")}
              </label>
            ) : null}
          </>
        ) : null}
      </div>
      {removeConfirming ? (
        <RemoveConfirm
          label={provider?.displayName ?? draft.displayName}
          busy={busyAction === "remove"}
          onCancel={onCancelRemove}
          onRemove={onRemove}
        />
      ) : null}
      <footer className="model-router-editor-foot">
        <span className={`credential-state ${credentialReady ? "is-ready" : ""}`}>
          <ShieldCheck size={14} />
          {requiresKey
            ? (hasApiKey ? t("Keychain 已保存") : t("需要 API Key"))
            : t("使用本机登录")}
        </span>
        <div className="model-router-editor-actions">
          {isAdding ? (
            <button className="secondary-button compact-button" type="button" disabled={isBusy} onClick={onCancel}>
              <X size={15} />{t("取消")}
            </button>
          ) : (
            <>
              {removable ? (
                <button className="text-danger-button compact-button" type="button" disabled={isBusy} onClick={onRequestRemove}>
                  <Trash2 size={15} />{t("移除连接")}
                </button>
              ) : null}
              <button className="secondary-button compact-button" type="button" disabled={isBusy} onClick={onAddAgent}>
                <Plus size={15} />{t("添加 Agent")}
              </button>
            </>
          )}
          <button className="primary-button compact-button" type="button" disabled={isBusy || !isDirty} onClick={onSave}>
            {busyAction === "save" ? <LoaderCircle className="spinner" size={15} /> : <Save size={15} />}
            {isAdding ? t("连接 Provider") : t("保存连接")}
          </button>
        </div>
      </footer>
    </article>
  );
}
