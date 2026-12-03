/**
 * @input  依赖：界面语言上下文、当前项目名、消息类型、议题开放状态、同步/发布状态、提交回调、关联 commit、引用种子与自动轮次快照
 *         （用于 @Agent / @all 召唤自动补全、全部 Bots 模式、可用性与"每议题一个活动 run"冲突判断）
 * @output 导出：Composer 公开回复编辑器（含「@ 点名 / 全部 Bots / 仅发帖」模式切换与快捷 Bot 点名条）、结构化关联提交、
 *         「引用图片」/粘贴图片（use-composer-images）、按议题隔离草稿与已决议题召唤禁用边界
 * @pos    将用户可见结论发布到共享 Council 时间线，并承接消息卡片发起的引用回复；
 *         支持 @ 点名（含 @all 与点击快捷芯片）、全部可用 Bots 依次作答、以及在运行期间不中断讨论的仅发帖模式
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { AgentPortrait } from "../../components/AgentPortrait";
import { AtSign, Bot, FolderGit2, GitCommitHorizontal, ImagePlus, Link2, ListTodo, MessageSquareText, MessagesSquare, Plus, Send, TriangleAlert, Users, Workflow, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n/I18nProvider";
import {
  buildCommitAssociationContent,
  expandCommitAssociationDrafts,
  MAX_COMMIT_ASSOCIATIONS,
  type CommitAssociationDraft,
  validateCommitAssociationDrafts,
} from "../../data/commit-association";
import {
  findActiveMentionQuery,
  getMentionToken,
  hasMentionAttempt,
  parseMentions,
  toggleMentionInText,
} from "../../data/mention-parser";
import type { MessageKind, SyncState } from "../../types/council";
import type { OrchestrationAdapter, OrchestrationSnapshot } from "../../types/orchestration";
import {
  getCreateRunBlockedReason,
  getTopicAgentCallBlockedReason,
} from "./AutoRoundsPanel";
import { COMPOSER_IMAGE_ACCEPT, useComposerImages } from "./use-composer-images";

/** 引用回复种子：text 是待插入的引用文本，nonce 保证连续引用同一条消息也能重新触发插入 */
export interface QuoteSeed {
  text: string;
  nonce: number;
}

/**
 * @claude/@codex 召唤成功时随 onPublish 一起交给调用方的补充信息。
 * responseKind 仅供互评等指定轮次使用，普通召唤由 Agent 标记自己的回复。
 * adapterIds 指定发言顺序。每位成员可见前面成员的公开回复。
 */
export interface MentionPublishRequest {
  adapterIds: string[];
  instruction: string;
  responseKind?: MessageKind;
  /** 按 adapterId 覆盖各自的指令（一键互评要告诉每位 Agent 去评谁）；缺省用 instruction */
  instructions?: Readonly<Record<string, string>>;
}

export interface ComposerProps {
  /** 当前议题所属项目；当前项目提交在协议中固定保存为相对路径 . */
  currentProjectName: string;
  isPublishing: boolean;
  allowAgentCalls: boolean;
  sync: SyncState;
  /**
   * mention 非空时：kind 固定传入 "note"（这条消息是指令性发言，不是提案本身）；
   * 调用方（App）应在公开发帖成功后额外发起一次 createRun + startRun，
   * 普通召唤启用回复自动标记。
   */
  onPublish: (kind: MessageKind, content: string, mention?: MentionPublishRequest) => Promise<boolean>;
  quoteSeed?: QuoteSeed | null;
  /** 当前议题 id，用于从 orchestration 快照里筛出"属于本议题"的 Run 判断活动冲突 */
  topicId: string;
  orchestration: OrchestrationSnapshot | null;
  orchestrationBusyAction: string | null;
  /**
   * 模式切换「派任务 / 起流水线」：不在编辑器内建表单，只把当前草稿交给壳层打开对话框；
   * 两个都缺省时不渲染切换条（测试与独立使用场景）。
   */
  onOpenTaskCreate?: (draft: string) => void;
  onOpenPipelineCreate?: (draft: string) => void;
}

export type ComposerCallMode = "mention" | "all" | "none";

export interface ComposerDraftFields {
  content: string;
  callMode: ComposerCallMode;
  isCommitEditorOpen: boolean;
  commitDrafts: CommitAssociationDraft[];
}

