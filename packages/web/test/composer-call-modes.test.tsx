/**
 * @input  依赖：Composer、I18nProvider 与编排能力快照
 * @output 导出：@ 点名 / 全部 Bots / 仅发帖 召唤模式与快捷 Bot 芯片渲染回归测试
 * @pos    确保所有已启用 Bot 可见可点、不可用 Bot 明确禁用原因且默认占位符兼容 E2E
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  Composer,
  ComposerDraftSession,
} from "../src/features/discussion/Composer";
import { I18nProvider } from "../src/i18n/I18nProvider";
import type { OrchestrationSnapshot } from "../src/types/orchestration";

const SNAPSHOT: OrchestrationSnapshot = {
  activeTopicId: "topic-1",
  sync: { status: "connected", label: "实时校准" },
  runs: [],
  runtimeBindings: [],
  capabilities: {
    adapters: [
      { id: "agent-claude", actorId: "claude", mentionAlias: "claude", label: "Claude", available: true },
      { id: "agent-codex", actorId: "codex", mentionAlias: "codex", label: "Codex", available: true },
      { id: "agent-kimi", actorId: "actor-kimi", mentionAlias: "kimi", label: "Kimi Code", available: true },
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

describe("Composer 召唤模式与快捷 Bot 芯片", () => {
  it("默认渲染 @ 点名、全部 Bots 计数徽标、仅发帖与快捷 @Bot 芯片", () => {
    const markup = renderToStaticMarkup(
      <I18nProvider>
        <Composer
          currentProjectName="council"
          isPublishing={false}
          allowAgentCalls
          sync={{ status: "connected", label: "SQLite 已同步" }}
          onPublish={async () => true}
          topicId="topic-1"
          orchestration={SNAPSHOT}
          orchestrationBusyAction={null}
        />
      </I18nProvider>,
    );

    expect(markup).toContain("@ 点名");
    expect(markup).toContain("全部 Bots");
    expect(markup).toContain("仅发帖");
    expect(markup).toContain(">3<");
    expect(markup).toContain("@claude");
    expect(markup).toContain("@codex");
    expect(markup).toContain("@kimi");
    expect(markup).toContain("请先完成 agy 登录。");
    expect(markup).toContain("写下公开结论、证据或回应…输入 @ 可召唤 Agent 直接回应");
  });

  it("同议题继续输入、切换召唤模式或跨议题往返编辑时，在途发布完成不会误清草稿或刚选模式", () => {
    // 场景 1：提交议题 A 后不切议题，直接在 A 继续输入新正文/关联提交，旧发布完成不得清空
    const sameTopicSession = new ComposerDraftSession("topic-a");
    sameTopicSession.editContent("第一条待发消息");
    const firstSubmit = sameTopicSession.beginSubmit();
    sameTopicSession.editContent("发布期间继续输入的第二条草稿");
    expect(sameTopicSession.settlePublished(firstSubmit)).toBeNull();
    expect(sameTopicSession.fields.content).toBe("发布期间继续输入的第二条草稿");

    // 场景 2：提交议题 A -> 切到 B -> 切回 A 修改草稿与 commit -> 再切到 B，旧发布完成既不删 A 新缓存也不清 B 可见态
    const roundTripSession = new ComposerDraftSession("topic-a");
    roundTripSession.editContent("A 旧已发正文");
    const roundTripSubmit = roundTripSession.beginSubmit();
    expect(roundTripSession.switchTopic("topic-b")?.content).toBe("");
    roundTripSession.editContent("B 草稿");
    roundTripSession.changeCallMode("all");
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

    // 场景 3：提交议题 A -> 切到 B 且未再改过 A，A 发布完成只清理 A 缓存，不影响 B
    const switchedCleanSession = new ComposerDraftSession("topic-a");
    switchedCleanSession.editContent("A 待清理正文");
    const cleanSubmit = switchedCleanSession.beginSubmit();
    switchedCleanSession.switchTopic("topic-b");
    expect(switchedCleanSession.settlePublished(cleanSubmit)).toBeNull();
    expect(switchedCleanSession.peekCachedDraft("topic-a")).toBeUndefined();

    // 场景 4：提交议题 A 后通过 changeCallMode 切到「全部 Bots」再切到 B，A 发布完成后清理已发正文但保留刚选模式
    const modeSwitchSession = new ComposerDraftSession("topic-a");
    modeSwitchSession.editContent("A 已发正文");
    const modeSubmit = modeSwitchSession.beginSubmit();
    modeSwitchSession.changeCallMode("all");
    modeSwitchSession.switchTopic("topic-b");
    expect(modeSwitchSession.settlePublished(modeSubmit)).toBeNull();
    expect(modeSwitchSession.switchTopic("topic-a")).toEqual({
      content: "",
      callMode: "all",
      isCommitEditorOpen: false,
      commitDrafts: [],
    });

    // 场景 5：同议题提交期间仅切换召唤模式未改草稿，发布完成后清空已发正文并保留新召唤模式
    const sameTopicModeSession = new ComposerDraftSession("topic-a");
    sameTopicModeSession.editContent("A 即将发出的正文");
    const sameTopicModeSubmit = sameTopicModeSession.beginSubmit();
    sameTopicModeSession.changeCallMode("none");
    expect(sameTopicModeSession.settlePublished(sameTopicModeSubmit)).toEqual({
      content: "",
      callMode: "none",
      isCommitEditorOpen: false,
      commitDrafts: [],
    });
  });
});
