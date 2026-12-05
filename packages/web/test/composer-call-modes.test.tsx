/**
 * @vitest-environment happy-dom
 * @input  依赖：Composer、buildMentionMenuSections、ComposerDraftSession、I18nProvider 与编排能力快照
 * @output 导出：平时无常驻快捷栏、输入 @ 后弹出「最近 / BOTS / 文件」分组浮层、键盘回车插入与草稿代次隔离回归测试
 * @pos    确保 @ 召唤框严格只在输入 @ 后弹出，且分组去重、文件引用插入与并发草稿保护行为稳定
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMentionMenuSections,
  Composer,
  ComposerDraftSession,
} from "../src/features/discussion/Composer";
import { I18nProvider } from "../src/i18n/I18nProvider";
import type { OrchestrationSnapshot } from "../src/types/orchestration";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

function mount(node: ReactElement): void {
  act(() => root.render(<I18nProvider initialLocale="zh-CN">{node}</I18nProvider>));
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string, cursor = value.length): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.setSelectionRange(cursor, cursor);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

const SNAPSHOT: OrchestrationSnapshot = {
  activeTopicId: "topic-1",
  sync: { status: "connected", label: "实时校准" },
  runs: [],
  runtimeBindings: [
    {
      id: "rb-1",
      topicId: "topic-1",
      agentId: "agent-claude",
      runtimeSessionId: "sess-1",
      status: "idle",
      createdAt: "2026-12-03T00:00:00Z",
      updatedAt: "2026-12-03T00:00:00Z",
    },
  ],
  capabilities: {
    adapters: [
      { id: "agent-claude", actorId: "claude", mentionAlias: "claude", label: "哲学家胞弟", available: true },
      { id: "agent-codex", actorId: "codex", mentionAlias: "codex", label: "最强审核", available: true },
      { id: "agent-deepseek", actorId: "actor-ds", mentionAlias: "deepseek", label: "蓝肥鱼", available: true },
      {
        id: "agent-agy",
        actorId: "actor-agy",
        mentionAlias: "agy",
        label: "Antigravity",
        available: false,
        limitation: "请先完成 agy 登录。",
      },
    ],
  },
};

describe("Composer 输入 @ 后弹出分组候选浮层", () => {
  it("未输入 @ 时不显示任何常驻 Bot 栏或浮层；输入 @ 后弹出「最近 / BOTS / 文件」并支持回车选择", async () => {
    const fakeFiles = [
      { name: "_README.md", relativePath: "_README.md" },
      { name: "Composer.tsx", relativePath: "src/features/discussion/Composer.tsx" },
    ];
    mount(
      <Composer
        currentProjectName="council"
        isPublishing={false}
        allowAgentCalls
        sync={{ status: "connected", label: "Rust 本地库已连接" }}
        onPublish={async () => true}
        topicId="topic-1"
        orchestration={SNAPSHOT}
        orchestrationBusyAction={null}
        listProjectFiles={async (_topicId, query) => {
          const q = query.trim().toLowerCase();
          return fakeFiles.filter((f) => !q || f.name.toLowerCase().includes(q) || f.relativePath.toLowerCase().includes(q));
        }}
      />,
    );

    // 1. 初始状态：无常驻 @ 点名条，无 @ 弹窗
    expect(container.querySelector(".composer-call-bar")).toBeNull();
    expect(container.querySelector("[role='listbox']")).toBeNull();
    expect(container.textContent).not.toContain("哲学家胞弟");

    // 2. 输入 @ 后立即弹出分组卡片
    const textarea = container.querySelector("textarea")!;
    act(() => {
      setTextareaValue(textarea, "@", 1);
    });
    // 等待异步项目文件检索完成
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const listbox = container.querySelector("[role='listbox']");
    expect(listbox).not.toBeNull();
    const headers = [...container.querySelectorAll(".mention-section-header")].map((el) => el.textContent);
    expect(headers).toEqual(["最近", "BOTS", "文件"]);
    expect(container.textContent).toContain("_README.md");
    expect(container.textContent).toContain("聊天");

    // 已出现在「最近」的「哲学家胞弟」不会在「BOTS」重复出现
    const titles = [...container.querySelectorAll(".mention-option-title")].map((el) => el.textContent);
    expect(titles.filter((t) => t === "哲学家胞弟")).toHaveLength(1);
    expect(titles).toContain("最强审核");
    expect(titles).toContain("蓝肥鱼");
    expect(titles).toContain("全部 Bots");
    expect(container.textContent).toContain("请先完成 agy 登录。");

    // 3. 回车选中第一项（「哲学家胞弟」），自动替换为 @claude 并收起浮层
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(textarea.value).toBe("@claude ");
    expect(container.querySelector("[role='listbox']")).toBeNull();

    // 4. 继续输入 @_README 过滤项目文件并回车插入 Markdown 文件引用
    const nextVal = "@claude 看下 @_README";
    act(() => {
      setTextareaValue(textarea, nextVal, nextVal.length);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 90));
    });
    expect(container.textContent).toContain("_README.md");
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(textarea.value).toBe("@claude 看下 [_README.md](_README.md) ");
    expect(container.querySelector("[role='listbox']")).toBeNull();
  });

  it("buildMentionMenuSections 按「最近 → BOTS → 文件」分组并去重", () => {
    const { sections, flatEntries } = buildMentionMenuSections({
      adapters: SNAPSHOT.capabilities!.adapters,
      recentAdapterIds: ["agent-deepseek", "agent-claude"],
      files: [{ name: "_README.md", relativePath: "_README.md" }],
      query: "",
      allowAgentCalls: true,
    });

    expect(sections.map((s) => s.id)).toEqual(["recent", "bots", "files"]);
    expect(sections[0]?.items.map((i) => i.entry.kind === "adapter" && i.entry.adapter.label)).toEqual([
      "蓝肥鱼",
      "哲学家胞弟",
    ]);
    expect(
      sections[1]?.items.map((i) =>
        i.entry.kind === "adapter" ? i.entry.adapter.label : i.entry.kind,
      ),
    ).toEqual(["最强审核", "Antigravity", "all"]);
    expect(flatEntries).toHaveLength(6);
  });

  it("同议题继续输入或跨议题往返编辑时，在途发布完成不会误清草稿", () => {
    const sameTopicSession = new ComposerDraftSession("topic-a");
    sameTopicSession.editContent("第一条待发消息");
    const firstSubmit = sameTopicSession.beginSubmit();
    sameTopicSession.editContent("发布期间继续输入的第二条草稿");
    expect(sameTopicSession.settlePublished(firstSubmit)).toBeNull();
    expect(sameTopicSession.fields.content).toBe("发布期间继续输入的第二条草稿");

    const roundTripSession = new ComposerDraftSession("topic-a");
    roundTripSession.editContent("A 旧已发正文");
    const roundTripSubmit = roundTripSession.beginSubmit();
    expect(roundTripSession.switchTopic("topic-b")?.content).toBe("");
    roundTripSession.editContent("B 草稿");
    expect(roundTripSession.switchTopic("topic-a")?.content).toBe("A 旧已发正文");
    roundTripSession.editContent("A 新编辑草稿");
    roundTripSession.editCommitState(() => ({
      isCommitEditorOpen: true,
      commitDrafts: [{ repository: ".", commits: "abc1234" }],
    }));
    expect(roundTripSession.switchTopic("topic-b")?.content).toBe("B 草稿");
    expect(roundTripSession.settlePublished(roundTripSubmit)).toBeNull();
    expect(roundTripSession.peekCachedDraft("topic-a")?.content).toBe("A 新编辑草稿");
    expect(roundTripSession.peekCachedDraft("topic-a")?.commitDrafts).toEqual([
      { repository: ".", commits: "abc1234" },
    ]);

    const switchedCleanSession = new ComposerDraftSession("topic-a");
    switchedCleanSession.editContent("A 待清理正文");
    const cleanSubmit = switchedCleanSession.beginSubmit();
    switchedCleanSession.switchTopic("topic-b");
    expect(switchedCleanSession.settlePublished(cleanSubmit)).toBeNull();
    expect(switchedCleanSession.peekCachedDraft("topic-a")).toBeUndefined();
  });
});
