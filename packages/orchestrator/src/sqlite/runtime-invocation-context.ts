/**
 * @input  依赖：Council SQLite、RuntimeBinding 仓储、公开消息 codec 与议题上下文读取器
 * @output 导出：议题级请求去重、带早期议题摘录的有界首轮及 session 增量上下文（同题盲答时屏蔽同一 Run 里其他 Agent 的回答）
 * @pos    SQLiteCouncilStore 的 RuntimeBinding 调用上下文职责
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { DatabaseSync } from "node:sqlite";
import { DISCUSSION_MEMORY_EXCERPT_CHARS } from "../constants.js";
import { InvalidRunStateError } from "../errors.js";
import type {
  BlindContextFilter,
  CouncilPublicMessage,
  CouncilTopicContext,
  RuntimeBindingCursor,
  RuntimeBindingInvocationContext,
} from "../types.js";
import { assertActorId, assertMessageKind } from "./run-codec.js";
import type { RuntimeBindingRepository } from "./runtime-binding-repository.js";

export interface RuntimeMessageRow {
  id: unknown;
  topic_id: unknown;
  author_actor_id: unknown;
  kind: unknown;
  content: unknown;
  created_at: unknown;
}

export interface RuntimeInvocationContextDependencies {
  database: DatabaseSync;
  runtimeBindings: RuntimeBindingRepository;
  contextMessageLimit: number;
  getTopicContext: (topicId: string, after?: RuntimeBindingCursor) => Promise<CouncilTopicContext>;
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidRunStateError(`${path} 必须是非空字符串。`);
  }
  return value;
}

export function decodeCouncilMessageRows(
  rows: readonly RuntimeMessageRow[],
  topicId: string,
): CouncilPublicMessage[] {
  return rows.map((row, index): CouncilPublicMessage => {
    const actorId = row.author_actor_id;
    const kind = row.kind;
    assertActorId(actorId, `messages[${String(index)}].author_actor_id`);
    assertMessageKind(kind, `messages[${String(index)}].kind`);
    const messageTopicId = nonEmptyString(
      row.topic_id,
      `messages[${String(index)}].topic_id`,
    );
    if (messageTopicId !== topicId) {
      throw new InvalidRunStateError("消息不属于请求的议题。");
    }
    return {
      id: nonEmptyString(row.id, `messages[${String(index)}].id`),
      topicId: messageTopicId,
      actorId,
      kind,
      content: nonEmptyString(row.content, `messages[${String(index)}].content`),
      createdAt: nonEmptyString(row.created_at, `messages[${String(index)}].created_at`),
    };
  });
}

function cursorOf(message: CouncilPublicMessage | undefined): RuntimeBindingCursor | undefined {
  return message ? { createdAt: message.createdAt, messageId: message.id } : undefined;
}

/**
 * 同题盲答：去掉 since 之后由 actorIds 发出的消息。消费水位只推进到第一条被屏蔽消息之前，
 * 被屏蔽的回答（以及它之后的消息）留在游标后面，这位 Agent 下一次被调用（例如互评）时照常读到；
 * 没有盲答条件时水位就是最后一条消息。水位之后的可见消息下次会重复出现一次，只影响篇幅不影响正确性。
 */
function withBlindFilter(
  messages: readonly CouncilPublicMessage[],
  blind: BlindContextFilter | undefined,
): { visible: CouncilPublicMessage[]; consumedCursor?: RuntimeBindingCursor } {
  const hidden = (message: CouncilPublicMessage): boolean =>
    blind !== undefined && message.createdAt >= blind.since && blind.actorIds.includes(message.actorId);
  const firstHidden = messages.findIndex(hidden);
  if (firstHidden === -1) {
    const consumedCursor = cursorOf(messages.at(-1));
    return { visible: [...messages], ...(consumedCursor ? { consumedCursor } : {}) };
  }
  const consumedCursor = cursorOf(messages[firstHidden - 1]);
  return {
    visible: messages.filter((message) => !hidden(message)),
    ...(consumedCursor ? { consumedCursor } : {}),
  };
}

