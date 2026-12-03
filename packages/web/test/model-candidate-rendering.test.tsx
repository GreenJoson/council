/**
 * @input  依赖：AgentDefinitionEditor、目录候选模型列表
 * @output 导出：模型选择控件与已保存配置 的回归测试
 * @pos    覆盖远端选项、空列表与旧配置
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AgentDefinitionEditor,
  type AgentDefinitionDraft,
} from "../src/components/ModelRouterEditor";
import type { ProviderProfile } from "../src/types/model-router";

const MOCK_TIME = "2026-01-01T00:00:00.000Z";

const PROVIDER: ProviderProfile = {
  id: "provider-kimi-code",
  slug: "kimi-code",
  displayName: "Kimi Code",
  protocol: "acp",
  requiresApiKey: false,
  hasApiKey: false,
  brandAssetId: "brand-kimi",
  runtimeDefinitionId: "kimi-code",
  status: "active",
  createdAt: MOCK_TIME,
  updatedAt: MOCK_TIME,
};

const DRAFT: AgentDefinitionDraft = {
  displayName: "Kimi",
  slug: "kimi-code",
  model: "",
  mentionAlias: "kimi",
  enabled: true,
  permissionProfile: "read_only",
  executionRole: "advisor",
};

function renderEditor(modelCandidates: readonly string[]): string {
  return renderToStaticMarkup(
    <AgentDefinitionEditor
      provider={PROVIDER}
      modelCandidates={modelCandidates}
      draft={DRAFT}
      busyAction={null}
      isAdding
      isDirty={false}
      identityLocked={false}
      removable={false}
      removeConfirming={false}
      onDraftChange={() => {}}
      onSave={() => {}}
      onTest={() => {}}
      onCancel={() => {}}
      onRequestRemove={() => {}}
      onCancelRemove={() => {}}
      onRemove={() => {}}
    />,
  );
}

describe("模型 ID 候选渲染", () => {
  it("连接返回的选项可供选择", () => {
    const markup = renderEditor(["kimi-code/k3", "kimi-code/k3-256k"]);

    expect(markup).toContain('<label for="model-router-agent-model">模型</label>');
    expect(markup).toContain('value="kimi-code/k3"');
    expect(markup).toContain('value="kimi-code/k3-256k"');
  });

  it("ACP 空列表默认可跟随 CLI 默认模型，远程接口空列表提示选择模型", () => {
    expect(renderEditor([])).toContain("跟随 CLI 默认模型");
    const remoteMarkup = renderToStaticMarkup(
      <AgentDefinitionEditor
        provider={{ ...PROVIDER, protocol: "openai-compatible", baseUrl: "https://api.example.com/v1" }}
        modelCandidates={[]}
        draft={DRAFT}
        busyAction={null}
        isAdding
        isDirty={false}
        identityLocked={false}
        removable={false}
        removeConfirming={false}
        onDraftChange={() => {}}
        onSave={() => {}}
        onTest={() => {}}
        onCancel={() => {}}
        onRequestRemove={() => {}}
        onCancelRemove={() => {}}
        onRemove={() => {}}
      />,
    );
    expect(remoteMarkup).toContain("请选择模型");
  });

  it("列表更新时仍显示草稿里上次选择的值", () => {
    const markup = renderToStaticMarkup(
      <AgentDefinitionEditor
        provider={PROVIDER}
        modelCandidates={["kimi-code/k3"]}
        draft={{ ...DRAFT, model: "kimi-code/未来还没上线的模型" }}
        busyAction={null}
        isAdding
        isDirty={false}
        identityLocked={false}
        removable={false}
        removeConfirming={false}
        onDraftChange={() => {}}
        onSave={() => {}}
        onTest={() => {}}
        onCancel={() => {}}
        onRequestRemove={() => {}}
        onCancelRemove={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(markup).toContain('value="kimi-code/未来还没上线的模型"');
  });
});