export interface TopicComposerDraft extends ComposerDraftFields {
  generation: number;
}

const EMPTY_DRAFT_FIELDS: ComposerDraftFields = {
  content: "",
  callMode: "mention",
  isCommitEditorOpen: false,
  commitDrafts: [],
};

export class ComposerDraftSession {
  #activeTopicId: string;
  #fields: ComposerDraftFields = { ...EMPTY_DRAFT_FIELDS };
  #generation = 0;
  readonly #drafts = new Map<string, TopicComposerDraft>();

  constructor(initialTopicId: string) {
    this.#activeTopicId = initialTopicId;
  }

  get activeTopicId(): string {
    return this.#activeTopicId;
  }

  get fields(): ComposerDraftFields {
    return this.#fields;
  }

  get generation(): number {
    return this.#generation;
  }

  editContent(next: string | ((current: string) => string)): ComposerDraftFields {
    const content = typeof next === "function" ? next(this.#fields.content) : next;
    this.#generation += 1;
    this.#fields = { ...this.#fields, content };
    return this.#fields;
  }

  changeCallMode(nextMode: ComposerCallMode): ComposerDraftFields {
    if (nextMode === this.#fields.callMode) {
      return this.#fields;
    }
    this.#fields = { ...this.#fields, callMode: nextMode };
    return this.#fields;
  }

  editCommitState(
    updater: (current: Pick<ComposerDraftFields, "isCommitEditorOpen" | "commitDrafts">) => Pick<ComposerDraftFields, "isCommitEditorOpen" | "commitDrafts">,
  ): ComposerDraftFields {
    this.#generation += 1;
    const nextCommit = updater({
      isCommitEditorOpen: this.#fields.isCommitEditorOpen,
      commitDrafts: this.#fields.commitDrafts,
    });
    this.#fields = { ...this.#fields, ...nextCommit };
    return this.#fields;
  }

  switchTopic(nextTopicId: string): ComposerDraftFields | null {
    if (nextTopicId === this.#activeTopicId) {
      return null;
    }
    this.#drafts.set(this.#activeTopicId, {
      ...this.#fields,
      generation: this.#generation,
    });
    this.#activeTopicId = nextTopicId;
    const restored = this.#drafts.get(nextTopicId);
    this.#generation = restored?.generation ?? 0;
    this.#fields = restored
      ? {
          content: restored.content,
          callMode: restored.callMode,
          isCommitEditorOpen: restored.isCommitEditorOpen,
          commitDrafts: restored.commitDrafts,
        }
      : { ...EMPTY_DRAFT_FIELDS };
    return this.#fields;
  }

  beginSubmit(): { submittedTopicId: string; submittedGeneration: number } {
    return {
      submittedTopicId: this.#activeTopicId,
      submittedGeneration: this.#generation,
    };
  }

  settlePublished(token: { submittedTopicId: string; submittedGeneration: number }): ComposerDraftFields | null {
    if (token.submittedTopicId === this.#activeTopicId) {
      if (this.#generation !== token.submittedGeneration) {
        return null;
      }
      this.#drafts.delete(token.submittedTopicId);
      this.#fields = {
        ...this.#fields,
        content: "",
        isCommitEditorOpen: false,
        commitDrafts: [],
      };
      return this.#fields;
    }
    const saved = this.#drafts.get(token.submittedTopicId);
    if (saved && saved.generation === token.submittedGeneration) {
      if (saved.callMode === "mention") {
        this.#drafts.delete(token.submittedTopicId);
      } else {
        this.#drafts.set(token.submittedTopicId, {
          content: "",
          callMode: saved.callMode,
          isCommitEditorOpen: false,
          commitDrafts: [],
          generation: saved.generation,
        });
      }
    }
    return null;
  }

  peekCachedDraft(topicId: string): TopicComposerDraft | undefined {
    return this.#drafts.get(topicId);
  }
}

type MentionMenuEntry =
  | { kind: "all"; adapters: OrchestrationAdapter[] }
  | { kind: "adapter"; adapter: OrchestrationAdapter };