export async function loadRuntimeBindingInvocationContext(
  dependencies: RuntimeInvocationContextDependencies,
  bindingId: string,
  requestMessageId?: string,
  blind?: BlindContextFilter,
): Promise<RuntimeBindingInvocationContext> {
  const { database, runtimeBindings, contextMessageLimit, getTopicContext } = dependencies;
  const binding = runtimeBindings.get(bindingId);
  if (binding.status === "closing" || binding.status === "closed") {
    throw new InvalidRunStateError("已关闭的 RuntimeBinding 不能构建调用上下文。");
  }
  if (requestMessageId) {
    const consumed = database.prepare(`
      SELECT 1
      FROM runtime_binding_requests
      WHERE topic_id = ? AND agent_id = ? AND request_message_id = ?
    `).get(binding.topicId, binding.agentId, requestMessageId);
    if (consumed) {
      throw new InvalidRunStateError(
        "当前 human 请求已被该议题的同一 Agent 成功消费，拒绝重复调用。",
      );
    }
  }
  const cursor = binding.sessionId && binding.transportKind !== "openai-sessionless" ? binding.cursor : undefined;
  const topic = await getTopicContext(binding.topicId, cursor);
  let page = topic.messages;
  if (requestMessageId && !page.some(message => message.id === requestMessageId)) {
    // 并发发帖可能把已冻结的问题挤出最近一页。按原消息定位，避免误答后来的一条。
    const rows = database.prepare(`
      SELECT id, topic_id, author_actor_id, kind, content, created_at FROM messages
      WHERE topic_id = ? AND (created_at, id) <=
        (SELECT created_at, id FROM messages WHERE topic_id = ? AND id = ?)
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(binding.topicId, binding.topicId, requestMessageId, contextMessageLimit) as unknown as RuntimeMessageRow[];
    page = decodeCouncilMessageRows(rows.reverse(), binding.topicId);
  }
  const messages = page.filter(message => !cursor || message.createdAt > cursor.createdAt
    || (message.createdAt === cursor.createdAt && message.id > cursor.messageId));
  if (requestMessageId && !messages.some(message => message.id === requestMessageId && message.actorId === "human")) {
    throw new InvalidRunStateError("当前请求必须是当前议题中尚未消费的 human 消息，拒绝重复或越序调用。");
  }
  const first = messages[0];
  let hasOlder = false;
  if (first && messages.length === contextMessageLimit) {
    // 冷启动与长时间离席的 Agent 保留窗口前的关键发言，SQL 只取短摘录。
    const excerptHead = Math.floor(DISCUSSION_MEMORY_EXCERPT_CHARS * 5 / 8);
    const rows = database.prepare(`
      SELECT id, topic_id, author_actor_id, kind, created_at,
        CASE WHEN length(content) <= ? THEN content
          ELSE substr(content, 1, ?) || ' … ' || substr(content, ?) END AS content
      FROM messages WHERE topic_id = ? AND (created_at, id) < (?, ?)
        AND (created_at, id) > (?, ?) AND (author_actor_id = 'human' OR kind IN ('synthesis', 'brief'))
      ORDER BY CASE WHEN kind IN ('brief','synthesis') THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT ?
    `).all(DISCUSSION_MEMORY_EXCERPT_CHARS, excerptHead, -(DISCUSSION_MEMORY_EXCERPT_CHARS - excerptHead - 3),
      binding.topicId, first.createdAt, first.id, cursor?.createdAt ?? "", cursor?.messageId ?? "",
      Math.max(1, Math.ceil(contextMessageLimit / 8))) as unknown as RuntimeMessageRow[];
    const older = decodeCouncilMessageRows(rows, binding.topicId).sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    messages.unshift(...older.map(message => ({ ...message, memoryExcerpt: true as const })));
    // 窗口外可能还有被盲答规则遮挡的回复，不跨越它推进消费游标。
    hasOlder = Boolean(blind && database.prepare(`SELECT 1 FROM messages WHERE topic_id = ?
      AND (created_at, id) < (?, ?) AND (created_at, id) > (?, ?) AND created_at >= ? LIMIT 1`)
      .get(binding.topicId, first.createdAt, first.id, cursor?.createdAt ?? "", cursor?.messageId ?? "", blind.since));
  }
  const { visible, consumedCursor } = withBlindFilter(messages, blind);
  return {
    binding,
    topic: { ...topic, messages: visible },
    firstTurn: !cursor,
    ...(consumedCursor && !hasOlder ? { consumedCursor } : {}),
  };
}
