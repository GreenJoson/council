/**
 * @input  依赖：界面语言上下文、当前项目名、议题开放状态、同步/发布状态、提交回调、关联 commit、引用种子、
 *         项目文件候选检索 listTopicProjectFiles 与自动轮次快照（用于输入 @ 后弹出「最近 / BOTS / 文件」分组浮层）
 * @output 导出：Composer 一体化卡片式公开回复编辑器（输入框与「＋引用图片 / 关联提交 / 派任务 / 起流水线 / 同步状态 / 圆形发送」
 *         工具栏同处一张圆角卡片，输入 @ 后向上弹出分组候选框）、buildMentionMenuSections、ComposerDraftSession
 * @pos    将用户可见结论发布到共享 Council 时间线，并承接消息卡片发起的引用回复；
 *         平时只显示一张干净的输入卡片，仅在输入 @ 时弹出「最近 / BOTS / 文件」选择框，支持召唤单个/全部 Bot 或插入项目文件引用
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { AgentPortrait } from "../../components/AgentPortrait";
import { BrandGlyph } from "../../components/BrandGlyph";
import {
  ArrowUp,
  Bot,
  ChevronRight,
  FileText,
  FolderGit2,
  GitCommitHorizontal,
  ListTodo,
  LoaderCircle,
  Plus,
  TriangleAlert,
  Users,
  Workflow,
  X,
} from "lucide-react";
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
} from "../../data/mention-parser";
import { COUNCIL_ASSET_SCHEME } from "../../data/markdown-images";
import { listTopicProjectFiles, type ProjectFileCandidate } from "../../data/project-files";
import type { MessageKind, SyncState } from "../../types/council";
import type { OrchestrationAdapter, OrchestrationSnapshot } from "../../types/orchestration";
import {
  getCreateRunBlockedReason,
  getTopicAgentCallBlockedReason,
} from "./AutoRoundsPanel";
import {
  COMPOSER_IMAGE_ACCEPT,
  type ComposerImageAttachment,
  useComposerImages,
} from "./use-composer-images";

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
  /** 可注入的项目文件检索函数（测试替身用）；缺省走 listTopicProjectFiles */
  listProjectFiles?: (
    topicId: string,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<ProjectFileCandidate[]>;
}

export interface ComposerDraftFields {
  content: string;
  attachments: ComposerImageAttachment[];
  isCommitEditorOpen: boolean;
  commitDrafts: CommitAssociationDraft[];
}

export interface TopicComposerDraft extends ComposerDraftFields {
  generation: number;
}

const EMPTY_DRAFT_FIELDS: ComposerDraftFields = {
  content: "",
  attachments: [],
  isCommitEditorOpen: false,
  commitDrafts: [],
};

const RECENT_MENTION_STORAGE_KEY = "council.recentMentionAgentIds.v1";
const MAX_RECENT_BOTS = 3;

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

  addAttachment(attachment: ComposerImageAttachment): ComposerDraftFields {
    this.#generation += 1;
    const deduped = this.#fields.attachments.filter((item) => item.assetId !== attachment.assetId);
    this.#fields = { ...this.#fields, attachments: [...deduped, attachment] };
    return this.#fields;
  }

  removeAttachment(assetId: string): ComposerDraftFields {
    this.#generation += 1;
    this.#fields = {
      ...this.#fields,
      attachments: this.#fields.attachments.filter((item) => item.assetId !== assetId),
    };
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
          attachments: restored.attachments,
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
      this.#fields = { ...EMPTY_DRAFT_FIELDS };
      return this.#fields;
    }
    const saved = this.#drafts.get(token.submittedTopicId);
    if (saved && saved.generation === token.submittedGeneration) {
      this.#drafts.delete(token.submittedTopicId);
    }
    return null;
  }

  peekCachedDraft(topicId: string): TopicComposerDraft | undefined {
    return this.#drafts.get(topicId);
  }
}

export type MentionMenuEntry =
  | { kind: "adapter"; section: "recent" | "bots"; adapter: OrchestrationAdapter }
  | { kind: "all"; section: "bots"; adapters: OrchestrationAdapter[] }
  | { kind: "file"; section: "files"; file: ProjectFileCandidate };

