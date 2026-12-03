/**
 * @vitest-environment happy-dom
 * @input  依赖：多模态设置面板、提示词润色栏、统一创作台、资产详情及可注入的仓储替身
 * @output 验证：模板/保存/连接、五维润色与写回、生图/生视频闭环参数、轮询收敛/卸载清理、视频原生播放器
 * @pos    多模态视觉闭环的前端回归证据；用独立仓储响应验证交互，不复述组件内部实现
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaSettingsPanel } from "../src/components/MediaSettingsPanel";
import { PromptEnhancerBar } from "../src/components/PromptEnhancerBar";
import type { AssetRepository } from "../src/data/assets/asset-repository";
import type { MediaRepository } from "../src/data/media/media-repository";
import { MockMediaRepository } from "../src/data/media/mock-media-repository";
import { AssetDetail } from "../src/features/assets/AssetDetail";
import { MediaStudioDialog } from "../src/features/media/MediaStudioDialog";
import { I18nProvider } from "../src/i18n/I18nProvider";
import type { Asset } from "../src/types/assets";
import type { GenerateMediaInput, MediaGenerationJob } from "../src/types/media-studio";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(element: ReactElement): { container: HTMLDivElement; root: Root } {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<I18nProvider initialLocale="zh-CN">{element}</I18nProvider>));
  return { container, root };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((item) => item.textContent?.includes(text));
  if (!(found instanceof HTMLButtonElement)) throw new Error(`找不到按钮：${text}`);
  return found;
}

function change(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  act(() => {
    element.value = value;
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

function click(element: HTMLElement): void {
  act(() => element.click());
}

function asset(id: string, kind: "image" | "video", prompt = "产品视觉"): Asset {
  return {
    id,
    kind,
    mime: kind === "video" ? "video/mp4" : "image/png",
    byteSize: 1024,
    sha256: id.padEnd(64, "a").slice(0, 64),
    prompt,
    origin: { actorId: "codex" },
    createdAt: "2026-12-03T00:00:00.000Z",
    links: [],
  };
}

function assetRepository(items: Asset[] = []): AssetRepository {
  return {
    pageSize: 60,
    listAssets: vi.fn(async () => ({ items, total: items.length, count: items.length, offset: 0, hasMore: false })),
    getAsset: vi.fn(async (id: string) => {
      const found = items.find((item) => item.id === id);
      if (!found) throw new Error("资产不存在");
      return found;
    }),
    importAsset: vi.fn(async () => items[0]!),
    uploadImage: vi.fn(async () => items[0]!),
    ingestLocalFile: vi.fn(async () => items[0]!),
    addLink: vi.fn(async (id: string) => items.find((item) => item.id === id)!),
    removeLink: vi.fn(async (id: string) => items.find((item) => item.id === id)!),
    deleteAsset: vi.fn(async () => undefined),
    thumbnailUrl: (item) => `/assets/${item.id}/thumbnail`,
    contentUrl: (item) => `/assets/${item.id}/content`,
  };
}

function job(id: string, modality: "image" | "video", status: MediaGenerationJob["status"]): MediaGenerationJob {
  return {
    id,
    projectPath: "/project",
    modality,
    providerTemplateId: modality === "image" ? "openai-compatible" : "volcengine-seedance",
    model: modality === "image" ? "gpt-image-1" : "seedance",
    prompt: "专业视觉",
    status,
    progressText: status === "running" ? "渲染中" : "已完成",
    outputAssets: status === "succeeded" ? [asset(`${id}-asset`, modality)] : [],
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:01.000Z",
  };
}

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) { this.open = true; },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event("close")); },
  });
});

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) act(() => root.unmount());
  }
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MediaSettingsPanel", () => {
  it("模板切换自动填默认值，并能保存与测试连接", async () => {
    const repository = new MockMediaRepository();
    const update = vi.spyOn(repository, "updateSettings");
    const testConnection = vi.spyOn(repository, "testConnection");
    const { container } = mount(<MediaSettingsPanel repository={repository} />);
    await flush();

    const providerSelect = [...container.querySelectorAll("select")].find((select) =>
      [...select.options].some((option) => option.value === "siliconflow"),
    );
    expect(providerSelect).toBeInstanceOf(HTMLSelectElement);
    change(providerSelect!, "siliconflow");
    const baseUrl = [...container.querySelectorAll("input")].find((input) => input.value.includes("siliconflow.cn"));
    expect(baseUrl?.value).toBe("https://api.siliconflow.cn/v1");

    click(button(container, "保存多模态配置"));
    await flush();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      image: expect.objectContaining({ templateId: "siliconflow", model: "Kwai-Kolors/Kolors" }),
    }));

    click(button(container, "测试生图连接"));
    await flush();
    expect(testConnection).toHaveBeenCalledWith("image");
    expect(container.textContent).toContain("42ms");
  });
});

describe("PromptEnhancerBar", () => {
  it("展示五维拆解，并把专业提示词和负面提示词一并写回", async () => {
    const repository = new MockMediaRepository();
    const enhance = vi.spyOn(repository, "enhancePrompt");
    const apply = vi.fn();
    const { container } = mount(
      <PromptEnhancerBar
        repository={repository}
        modality="image"
        rawPrompt="一只金属质感的机械鸟"
        context={{ topicId: "topic-1", decisionId: "decision-1", workflowRoundId: "round-1" }}
        onApplyPrompt={apply}
      />,
    );

    click(button(container, "AI 专业润色"));
    await flush();
    expect(enhance).toHaveBeenCalledWith(expect.objectContaining({
      rawPrompt: "一只金属质感的机械鸟",
      context: { topicId: "topic-1", decisionId: "decision-1", workflowRoundId: "round-1" },
    }));
    for (const label of ["主体", "构图", "光影", "镜头 / 运镜", "风格"]) {
      expect(container.textContent).toContain(label);
    }
    click(button(container, "填入英文提示词"));
    expect(apply).toHaveBeenCalledWith(expect.stringContaining("rule-of-thirds"), expect.stringContaining("模糊"));
  });
});

describe("MediaStudioDialog", () => {
  it("生图时透传参考图与闭环绑定，并在成功后回调", async () => {
    const base = new MockMediaRepository();
    const completed = job("image-job", "image", "succeeded");
    const startGeneration = vi.fn(async (input: GenerateMediaInput) => completed);
    const repository = Object.assign(base, { startGeneration });
    const onCompleted = vi.fn();
    const { container } = mount(
      <MediaStudioDialog
        isOpen
        initialPrompt="产品主视觉"
        repository={repository}
        assetRepository={assetRepository([asset("reference-1", "image")])}
        context={{ topicId: "topic-1" }}
        binding={{ assetLink: { targetKind: "decision", targetId: "decision-1", role: "output" } }}
        onClose={() => undefined}
        onCompleted={onCompleted}
      />,
    );
    await flush();
    const reference = container.querySelector<HTMLInputElement>('.media-reference-grid input[type="checkbox"]');
    expect(reference).not.toBeNull();
    click(reference!);
    click(button(container, "开始 AI 生图"));
    await flush();
    expect(startGeneration).toHaveBeenCalledWith(expect.objectContaining({
      modality: "image",
      prompt: "产品主视觉",
      referenceAssetIds: ["reference-1"],
      binding: { assetLink: { targetKind: "decision", targetId: "decision-1", role: "output" } },
    }));
    expect(container.querySelector(".media-output-preview img")?.getAttribute("src")).toContain("image-job-asset");
    expect(onCompleted).toHaveBeenCalledWith(completed);
  });

  it("生视频从 running 轮询到 succeeded，并在卸载时清掉待执行定时器", async () => {
    vi.useFakeTimers();
    const base = new MockMediaRepository();
    const running = job("video-job", "video", "running");
    const succeeded = job("video-job", "video", "succeeded");
    const startGeneration = vi.fn(async () => running);
    const getJob = vi.fn(async () => succeeded);
    const repository = Object.assign(base, { startGeneration, getJob });
    const onCompleted = vi.fn();
    const first = mount(
      <MediaStudioDialog isOpen initialMode="video" initialPrompt="镜头推进" repository={repository}
        assetRepository={assetRepository()} onClose={() => undefined} onCompleted={onCompleted} />,
    );
    await flush();
    click(button(first.container, "开始 AI 生视频"));
    await flush();
    expect(startGeneration).toHaveBeenCalledWith(expect.objectContaining({ modality: "video", aspectRatio: "16:9", resolution: "720p" }));
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    await flush();
    expect(getJob).toHaveBeenCalledWith("video-job");
    expect(first.container.querySelector("video")?.getAttribute("src")).toContain("video-job-asset");
    expect(onCompleted).toHaveBeenCalledWith(succeeded);

    const pendingBase = new MockMediaRepository();
    const pendingRepository = Object.assign(pendingBase, {
      startGeneration: vi.fn(async () => running),
      getJob: vi.fn(async () => running),
    });
    const second = mount(
      <MediaStudioDialog isOpen initialMode="video" initialPrompt="等待中的视频" repository={pendingRepository}
        assetRepository={assetRepository()} onClose={() => undefined} />,
    );
    await flush();
    click(button(second.container, "开始 AI 生视频"));
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    act(() => second.root.unmount());
    roots.splice(roots.indexOf(second.root), 1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AssetDetail", () => {
  it("视频资产使用可拖动的原生 video 播放器", async () => {
    const videoAsset = asset("video-asset", "video", "电影感转场");
    const repository = assetRepository([videoAsset]);
    const { container } = mount(
      <AssetDetail repository={repository} assetId={videoAsset.id} revision={0} sequence={[videoAsset]} />,
    );
    await flush();
    const player = container.querySelector("video");
    expect(player).not.toBeNull();
    expect(player?.hasAttribute("controls")).toBe(true);
    expect(player?.hasAttribute("playsinline")).toBe(true);
    expect(player?.getAttribute("preload")).toBe("metadata");
    expect(player?.getAttribute("src")).toBe("/assets/video-asset/content");
    expect(container.textContent).toContain("以此提示词再创作");
  });
});
