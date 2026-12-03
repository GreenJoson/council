/**
 * @input  普通 @ 召唤的轮次计划与 Agent 返回的 Markdown
 * @output 回复类型协议、解析后的公开正文与适用范围
 * @pos    普通召唤允许 Agent 标记自己的回复，互评与圆桌仍遵循指定的轮次类型
 */
import type { MessageKind, RoundPlan } from "./types.js";

const replyKinds = ["proposal", "critique", "rebuttal", "synthesis", "note"] as const;

export const REPLY_KIND_INSTRUCTION =
  "请根据你自己的回复选一个类型：proposal 提出方案、critique 评审、rebuttal 回应质疑、synthesis 综合结论、note 普通答复。"
  + "在正文和可选的派活尾块之后，最后一行单独写 <!-- council-kind: 类型 -->，把类型替换为上述英文值。";

export function allowsReplyKind(round: Pick<RoundPlan, "requestMessageId" | "messageKind">, kind: MessageKind): boolean {
  return Boolean(round.requestMessageId) && round.messageKind === "note" && replyKinds.some(value => value === kind);
}

export function readReplyKind(content: string): { content: string; kind: MessageKind } {
  const trimmed = content.trimEnd();
  const markerPattern = /^[ \t]*`?<!--[ \t]*council-kind:[ \t]*([\w-]+)[ \t]*-->`?[ \t]*$/gimu;
  let lastMatch: RegExpExecArray | undefined;
  for (const match of trimmed.matchAll(markerPattern)) {
    lastMatch = match;
  }
  if (!lastMatch || lastMatch.index === undefined) {
    return { content, kind: "note" };
  }
  const after = trimmed.slice(lastMatch.index + lastMatch[0].length).trim();
  const allowedTrailingDispatch = /^```council-dispatch[ \t]*\r?\n[\s\S]*?\r?\n?```$/u.test(after);
  if (after && !allowedTrailingDispatch) {
    return { content, kind: "note" };
  }
  const rawKind = lastMatch[1]?.toLowerCase();
  const before = trimmed.slice(0, lastMatch.index).trimEnd();
  const nextContent = after ? (before ? `${before}\n\n${after}` : after) : before;
  return {
    content: nextContent,
    kind: replyKinds.find(value => value === rawKind) ?? "note",
  };
}