export interface MentionMenuSection {
  id: "recent" | "bots" | "files";
  items: Array<{ entry: MentionMenuEntry; flatIndex: number }>;
}

function matchesAdapterQuery(adapter: OrchestrationAdapter, query: string): boolean {
  if (!query) return true;
  const q = query.toLocaleLowerCase();
  return (
    adapter.label.toLocaleLowerCase().includes(q)
    || getMentionToken(adapter).toLocaleLowerCase().includes(q)
  );
}

/**
 * 组装 `@` 弹窗的三段分组（「最近」/「BOTS」/「文件」）：
 * - 已出现在「最近」的 Bot 不在「BOTS」重复列出；
 * - 支持键盘上下键跨分组线性导航。
 */
export function buildMentionMenuSections(input: {
  adapters: readonly OrchestrationAdapter[];
  recentAdapterIds: readonly string[];
  files: readonly ProjectFileCandidate[];
  query: string;
  allowAgentCalls: boolean;
}): { sections: MentionMenuSection[]; flatEntries: MentionMenuEntry[] } {
  const q = input.query.trim().toLocaleLowerCase();
  const flatEntries: MentionMenuEntry[] = [];
  const sections: MentionMenuSection[] = [];

  if (input.allowAgentCalls && input.adapters.length > 0) {
    const adapterById = new Map(input.adapters.map((item) => [item.id, item]));
    const recentMatched: OrchestrationAdapter[] = [];
    const seenIds = new Set<string>();

    for (const id of input.recentAdapterIds) {
      if (recentMatched.length >= MAX_RECENT_BOTS) break;
      const adapter = adapterById.get(id);
      if (!adapter || seenIds.has(adapter.id)) continue;
      if (matchesAdapterQuery(adapter, q)) {
        recentMatched.push(adapter);
        seenIds.add(adapter.id);
      }
    }

    if (recentMatched.length > 0) {
      const items = recentMatched.map((adapter) => {
        const entry: MentionMenuEntry = { kind: "adapter", section: "recent", adapter };
        const flatIndex = flatEntries.push(entry) - 1;
        return { entry, flatIndex };
      });
      sections.push({ id: "recent", items });
    }

    const remainingBots = input.adapters.filter(
      (adapter) => !seenIds.has(adapter.id) && matchesAdapterQuery(adapter, q),
    );
    const availableAdapters = input.adapters.filter((adapter) => adapter.available);
    const includeAll =
      availableAdapters.length > 1
      && (!q || "all".includes(q) || "bots".includes(q) || "全体".includes(q) || "全部".includes(q));

    if (remainingBots.length > 0 || includeAll) {
      const items: Array<{ entry: MentionMenuEntry; flatIndex: number }> = [];
      for (const adapter of remainingBots) {
        const entry: MentionMenuEntry = { kind: "adapter", section: "bots", adapter };
        const flatIndex = flatEntries.push(entry) - 1;
        items.push({ entry, flatIndex });
      }
      if (includeAll) {
        const entry: MentionMenuEntry = { kind: "all", section: "bots", adapters: availableAdapters };
        const flatIndex = flatEntries.push(entry) - 1;
        items.push({ entry, flatIndex });
      }
      sections.push({ id: "bots", items });
    }
  }

  if (input.files.length > 0) {
    const items = input.files.map((file) => {
      const entry: MentionMenuEntry = { kind: "file", section: "files", file };
      const flatIndex = flatEntries.push(entry) - 1;
      return { entry, flatIndex };
    });
    sections.push({ id: "files", items });
  }

  return { sections, flatEntries };
}

function readStoredRecentBotIds(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_MENTION_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 6);
  } catch {
    return [];
  }
}

function writeStoredRecentBotIds(ids: readonly string[]): void {
  try {
    globalThis.localStorage?.setItem(RECENT_MENTION_STORAGE_KEY, JSON.stringify(ids.slice(0, 6)));
  } catch {
    // 无痕或受限存储环境静默忽略
  }
}

function MentionBotAvatar({ adapter }: { adapter: OrchestrationAdapter }) {
  return (
    <span className="mention-bot-avatar">
      <AgentPortrait identity={adapter.id} size={28}>
        <AgentPortrait identity={adapter.actorId} size={28}>
          {adapter.brand
            ? <BrandGlyph brand={adapter.brand} size={18} />
            : adapter.label.slice(0, 2).toUpperCase()}
        </AgentPortrait>
      </AgentPortrait>
    </span>
  );
}

