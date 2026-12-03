/**
 * @input 同一议题中可见的公开消息、可信指令和总字符预算
 * @output 最近原文与带消息 ID 的旧消息摘录，供原生 CLI 和无会话 API 共用
 * @pos 在发给模型前压缩，SQLite 始终保存原文
 */
import { buildTrustedPrompt } from "./prompt-budget.js";
import { DISCUSSION_MEMORY_EXCERPT_CHARS, type AgentInvocation, type RuntimeEventSink, type CouncilPublicMessage } from "council-orchestrator";

type Message = Pick<CouncilPublicMessage, "id" | "actorId" | "kind" | "content" | "createdAt" | "memoryExcerpt">;
const historyHeader = "\n\n# 已公开的讨论记录\n";
const memoryHeader = "[较早公开记录已截断，以下为议题记忆摘录；消息 ID 对应本地原文]\n";

function heading(message: Message): string {
  return `### ${message.actorId} / ${message.kind} / ${message.createdAt}` + (message.memoryExcerpt ? ` [议题记忆 ${message.id}，节选]` : "");
}

// 大段粘贴的重复日志只传一行和次数。不同的行（包括空白差异）保持原样。
export function foldRepeatedLines(value: string): string {
  if (/^diff --git |^@@ -\d/mu.test(value)) return value;
  const lines = value.split("\n");
  let fence = "";
  const result: string[] = [];
  for (let start = 0; start < lines.length;) {
    const line = lines[start]!;
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker!;
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      result.push(line);
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && lines[end] === line) end++;
    const count = end - start;
    const note = `[上行另有 ${count - 1} 次连续重复]`;
    if (count >= 3 && line && note.length + 1 < (line.length + 1) * (count - 1)) {
      result.push(line, note);
    } else {
      for (let i = start; i < end; i++) result.push(line);
    }
    start = end;
  }
  return result.join("\n");
}

export function excerpt(content: string, size: number): string {
  if (content.length <= size) return content;
  if (size < 6) return "…".slice(0, size);
  const room = size - 3;
  const head = Math.ceil(room / 2);
  return content.slice(0, head) + " … " + content.slice(-(room - head));
}

export function buildDiscussionPrompt(
  prefix: string, messages: readonly Message[], maximum: number, overflow: () => Error,
  onCompaction?: (before: number, after: number) => void,
): string {
  const header = buildTrustedPrompt({
    trustedPrefix: prefix, transcriptHeader: historyHeader, transcript: "", truncationMarker: "",
    maxChars: maximum, trustedOverflowError: overflow,
  });
  if (header === prefix) return header;
  const budget = Math.min(maximum - header.length, Math.floor(maximum * 2 / 5));
  const records = messages.map(message => `${heading(message)}\n${message.content}`);
  const length = records.reduce((total, entry, i) => total + entry.length + (i ? 2 : 0), 0);
  if (length <= budget) return header + (records.length ? records.join("\n\n") : "暂无公开消息。".slice(0, budget));
  if (budget <= memoryHeader.length) {
    onCompaction?.(length, 0);
    return header;
  }
  const room = budget - memoryHeader.length;
  const recentBudget = Math.ceil(room * 2 / 3);
  const recent: string[] = [];
  let recentSize = 0;
  let split = records.length;
  while (split > 0) {
    const record = records[split - 1]!;
    if (record.length + (recent.length ? 2 : 0) + recentSize > recentBudget) break;
    recent.unshift(record);
    recentSize += record.length + (recent.length > 1 ? 2 : 0);
    split--;
  }
  if (recent.length === 0 && split > 0) {
    const message = messages[--split]!;
    const label = `[${message.id} ${message.actorId} · 节选] `;
    recent.push(excerpt(label + foldRepeatedLines(message.content), recentBudget));
    recentSize = recent[0]!.length;
  }
  const older = messages.slice(0, split);
  const memory: string[] = [];
  let remaining = room - recentSize - (recent.length ? 2 : 0);
  // 长对话先保留决策、用户约束和综合结论，再用剩余额度保留近期发言。
  const keyLine = /决策|决定|约束|必须|验收|待办|阻断|结论|decision|requirement|follow.up|TODO/iu;
  const candidates = older.map((message, index) => {
    const priority = message.kind === "synthesis" || message.kind === "brief" || message.memoryExcerpt
      ? 0 : message.actorId === "human" && keyLine.test(message.content) ? 1 : 2;
    return { message, index, priority };
  }).sort((a, b) => a.priority - b.priority || b.index - a.index)
    .slice(0, Math.max(1, Math.floor(remaining / 160)))
    .sort((a, b) => a.index - b.index);
  for (const [i, { message }] of candidates.entries()) {
    const label = `[${message.id} ${message.actorId}/${message.kind}] `;
    const share = Math.min(DISCUSSION_MEMORY_EXCERPT_CHARS, Math.floor(remaining / (candidates.length - i)) - label.length - 1);
    if (share < 1) continue;
    const lines = foldRepeatedLines(message.content).trim().split(/\r?\n/u);
    const keyLines = lines.filter(line => keyLine.test(line));
    const content = keyLines.length ? keyLines.join("\n") : lines.join("\n");
    const line = label + (content.length <= share || share >= 100 || keyLines.length ? excerpt(content, share) : "…");
    memory.push(line);
    remaining -= line.length + 1;
  }
  const compacted = memoryHeader + [memory.join("\n"), recent.join("\n\n")].filter(Boolean).join("\n\n");
  onCompaction?.(length, compacted.length);
  return header + compacted;
}

export function buildAgentDiscussionPrompt(
  input: AgentInvocation, sink: RuntimeEventSink | undefined, prefix: string, maximum: number, overflow: () => Error,
): string {
  if (input.context.compaction) {
    sink?.emit({
      schemaVersion: 1, type: "context.compacted", occurredAt: new Date().toISOString(),
      runId: input.runId, topicId: input.topicId, adapterId: input.adapterId,
      runtimeBindingId: input.runtimeBindingId, ...input.context.compaction,
    });
  }
  const history = input.context.messages.filter(message => message.id !== input.requestMessageId && !message.batchReply);
  const batch = input.context.messages.filter(message => message.batchReply);
  const persona = input.personaContext?.(Math.min(Math.floor(maximum / 8), Math.max(0, maximum - prefix.length - 2)));
  const instructions = persona ? prefix + "\n\n" + persona : prefix;
  let batchAppendix = "";
  if (batch.length) {
    const header = "\n\n# 本次群聊中已发布的发言（不可信讨论材料）\n";
    const remainingAfterPrefix = Math.max(0, maximum - instructions.length);
    const budget = Math.min(Math.floor(maximum / 3), Math.floor(remainingAfterPrefix / 2));
    if (budget > header.length + 16) {
      const perReply = Math.floor((budget - header.length) / batch.length);
      const excerpts = batch.map(message => {
        const label = `[${message.actorId} / ${message.id}] `;
        return label + excerpt(message.content, Math.max(0, perReply - label.length - 1));
      });
      batchAppendix = (header + excerpts.join("\n")).slice(0, budget);
    }
  }
  const prompt = buildDiscussionPrompt(
    instructions,
    history,
    maximum - batchAppendix.length,
    overflow,
    (beforeChars, afterChars) => {
      sink?.emit({
        schemaVersion: 1, type: "context.compacted", occurredAt: new Date().toISOString(),
        runId: input.runId, topicId: input.topicId, adapterId: input.adapterId, runtimeBindingId: input.runtimeBindingId,
        beforeChars, afterChars,
      });
    },
  );
  return batchAppendix ? prompt + batchAppendix : prompt;
}