export function Composer({
  currentProjectName,
  isPublishing,
  allowAgentCalls,
  sync,
  onPublish,
  quoteSeed,
  topicId,
  orchestration,
  orchestrationBusyAction,
  onOpenTaskCreate,
  onOpenPipelineCreate,
}: ComposerProps) {
  const { t } = useI18n();
  const draftSessionRef = useRef<ComposerDraftSession | null>(null);
  draftSessionRef.current ??= new ComposerDraftSession(topicId);
  const draftSession = draftSessionRef.current;
  const [draft, setDraft] = useState<ComposerDraftFields>(() => draftSession.fields);
  const { content, callMode, isCommitEditorOpen, commitDrafts } = draft;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const appliedQuoteNonceRef = useRef<number | null>(null);
  const [isMentionMenuOpen, setIsMentionMenuOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionStart, setMentionStart] = useState<number | null>(null);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);

  useEffect(() => {
    const restored = draftSession.switchTopic(topicId);
    if (!restored) {
      return;
    }
    setDraft(restored);
    setIsMentionMenuOpen(false);
  }, [topicId, draftSession]);

  const mentionAdapters: OrchestrationAdapter[] = orchestration?.capabilities?.adapters ?? [];
  const availableAdapters = useMemo(
    () => mentionAdapters.filter((adapter) => adapter.available),
    [mentionAdapters],
  );
  const isOrchestrationOffline = orchestration?.sync.status === "offline";
  const runsForTopic = orchestration?.activeTopicId === topicId ? orchestration.runs : [];
  const mentionRunBlockedReason = getCreateRunBlockedReason(runsForTopic, orchestrationBusyAction);

  /*
   * 输入框高度跟着草稿走：两行起，到 CSS 里的上限封顶后自己滚。
   * 挂在 content 上而不是 onChange 里，是因为引用回复、发布后清空这两条路
   * 都是直接改 state 的——只认按键就会漏掉它们，把高度留在上一稿的尺寸上。
   */
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${String(textarea.scrollHeight)}px`;
  }, [content]);

  // 引用回复：把消息卡片发起的引用文本追加到草稿开头，再聚焦并把光标移到末尾方便续写
  useEffect(() => {
    if (!quoteSeed || appliedQuoteNonceRef.current === quoteSeed.nonce) {
      return;
    }
    appliedQuoteNonceRef.current = quoteSeed.nonce;
    setIsMentionMenuOpen(false);
    setDraft(draftSession.editContent((current) => `${quoteSeed.text}${current}`));
    const frameId = requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
    return () => cancelAnimationFrame(frameId);
  }, [quoteSeed]);

  const mentionMenuEntries = useMemo<MentionMenuEntry[]>(() => {
    if (!isMentionMenuOpen || callMode === "none") {
      return [];
    }
    const query = mentionQuery.toLocaleLowerCase();
    const filteredAdapters = !query
      ? mentionAdapters
      : mentionAdapters.filter(
          (adapter) =>
            getMentionToken(adapter).toLocaleLowerCase().includes(query)
            || adapter.label.toLocaleLowerCase().includes(query),
        );
    const includeAllEntry =
      availableAdapters.length > 1
      && (!query || "all".includes(query) || "bots".includes(query) || "全体".includes(query));
    return [
      ...(includeAllEntry ? [{ kind: "all" as const, adapters: availableAdapters }] : []),
      ...filteredAdapters.map((adapter) => ({ kind: "adapter" as const, adapter })),
    ];
  }, [isMentionMenuOpen, callMode, mentionQuery, mentionAdapters, availableAdapters]);

  const explicitMention = useMemo(() => parseMentions(content, mentionAdapters), [content, mentionAdapters]);
  const hasAttempt = useMemo(() => hasMentionAttempt(content), [content]);
  const members = orchestration?.activeTopicId === topicId ? orchestration.discussionGroup?.filter(row => row.member) : [];

  const mention = useMemo(() => {
    if (callMode === "none") {
      return null;
    }
    if (callMode === "all") {
      const trimmed = explicitMention?.instruction ?? content.trim();
      if (!trimmed) {
        return null;
      }
      return {
        adapterIds: availableAdapters.map((adapter) => adapter.id),
        instruction: trimmed,
      };
    }
    if (explicitMention) {
      return explicitMention;
    }
    if (allowAgentCalls && content.trim() && members?.length && !hasAttempt) {
      return { adapterIds: members.map((row) => row.agentId), instruction: content.trim() };
    }
    return null;
  }, [callMode, explicitMention, content, availableAdapters, allowAgentCalls, members, hasAttempt]);

  const missingMember = callMode === "mention"
    && Boolean(mention?.adapterIds.some((id) => !mentionAdapters.some((adapter) => adapter.id === id)));
  const mentionTargets = mention
    ? mention.adapterIds.flatMap((id) => mentionAdapters.filter((adapter) => adapter.id === id))
    : [];
  const unavailableTarget = mentionTargets.find((adapter) => !adapter.available);

  type MentionStatus =
    | { kind: "none" }
    | { kind: "ready"; adapters: OrchestrationAdapter[]; agents: string }
    | { kind: "blocked"; reason: string };

  let mentionStatus: MentionStatus = { kind: "none" };
  if (callMode === "all" && content.trim().length > 0) {
    if (!allowAgentCalls) {
      mentionStatus = {
        kind: "blocked",
        reason: t(
          getTopicAgentCallBlockedReason(false)
            ?? "议题已经决策，不能再通过 @ 召唤 Agent。",
        ),
      };
    } else if (isOrchestrationOffline) {
      mentionStatus = { kind: "blocked", reason: t("自动编排当前离线，暂时无法通过 @ 召唤 Agent。") };
    } else if (availableAdapters.length === 0) {
      mentionStatus = {
        kind: "blocked",
        reason: t("当前没有可直接调用的可用 Bot，请先检查 CLI 登录或模型路由配置。"),
      };
    } else if (mentionRunBlockedReason) {
      mentionStatus = { kind: "blocked", reason: t(mentionRunBlockedReason) };
    } else if (mention) {
      mentionStatus = {
        kind: "ready",
        adapters: availableAdapters,
        agents: availableAdapters.map((adapter) => adapter.label).join(t("、")),
      };
    }
  } else if (callMode === "mention") {
    if (missingMember) {
      mentionStatus = { kind: "blocked", reason: t("群成员不可用，请调整成员或点名可用的 Agent。") };
    } else if (mention && mentionTargets.length > 0) {
      if (!allowAgentCalls) {
        mentionStatus = {
          kind: "blocked",
          reason: t(
            getTopicAgentCallBlockedReason(false)
              ?? "议题已经决策，不能再通过 @ 召唤 Agent。",
          ),
        };
      } else if (unavailableTarget) {
        mentionStatus = {
          kind: "blocked",
          reason: unavailableTarget.limitation ?? t("{agent} 当前不能被 Web 主动调用。", {
            agent: unavailableTarget.label,
          }),
        };
      } else if (mentionRunBlockedReason) {
        mentionStatus = { kind: "blocked", reason: t(mentionRunBlockedReason) };
      } else {
        mentionStatus = {
          kind: "ready",
          adapters: mentionTargets,
          agents: mentionTargets.map((adapter) => adapter.label).join(t("、")),
        };
      }
    } else if (isOrchestrationOffline && hasAttempt) {
      mentionStatus = { kind: "blocked", reason: t("自动编排当前离线，暂时无法通过 @ 召唤 Agent。") };
    } else if (hasAttempt && !explicitMention && content.replace(/@[\w-]+/gu, "").trim().length > 0) {
      mentionStatus = {
        kind: "blocked",
        reason: t("未识别的 @ 召唤对象，请从候选列表选择可用的 Bot，或切换为「仅发帖」。"),
      };
    }
  }

  const commitTargets = useMemo(
    () => expandCommitAssociationDrafts(commitDrafts),
    [commitDrafts],
  );
  const commitAssociationError = validateCommitAssociationDrafts(commitDrafts);
  const hasCommitAssociations = commitTargets.length > 0 && !commitAssociationError;
  const hasCurrentProjectDraft = commitDrafts.some((draft) => draft.repository.trim() === ".");
  const canPublish = (content.trim().length > 0 || hasCommitAssociations)
    && !isPublishing
    && mentionStatus.kind !== "blocked"
    && !commitAssociationError;

  function toggleCommitEditor(): void {
    setDraft(draftSession.editCommitState((current) => {
      if (current.isCommitEditorOpen) {
        return {
          isCommitEditorOpen: false,
          commitDrafts: validateCommitAssociationDrafts(current.commitDrafts) ? [] : current.commitDrafts,
        };
      }
      return {
        isCommitEditorOpen: true,
        commitDrafts: current.commitDrafts.length === 0
          ? [{ repository: ".", commits: "" }]
          : current.commitDrafts,
      };
    }));
  }

  function updateCommitDraft(
    index: number,
    field: keyof CommitAssociationDraft,
    value: string,
  ): void {
    setDraft(draftSession.editCommitState((current) => ({
      ...current,
      commitDrafts: current.commitDrafts.map((target, targetIndex) =>
        targetIndex === index ? { ...target, [field]: value } : target),
    })));
  }

  function removeCommitDraft(index: number): void {
    setDraft(draftSession.editCommitState((current) => ({
      ...current,
      commitDrafts: current.commitDrafts.filter((_target, targetIndex) => targetIndex !== index),
    })));
  }

  /** 在光标处插入独立一行的片段（图片引用）；用函数式更新，上传期间用户继续输入也不会被覆盖。 */
  function insertAtCursor(snippet: string): void {
    const textarea = textareaRef.current;
    let nextCursor = 0;
    setDraft(draftSession.editContent((current) => {
      const start = Math.min(textarea?.selectionStart ?? current.length, current.length);
      const end = Math.min(Math.max(textarea?.selectionEnd ?? start, start), current.length);
      const before = current.slice(0, start);
      const after = current.slice(end);
      const prefix = before && !before.endsWith("\n") ? "\n" : "";
      const suffix = after && !after.startsWith("\n") ? "\n" : "";
      const inserted = `${prefix}${snippet}${suffix}`;
      nextCursor = before.length + inserted.length;
      return `${before}${inserted}${after}`;
    }));
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  const images = useComposerImages({ onInsert: insertAtCursor });

  function changeCallMode(nextMode: ComposerCallMode): void {
    const nextDraft = draftSession.changeCallMode(nextMode);
    if (nextDraft === draft) {
      return;
    }
    setDraft(nextDraft);
    if (nextMode !== "mention") {
      setIsMentionMenuOpen(false);
    }
  }

  function applyMentionEntry(entry: MentionMenuEntry): void {
    if (mentionStart === null) {
      return;
    }
    if (entry.kind === "adapter" && !entry.adapter.available) {
      return;
    }
    const token = entry.kind === "all" ? "all" : getMentionToken(entry.adapter);
    const textarea = textareaRef.current;
    const cursor = textarea?.selectionStart ?? content.length;
    const before = content.slice(0, mentionStart);
    const after = content.slice(cursor);
    const inserted = `@${token} `;
    const nextContent = `${before}${inserted}${after}`;
    if (callMode === "none") {
      draftSession.changeCallMode("mention");
    }
    setDraft(draftSession.editContent(nextContent));
    setIsMentionMenuOpen(false);
    const nextCursor = before.length + inserted.length;
    requestAnimationFrame(() => {
      textarea?.focus();
      textarea?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function toggleQuickMention(adapter: OrchestrationAdapter): void {
    if (!adapter.available) {
      return;
    }
    if (callMode !== "mention") {
      draftSession.changeCallMode("mention");
    }
    setIsMentionMenuOpen(false);
    setDraft(draftSession.editContent((current) => toggleMentionInText(current, adapter, mentionAdapters)));
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
  }

  function handleContentChange(event: React.ChangeEvent<HTMLTextAreaElement>): void {
    const value = event.target.value;
    setDraft(draftSession.editContent(value));
    if (callMode === "none") {
      setIsMentionMenuOpen(false);
      return;
    }
    const cursor = event.target.selectionStart ?? value.length;
    const active = findActiveMentionQuery(value, cursor);
    if (active) {
      setIsMentionMenuOpen(true);
      setMentionQuery(active.query);
      setMentionStart(active.start);
      setActiveMentionIndex(0);
    } else {
      setIsMentionMenuOpen(false);
    }
  }

  function handleTextareaKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (isMentionMenuOpen && mentionMenuEntries.length > 0 && !event.metaKey && !event.ctrlKey) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveMentionIndex((current) => (current + 1) % mentionMenuEntries.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveMentionIndex(
          (current) => (current - 1 + mentionMenuEntries.length) % mentionMenuEntries.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const entry = mentionMenuEntries[activeMentionIndex];
        const entryAvailable = entry?.kind === "all" || (entry?.kind === "adapter" && entry.adapter.available);
        if (entry && entryAvailable) {
          event.preventDefault();
          applyMentionEntry(entry);
        } else if (event.key === "Enter") {
          // 高亮的候选当前不可用：吞掉换行，但不插入，等用户切到可用候选或自行取消
          event.preventDefault();
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setIsMentionMenuOpen(false);
        return;
      }
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canPublish) {
      return;
    }
    const submitToken = draftSession.beginSubmit();
    const trimmed = content.trim();
    const mentionPayload: MentionPublishRequest | undefined =
      mentionStatus.kind === "ready" && mention
        ? { adapterIds: mention.adapterIds, instruction: mention.instruction }
        : undefined;
    const publishedContent = hasCommitAssociations
      ? buildCommitAssociationContent(trimmed, commitTargets, t("补充本次修复对应的提交记录。"))
      : trimmed;
    const published = await onPublish(
      "note",
      publishedContent,
      mentionPayload,
    );
    if (published) {
      const settledDraft = draftSession.settlePublished(submitToken);
      if (settledDraft) {
        setDraft(settledDraft);
        setIsMentionMenuOpen(false);
      }
    }
  }

  const publishLabel = isPublishing
    ? t("发布中…")
    : mentionStatus.kind === "ready"
      ? t("发布并召唤 {agent}", { agent: mentionStatus.agents })
      : hasCommitAssociations
        ? t("发布提交记录")
        : t("发布");

  return (
    <form className="composer" onSubmit={(event) => void handleSubmit(event)}>
      <div className="composer-meta">
        {onOpenTaskCreate || onOpenPipelineCreate ? (
          <div className="segment-control composer-mode-switch" role="group" aria-label={t("编辑器模式")}>
            <button className="segment-option active" type="button" aria-pressed="true">
              <MessagesSquare size={13} aria-hidden="true" />
              {t("讨论")}
            </button>
            {onOpenTaskCreate ? (
              <button className="segment-option" type="button" aria-pressed="false"
                onClick={() => onOpenTaskCreate(content)}>
                <ListTodo size={13} aria-hidden="true" />
                {t("派任务")}
              </button>
            ) : null}
            {onOpenPipelineCreate ? (
              <button className="segment-option" type="button" aria-pressed="false"
                onClick={() => onOpenPipelineCreate(content)}>
                <Workflow size={13} aria-hidden="true" />
                {t("起流水线")}
              </button>
            ) : null}
          </div>
        ) : null}
        <span className="shared-notice">
          <Link2 size={13} />
          {t(sync.label)}
        </span>
      </div>

      {allowAgentCalls && mentionAdapters.length > 0 ? (
        <div className="composer-call-bar">
          <div className="segment-control composer-call-modes" role="group" aria-label={t("召唤模式")}>
            <button
              className={`segment-option ${callMode === "mention" ? "active" : ""}`}
              type="button"
              aria-pressed={callMode === "mention"}
              onClick={() => changeCallMode("mention")}
            >
              <AtSign size={12} aria-hidden="true" />
              {t("@ 点名")}
            </button>
            <button
              className={`segment-option ${callMode === "all" ? "active" : ""}`}
              type="button"
              aria-pressed={callMode === "all"}
              onClick={() => changeCallMode("all")}
            >
              <Users size={12} aria-hidden="true" />
              {t("全部 Bots")}
              {availableAdapters.length > 0 ? (
                <span className="composer-mode-badge">{availableAdapters.length}</span>
              ) : null}
            </button>
            <button
              className={`segment-option ${callMode === "none" ? "active" : ""}`}
              type="button"
              aria-pressed={callMode === "none"}
              onClick={() => changeCallMode("none")}
            >
              <MessageSquareText size={12} aria-hidden="true" />
              {t("仅发帖")}
            </button>
          </div>
          {callMode === "mention" ? (
            <div className="composer-bot-chips" role="group" aria-label={t("快捷点名")}>
              {mentionAdapters.map((adapter) => {
                const token = getMentionToken(adapter);
                const selected = Boolean(explicitMention?.adapterIds.includes(adapter.id));
                return (
                  <button
                    key={adapter.id}
                    type="button"
                    disabled={!adapter.available}
                    aria-pressed={selected}
                    title={adapter.available
                      ? `@${token} · ${adapter.label}`
                      : adapter.limitation ?? t("{agent} 当前不能被 Web 主动调用。", { agent: adapter.label })}
                    className={`composer-bot-chip ${selected ? "is-selected" : ""} ${adapter.available ? "" : "is-disabled"}`}
                    onClick={() => toggleQuickMention(adapter)}
                  >
                    <span>@{token}</span>
                    <small>{adapter.label}</small>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <label className="composer-editor">
        <span className="sr-only">{t("公开回复内容")}</span>
        <textarea
          ref={textareaRef}
          value={content}
          onChange={handleContentChange}
          onKeyDown={handleTextareaKeyDown}
          onPaste={images.handlePaste}
          placeholder={
            callMode === "all"
              ? t("写下公开结论、证据或回应…所有可用 Bot 将依次回答")
              : callMode === "none"
                ? t("写下公开结论、证据或补充说明…仅发布消息，不触发 Bot")
                : t("写下公开结论、证据或回应…输入 @ 可召唤 Agent 直接回应")
          }
          rows={2}
        />
        {isMentionMenuOpen ? (
          <div className="mention-menu" role="listbox" aria-label={t("召唤 Agent")}>
            {mentionMenuEntries.length > 0 ? (
              mentionMenuEntries.map((entry, index) => {
                if (entry.kind === "all") {
                  return (
                    <button
                      className={`mention-option ${index === activeMentionIndex ? "active" : ""}`}
                      type="button"
                      key="__all_bots__"
                      role="option"
                      aria-selected={index === activeMentionIndex}
                      onMouseEnter={() => setActiveMentionIndex(index)}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        applyMentionEntry(entry);
                      }}
                    >
                      <span className="agent-avatar agent-council agent-avatar-small">
                        <Users size={13} aria-hidden="true" />
                      </span>
                      <span className="mention-option-body">
                        <strong>@all · {t("全部可用 Bot")}</strong>
                        <small>{entry.adapters.map((item) => item.label).join(t("、"))}</small>
                      </span>
                    </button>
                  );
                }
                const candidate = entry.adapter;
                return (
                  <button
                    className={`mention-option ${index === activeMentionIndex ? "active" : ""} ${
                      candidate.available ? "" : "is-disabled"
                    }`}
                    type="button"
                    key={candidate.id}
                    role="option"
                    aria-selected={index === activeMentionIndex}
                    aria-disabled={!candidate.available}
                    disabled={!candidate.available}
                    onMouseEnter={() => setActiveMentionIndex(index)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      applyMentionEntry(entry);
                    }}
                  >
                    <span className={`agent-avatar agent-${candidate.actorId} agent-avatar-small`}>
                      <AgentPortrait identity={candidate.actorId} size={21}>{candidate.label.slice(0, 2).toUpperCase()}</AgentPortrait>
                    </span>
                    <span className="mention-option-body">
                      <strong>{candidate.label} <em className="mention-option-alias">@{getMentionToken(candidate)}</em></strong>
                      <small>{candidate.available
                        ? t("可主动调用")
                        : candidate.limitation ?? t("当前不可主动调用")}</small>
                    </span>
                  </button>
                );
              })
            ) : (
              <p className="mention-menu-empty">{t("没有匹配的 Agent")}</p>
            )}
          </div>
        ) : null}
      </label>

      {isCommitEditorOpen ? (
        <section className="commit-association-editor" aria-label={t("关联提交")}>
          <div className="commit-association-heading">
            <div>
              <strong>{t("关联修复提交")}</strong>
              <small>{t("一个仓库可粘贴多个 SHA；逗号、空格或换行均可分隔")}</small>
            </div>
            <span>{t("{count}/{max} 个提交", {
              count: commitTargets.length,
              max: MAX_COMMIT_ASSOCIATIONS,
            })}</span>
          </div>
          <div className="commit-association-rows">
            {commitDrafts.map((target, index) => (
              <div className="commit-association-row" key={index}>
                {target.repository === "." ? (
                  <div className="commit-repository-context">
                    <span>{t("项目")}</span>
                    <strong title={currentProjectName}>{currentProjectName}</strong>
                  </div>
                ) : (
                  <label>
                    <span>{t("其他仓库")}</span>
                    <input
                      type="text"
                      value={target.repository}
                      disabled={isPublishing}
                      placeholder="../another-repository"
                      aria-label={t("第 {index} 个仓库路径", { index: index + 1 })}
                      onChange={(event) => updateCommitDraft(index, "repository", event.target.value)}
                    />
                  </label>
                )}
                <label className="commit-sha-field">
                  <span>{t("Commit SHA（可多个）")}</span>
                  <textarea
                    rows={1}
                    value={target.commits}
                    disabled={isPublishing}
                    placeholder={t("如 abc1234, def5678 或用空格分隔")}
                    spellCheck={false}
                    aria-label={t("第 {index} 个仓库的 commit SHA 列表", { index: index + 1 })}
                    onChange={(event) => updateCommitDraft(index, "commits", event.target.value)}
                  />
                </label>
                <button
                  className="icon-button compact commit-remove-button"
                  type="button"
                  disabled={isPublishing}
                  aria-label={t("移除第 {index} 个仓库的关联提交", { index: index + 1 })}
                  onClick={() => removeCommitDraft(index)}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>
          <div className="commit-association-footer">
            <div className="commit-add-actions">
              {!hasCurrentProjectDraft ? (
                <button
                  className="commit-add-button"
                  type="button"
                  disabled={isPublishing || commitDrafts.length >= MAX_COMMIT_ASSOCIATIONS}
                  onClick={() => {
                    setDraft(draftSession.editCommitState((current) => ({
                      ...current,
                      commitDrafts: [
                        { repository: ".", commits: "" },
                        ...current.commitDrafts,
                      ],
                    })));
                  }}
                >
                  <Plus size={14} />
                  {t("关联当前项目")}
                </button>
              ) : null}
              <button
                className="commit-add-button"
                type="button"
                disabled={isPublishing
                  || commitDrafts.length >= MAX_COMMIT_ASSOCIATIONS
                  || commitTargets.length >= MAX_COMMIT_ASSOCIATIONS}
                onClick={() => {
                  setDraft(draftSession.editCommitState((current) => ({
                    ...current,
                    commitDrafts: [
                      ...current.commitDrafts,
                      { repository: "", commits: "" },
                    ],
                  })));
                }}
              >
                <FolderGit2 size={14} />
                {t("关联其他仓库")}
              </button>
            </div>
            {commitAssociationError ? (
              <span className="commit-association-error" role="alert">
                <TriangleAlert size={13} />
                {t(commitAssociationError)}
              </span>
            ) : commitDrafts.length > 0 ? (
              <span className="commit-association-ready">
                {t("修复互审将直接读取这些不可变提交")}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      {mentionStatus.kind === "ready" ? (
        <p className="composer-mention-hint">
          <Bot size={13} />
          {mentionStatus.adapters.length > 1
            ? t("{agents} 将依次回答", { agents: mentionStatus.agents })
            : t("{agent} 将回复这条消息", { agent: mentionStatus.agents })}
        </p>
      ) : null}
      {mentionStatus.kind === "blocked" ? (
        <p className="composer-mention-blocked" role="alert">
          <TriangleAlert size={13} />
          {mentionStatus.reason}
        </p>
      ) : null}
      {images.error ? (
        <p className="composer-mention-blocked composer-image-error" role="alert">
          <TriangleAlert size={13} />
          {images.error}
        </p>
      ) : null}

      <div className="composer-toolbar">
        <div className="composer-tools">
          <button
            className="composer-tool-button"
            type="button"
            onClick={images.pick}
            disabled={images.isBusy}
            aria-busy={images.isBusy}
          >
            <ImagePlus size={15} />
            {images.isBusy ? t("正在加入图片…") : t("引用图片")}
          </button>
          {images.isDesktop ? null : (
            <input
              ref={images.fileInputRef}
              type="file"
              accept={COMPOSER_IMAGE_ACCEPT}
              hidden
              aria-label={t("选择要引用的图片")}
              onChange={images.handleFileInput}
            />
          )}
          <button
            className={`commit-association-toggle ${isCommitEditorOpen ? "is-active" : ""}`}
            type="button"
            aria-expanded={isCommitEditorOpen}
            onClick={toggleCommitEditor}
          >
            <GitCommitHorizontal size={15} />
            {hasCommitAssociations
              ? t("已关联 {count} 个提交", { count: commitTargets.length })
              : t("关联提交")}
          </button>
          <span className="composer-hint">{t("⌘ Enter 快速发布")}</span>
        </div>
        <button className="publish-button" type="submit" aria-label={publishLabel} disabled={!canPublish}>
          <span>{publishLabel}</span>
          <Send size={16} />
        </button>
      </div>
    </form>
  );
}