function formatMarkdownFileMention(file: ProjectFileCandidate): string {
  const safeLabel = file.name.replace(/[[\]]/gu, "\\$&");
  const encodedPath = file.relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `[${safeLabel}](${encodedPath})`;
}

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
  listProjectFiles = listTopicProjectFiles,
}: ComposerProps) {
  const { t } = useI18n();
  const draftSessionRef = useRef<ComposerDraftSession | null>(null);
  draftSessionRef.current ??= new ComposerDraftSession(topicId);
  const draftSession = draftSessionRef.current;
  const [draft, setDraft] = useState<ComposerDraftFields>(() => draftSession.fields);
  const { content, attachments, isCommitEditorOpen, commitDrafts } = draft;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const caretFrameRef = useRef<number | null>(null);
  const appliedQuoteNonceRef = useRef<number | null>(null);
  const [isMentionMenuOpen, setIsMentionMenuOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionStart, setMentionStart] = useState<number | null>(null);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [recentBotIds, setRecentBotIds] = useState<string[]>(() => readStoredRecentBotIds());
  const [projectFiles, setProjectFiles] = useState<ProjectFileCandidate[]>([]);

  useEffect(() => {
    const restored = draftSession.switchTopic(topicId);
    if (!restored) {
      return;
    }
    setDraft(restored);
    setIsMentionMenuOpen(false);
  }, [topicId, draftSession]);

  const mentionAdapters: OrchestrationAdapter[] = orchestration?.capabilities?.adapters ?? [];
  const isOrchestrationOffline = orchestration?.sync.status === "offline";
  const runsForTopic = orchestration?.activeTopicId === topicId ? orchestration.runs : [];
  const bindingsForTopic = orchestration?.activeTopicId === topicId ? (orchestration.runtimeBindings ?? []) : [];
  const mentionRunBlockedReason = getCreateRunBlockedReason(runsForTopic, orchestrationBusyAction);

  // 合并本机最近点名记录与当前议题近期活跃过的 Agent，使首次输入 @ 即有自然「最近」分组
  const effectiveRecentBotIds = useMemo(() => {
    const merged: string[] = [];
    for (const id of recentBotIds) {
      if (!merged.includes(id)) merged.push(id);
    }
    for (const binding of bindingsForTopic) {
      if (merged.length >= MAX_RECENT_BOTS) break;
      if (!merged.includes(binding.agentId)) merged.push(binding.agentId);
    }
    for (const run of runsForTopic) {
      if (merged.length >= MAX_RECENT_BOTS) break;
      for (const step of run.plan) {
        if (merged.length >= MAX_RECENT_BOTS) break;
        if (!merged.includes(step.adapterId)) merged.push(step.adapterId);
      }
    }
    return merged.slice(0, MAX_RECENT_BOTS);
  }, [recentBotIds, bindingsForTopic, runsForTopic]);

  function recordRecentBots(ids: readonly string[]): void {
    if (ids.length === 0) return;
    setRecentBotIds((current) => {
      const next = [...ids, ...current.filter((id) => !ids.includes(id))].slice(0, 6);
      writeStoredRecentBotIds(next);
      return next;
    });
  }

  // 仅当 @ 浮层打开时检索当前项目文件候选
  useEffect(() => {
    if (!isMentionMenuOpen) {
      return undefined;
    }
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => {
      listProjectFiles(topicId, mentionQuery, 12, controller.signal)
        .then((items) => {
          if (!controller.signal.aborted) {
            setProjectFiles(items);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setProjectFiles([]);
          }
        });
    }, mentionQuery ? 60 : 0);
    return () => {
      globalThis.clearTimeout(timer);
      controller.abort();
    };
  }, [isMentionMenuOpen, topicId, mentionQuery, listProjectFiles]);

  /*
   * 输入框高度跟着草稿走：两行起，到 CSS 里的上限封顶后自己滚。
   */
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    // 测量时先把外层容器高度钉住：否则 height=auto 的瞬间收缩会让讨论区跟着伸缩，
    // 时间线 scrollTop 被夹掉 1px，「贴底跟随新消息」随之失效。
    const holder = textarea.parentElement;
    const previousMinHeight = holder?.style.minHeight ?? "";
    if (holder) {
      holder.style.minHeight = `${String(holder.getBoundingClientRect().height)}px`;
    }
    textarea.style.height = "auto";
    textarea.style.height = `${String(textarea.scrollHeight)}px`;
    if (holder) {
      holder.style.minHeight = previousMinHeight;
    }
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
  }, [quoteSeed, draftSession]);

  const { sections: mentionSections, flatEntries: mentionMenuEntries } = useMemo(
    () =>
      isMentionMenuOpen
        ? buildMentionMenuSections({
            adapters: mentionAdapters,
            recentAdapterIds: effectiveRecentBotIds,
            files: projectFiles,
            query: mentionQuery,
            allowAgentCalls,
          })
        : { sections: [], flatEntries: [] },
    [isMentionMenuOpen, mentionAdapters, effectiveRecentBotIds, projectFiles, mentionQuery, allowAgentCalls],
  );

  // 候选列表收缩时夹紧高亮下标，防止键盘回车越界
  useEffect(() => {
    if (activeMentionIndex >= mentionMenuEntries.length && mentionMenuEntries.length > 0) {
      setActiveMentionIndex(0);
    }
  }, [activeMentionIndex, mentionMenuEntries.length]);

  // 键盘上下移动时保持当前高亮项在滚动视口内
  useEffect(() => {
    if (!isMentionMenuOpen || !menuRef.current) return;
    const activeNode = menuRef.current.querySelector<HTMLElement>("[data-mention-active='true']");
    activeNode?.scrollIntoView?.({ block: "nearest" });
  }, [isMentionMenuOpen, activeMentionIndex]);

  const attachmentMarkdown = useMemo(
    () => attachments.map((att) => `![${att.label}](${COUNCIL_ASSET_SCHEME}${att.assetId})`).join("\n"),
    [attachments],
  );
  const composedContent = useMemo(
    () => [content.trim(), attachmentMarkdown].filter(Boolean).join("\n\n"),
    [content, attachmentMarkdown],
  );

  const explicitMention = useMemo(() => parseMentions(composedContent, mentionAdapters), [composedContent, mentionAdapters]);
  const hasAttempt = useMemo(() => hasMentionAttempt(content), [content]);
  const members = orchestration?.activeTopicId === topicId ? orchestration.discussionGroup?.filter((row) => row.member) : [];

  const mention = useMemo(() => {
    if (explicitMention) {
      return explicitMention;
    }
    if (allowAgentCalls && composedContent && members?.length && !hasAttempt) {
      return { adapterIds: members.map((row) => row.agentId), instruction: composedContent };
    }
    return null;
  }, [explicitMention, composedContent, allowAgentCalls, members, hasAttempt]);

  const missingMember = Boolean(
    mention?.adapterIds.some((id) => !mentionAdapters.some((adapter) => adapter.id === id)),
  );
  const mentionTargets = mention
    ? mention.adapterIds.flatMap((id) => mentionAdapters.filter((adapter) => adapter.id === id))
    : [];
  const unavailableTarget = mentionTargets.find((adapter) => !adapter.available);

  type MentionStatus =
    | { kind: "none" }
    | { kind: "ready"; adapters: OrchestrationAdapter[]; agents: string }
    | { kind: "blocked"; reason: string };

  let mentionStatus: MentionStatus = { kind: "none" };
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
      reason: t("未识别的 @ 召唤对象，请从 @ 候选框选择可用的 Bot，或移除无效的 @ 标记。"),
    };
  }

  const commitTargets = useMemo(
    () => expandCommitAssociationDrafts(commitDrafts),
    [commitDrafts],
  );
  const commitAssociationError = validateCommitAssociationDrafts(commitDrafts);
  const hasCommitAssociations = commitTargets.length > 0 && !commitAssociationError;
  const hasCurrentProjectDraft = commitDrafts.some((item) => item.repository.trim() === ".");
  const canPublish = (composedContent.length > 0 || hasCommitAssociations)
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

  /** 图片入库后以缩略图形式挂到当前草稿，不再往输入框里插入原始 `![...](council-asset:...)` 协议串。 */
  function attachImage(attachment: ComposerImageAttachment): void {
    setDraft(draftSession.addAttachment(attachment));
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }

  function removeImage(assetId: string): void {
    setDraft(draftSession.removeAttachment(assetId));
  }

  const images = useComposerImages({ onAttach: attachImage });

  function syncMentionTrigger(value: string, cursor: number): void {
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

  function isEntrySelectable(entry: MentionMenuEntry | undefined): boolean {
    if (!entry) return false;
    if (entry.kind === "adapter") return entry.adapter.available;
    return true;
  }

  function applyMentionEntry(entry: MentionMenuEntry): void {
    if (mentionStart === null || !isEntrySelectable(entry)) {
      return;
    }
    const textarea = textareaRef.current;
    const replaceEnd = Math.min(content.length, mentionStart + 1 + mentionQuery.length);
    const before = content.slice(0, mentionStart);
    const after = content.slice(replaceEnd);

    let inserted: string;
    if (entry.kind === "file") {
      inserted = `${formatMarkdownFileMention(entry.file)} `;
    } else if (entry.kind === "all") {
      inserted = "@all ";
    } else {
      inserted = `@${getMentionToken(entry.adapter)} `;
      recordRecentBots([entry.adapter.id]);
    }

    const nextContent = `${before}${inserted}${after}`;
    setDraft(draftSession.editContent(nextContent));
    setIsMentionMenuOpen(false);
    const nextCursor = before.length + inserted.length;
    if (caretFrameRef.current !== null) {
      cancelAnimationFrame(caretFrameRef.current);
    }
    caretFrameRef.current = requestAnimationFrame(() => {
      caretFrameRef.current = null;
      textarea?.focus();
      textarea?.setSelectionRange(nextCursor, nextCursor);
    });
  }

  function handleContentChange(event: React.ChangeEvent<HTMLTextAreaElement>): void {
    if (caretFrameRef.current !== null) {
      cancelAnimationFrame(caretFrameRef.current);
      caretFrameRef.current = null;
    }
    const value = event.target.value;
    setDraft(draftSession.editContent(value));
    const cursor = event.target.selectionStart ?? value.length;
    syncMentionTrigger(value, cursor);
  }

  function handleTextareaClick(event: React.MouseEvent<HTMLTextAreaElement>): void {
    const target = event.currentTarget;
    syncMentionTrigger(target.value, target.selectionStart ?? target.value.length);
  }

  function handleTextareaBlur(): void {
    setIsMentionMenuOpen(false);
  }

  function handleTextareaKeyUp(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
      const target = event.currentTarget;
      syncMentionTrigger(target.value, target.selectionStart ?? target.value.length);
    }
  }

  function handleTextareaKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    if (isMentionMenuOpen && !event.metaKey && !event.ctrlKey) {
      if (event.key === "Escape") {
        event.preventDefault();
        setIsMentionMenuOpen(false);
        return;
      }
      if (mentionMenuEntries.length > 0) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const step = event.key === "ArrowDown" ? 1 : -1;
          const total = mentionMenuEntries.length;
          setActiveMentionIndex((current) => {
            // 跳过当前不可调用的 Bot，避免高亮停在灰色行上
            for (let offset = 1; offset <= total; offset += 1) {
              const candidate = (current + step * offset + total * offset) % total;
              if (isEntrySelectable(mentionMenuEntries[candidate])) {
                return candidate;
              }
            }
            return current;
          });
          return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          const entry = mentionMenuEntries[activeMentionIndex];
          if (entry && isEntrySelectable(entry)) {
            event.preventDefault();
            applyMentionEntry(entry);
          } else if (event.key === "Enter") {
            event.preventDefault();
          }
          return;
        }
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
    const mentionPayload: MentionPublishRequest | undefined =
      mentionStatus.kind === "ready" && mention
        ? { adapterIds: mention.adapterIds, instruction: mention.instruction }
        : undefined;
    if (mentionPayload && explicitMention) {
      recordRecentBots(mentionPayload.adapterIds);
    }
    const publishedContent = hasCommitAssociations
      ? buildCommitAssociationContent(composedContent, commitTargets, t("补充本次修复对应的提交记录。"))
      : composedContent;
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

  const sectionLabel = (id: MentionMenuSection["id"]): string => {
    if (id === "recent") return t("最近");
    if (id === "bots") return "BOTS";
    return t("文件");
  };

  return (
    <form className="composer" onSubmit={(event) => void handleSubmit(event)}>
      <div className="composer-card composer-editor-shell">
        {attachments.length > 0 ? (
          <div className="composer-attachments" aria-label={t("待发布图片")}>
            {attachments.map((attachment) => (
              <div
                key={attachment.assetId}
                className="composer-attachment"
                data-asset-id={attachment.assetId}
                title={attachment.label}
              >
                {attachment.previewUrl ? (
                  <img
                    className="composer-attachment-thumb"
                    src={attachment.previewUrl}
                    alt={attachment.label}
                    draggable={false}
                  />
                ) : (
                  <span className="composer-attachment-fallback">{attachment.label}</span>
                )}
                <button
                  type="button"
                  className="composer-attachment-remove"
                  aria-label={t("移除图片")}
                  title={t("移除图片")}
                  onClick={() => removeImage(attachment.assetId)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <label className="composer-editor">
          <span className="sr-only">{t("公开回复内容")}</span>
          <textarea
            ref={textareaRef}
            value={content}
            onChange={handleContentChange}
            onClick={handleTextareaClick}
            onBlur={handleTextareaBlur}
            onKeyDown={handleTextareaKeyDown}
            onKeyUp={handleTextareaKeyUp}
            onPaste={images.handlePaste}
            placeholder={t("写下公开结论、证据或回应…输入 @ 可召唤 Agent 直接回应")}
            rows={2}
          />
        </label>
        {isMentionMenuOpen ? (
          <div ref={menuRef} className="mention-menu" role="listbox" aria-label={t("召唤 Agent")}>
            {mentionSections.length > 0 ? (
              mentionSections.map((section) => (
                <div className="mention-section" key={section.id} role="group" aria-label={sectionLabel(section.id)}>
                  <div className="mention-section-header">{sectionLabel(section.id)}</div>
                  {section.items.map(({ entry, flatIndex }) => {
                    const isActive = flatIndex === activeMentionIndex;
                    if (entry.kind === "file") {
                      const dir = entry.file.relativePath.includes("/")
                        ? entry.file.relativePath.slice(0, entry.file.relativePath.lastIndexOf("/"))
                        : "";
                      return (
                        <button
                          className={`mention-option mention-option-file ${isActive ? "active" : ""}`}
                          type="button"
                          key={`file:${entry.file.relativePath}`}
                          role="option"
                          aria-selected={isActive}
                          data-mention-active={isActive ? "true" : undefined}
                          onMouseEnter={() => setActiveMentionIndex(flatIndex)}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            applyMentionEntry(entry);
                          }}
                        >
                          <span className="mention-file-icon-wrap" aria-hidden="true">
                            <FileText size={16} />
                          </span>
                          <span className="mention-option-main">
                            <span className="mention-option-title">{entry.file.name}</span>
                            {dir ? <span className="mention-option-path">{dir}</span> : null}
                          </span>
                          <span className="mention-option-action" aria-hidden="true">
                            {t("引用")}
                            <ChevronRight size={14} />
                          </span>
                        </button>
                      );
                    }

                    if (entry.kind === "all") {
                      return (
                        <button
                          className={`mention-option ${isActive ? "active" : ""}`}
                          type="button"
                          key="__all_bots__"
                          role="option"
                          aria-selected={isActive}
                          data-mention-active={isActive ? "true" : undefined}
                          onMouseEnter={() => setActiveMentionIndex(flatIndex)}
                          onMouseDown={(event) => {
                            event.preventDefault();
                            applyMentionEntry(entry);
                          }}
                        >
                          <span className="mention-bot-avatar mention-bot-avatar-all" aria-hidden="true">
                            <Users size={15} />
                          </span>
                          <span className="mention-option-main">
                            <span className="mention-option-title">{t("全部 Bots")}</span>
                            <span className="mention-option-path">@all</span>
                          </span>
                          <span className="mention-option-action" aria-hidden="true">
                            {t("聊天")}
                            <ChevronRight size={14} />
                          </span>
                        </button>
                      );
                    }

                    const candidate = entry.adapter;
                    return (
                      <button
                        className={`mention-option ${isActive ? "active" : ""} ${
                          candidate.available ? "" : "is-disabled"
                        }`}
                        type="button"
                        key={`${entry.section}:${candidate.id}`}
                        role="option"
                        aria-selected={isActive}
                        aria-disabled={!candidate.available}
                        disabled={!candidate.available}
                        data-mention-active={isActive ? "true" : undefined}
                        onMouseEnter={() => setActiveMentionIndex(flatIndex)}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          applyMentionEntry(entry);
                        }}
                      >
                        <MentionBotAvatar adapter={candidate} />
                        <span className="mention-option-main">
                          <span className="mention-option-title">{candidate.label}</span>
                          {!candidate.available ? (
                            <span className="mention-option-unavailable">
                              {candidate.limitation ?? t("当前不可主动调用")}
                            </span>
                          ) : null}
                        </span>
                        {candidate.available ? (
                          <span className="mention-option-action" aria-hidden="true">
                            {t("聊天")}
                            <ChevronRight size={14} />
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))
            ) : (
              <p className="mention-menu-empty">{t("没有匹配的 Bot 或项目文件")}</p>
            )}
          </div>
        ) : null}

        <div className="composer-card-toolbar">
          <div className="composer-card-tools">
            <button
              className="composer-icon-button"
              type="button"
              onClick={images.pick}
              disabled={images.isBusy}
              aria-busy={images.isBusy}
              aria-label={images.isBusy ? t("正在加入图片…") : t("引用图片")}
              title={images.isBusy ? t("正在加入图片…") : t("引用图片")}
            >
              {images.isBusy ? <LoaderCircle className="spinner" size={17} /> : <Plus size={18} />}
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
              className={`composer-icon-button ${isCommitEditorOpen || hasCommitAssociations ? "is-active" : ""}`}
              type="button"
              aria-expanded={isCommitEditorOpen}
              aria-label={hasCommitAssociations
                ? t("已关联 {count} 个提交", { count: commitTargets.length })
                : t("关联提交")}
              title={hasCommitAssociations
                ? t("已关联 {count} 个提交", { count: commitTargets.length })
                : t("关联提交")}
              onClick={toggleCommitEditor}
            >
              <GitCommitHorizontal size={17} />
              {hasCommitAssociations ? (
                <span className="composer-icon-badge" aria-hidden="true">{commitTargets.length}</span>
              ) : null}
            </button>
            {onOpenTaskCreate || onOpenPipelineCreate ? (
              <>
                <span className="composer-card-divider" aria-hidden="true" />
                {onOpenTaskCreate ? (
                  <button
                    className="composer-mode-chip"
                    type="button"
                    title={t("带着当前草稿派任务")}
                    onClick={() => onOpenTaskCreate(content)}
                  >
                    <ListTodo size={14} aria-hidden="true" />
                    <span className="composer-mode-chip-label">{t("派任务")}</span>
                  </button>
                ) : null}
                {onOpenPipelineCreate ? (
                  <button
                    className="composer-mode-chip"
                    type="button"
                    title={t("带着当前草稿起流水线")}
                    onClick={() => onOpenPipelineCreate(content)}
                  >
                    <Workflow size={14} aria-hidden="true" />
                    <span className="composer-mode-chip-label">{t("起流水线")}</span>
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="composer-card-actions">
            <span className="composer-sync" data-status={sync.status} title={t(sync.label)}>
              <span className="composer-sync-dot" aria-hidden="true" />
              <span className="composer-sync-label">{t(sync.label)}</span>
            </span>
            <span className="composer-hint" aria-hidden="true">⌘↵</span>
            <button
              className="publish-button composer-send-button"
              type="submit"
              aria-label={publishLabel}
              title={`${publishLabel} · ⌘Enter`}
              disabled={!canPublish}
            >
              {isPublishing ? <LoaderCircle className="spinner" size={17} /> : <ArrowUp size={18} strokeWidth={2.4} />}
              <span className="sr-only">{publishLabel}</span>
            </button>
          </div>
        </div>
      </div>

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
    </form>
  );
}
