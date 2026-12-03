/** 议题成员与每位 Agent 的共享记录压缩点。SQLite 保留消息原文，摘要只用于后续调用。 */
import type { DatabaseSync } from "node:sqlite";

export const DISCUSSION_GROUP_SCHEMA_SQL = `CREATE TABLE discussion_group_members (
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
    position INTEGER, threshold_chars INTEGER NOT NULL CHECK(threshold_chars>0),
    cursor_at TEXT NOT NULL DEFAULT '', cursor_id TEXT NOT NULL DEFAULT '', memory TEXT NOT NULL DEFAULT '', compacted_at TEXT,
    PRIMARY KEY(topic_id,agent_id))`;

export const DEFAULT_COMPACTION_CHARS = 300_000;
type GroupState = { compaction?: { beforeChars: number; afterChars: number }; agent_id: string; position: number | null; threshold_chars: number; cursor_id: string; cursor_at: string; memory: string; compacted_at: string | null };

function pendingChars(db: DatabaseSync, topic: string, at: string, id: string): number {
  return Number(db.prepare("SELECT coalesce(sum(length(content)),0) AS n FROM messages WHERE topic_id=? AND (created_at,id)>(?,?)").get(topic,at,id)?.n);
}

export function discussionGroup(db: DatabaseSync, topic: string) {
  const rows = db.prepare(`SELECT a.id AS agent_id, g.position,g.threshold_chars,g.cursor_id,g.cursor_at,g.compacted_at
    FROM agent_definitions a LEFT JOIN discussion_group_members g ON g.agent_id=a.id AND g.topic_id=?
    WHERE a.deleted_at IS NULL ORDER BY g.position IS NULL,g.position,a.created_at,a.id`).all(topic) as unknown as GroupState[];
  const counts = new Map<string, number>();
  return rows.map(row => {
    const key = row.cursor_id ?? "";
    if (!counts.has(key)) counts.set(key, pendingChars(db,topic,row.cursor_at ?? "",key));
    return { agentId: row.agent_id, member: row.position !== null, threshold: row.threshold_chars ?? DEFAULT_COMPACTION_CHARS,
      pending: counts.get(key)!, compactedAt: row.compacted_at };
  });
}

export function configureDiscussionMember(db: DatabaseSync, topic: string, agent: string, patch: { member?: boolean; threshold?: number }) {
  db.prepare(`INSERT INTO discussion_group_members(topic_id,agent_id,threshold_chars) VALUES(?,?,?) ON CONFLICT DO NOTHING`).run(topic,agent,DEFAULT_COMPACTION_CHARS);
  if (patch.threshold !== undefined) db.prepare("UPDATE discussion_group_members SET threshold_chars=? WHERE topic_id=? AND agent_id=?").run(patch.threshold,topic,agent);
  if (patch.member !== undefined) db.prepare(`UPDATE discussion_group_members SET position=CASE WHEN ?=0 THEN NULL ELSE
    coalesce(position,(SELECT coalesce(max(position),0)+1 FROM discussion_group_members WHERE topic_id=?)) END WHERE topic_id=? AND agent_id=?`).run(Number(patch.member),topic,topic,agent);
}

// 同一次 SQL 语句生成摘要并冻结边界。原文链接和最近各作者的结论保留在有界摘录中。
export function compactDiscussion(db: DatabaseSync, topic: string, agent: string, force: boolean): GroupState | undefined {
  if (force) configureDiscussionMember(db,topic,agent,{});
  const load = () => db.prepare("SELECT * FROM discussion_group_members WHERE topic_id=? AND agent_id=?").get(topic,agent) as unknown as GroupState | undefined;
  const state = load();
  if (!state) return;
  const beforeChars = pendingChars(db, topic, state.cursor_at, state.cursor_id);
  if (!beforeChars || (!force && beforeChars < state.threshold_chars)) return state;
    const changed = db.prepare(`WITH recent AS (
      SELECT id,created_at,author_actor_id,kind,replace(substr(content,1,180),'` + "```" + `','''''''') AS head,
        CASE WHEN length(content)>320 THEN ' … '||replace(substr(content,-120),'` + "```" + `','''''''') WHEN length(content)>180 THEN replace(substr(content,181),'` + "```" + `','''''''') ELSE '' END AS tail
      FROM messages WHERE topic_id=? AND (created_at,id)>(?,?) ORDER BY created_at DESC,id DESC LIMIT 128
    ), ranked AS (SELECT *,row_number() OVER(PARTITION BY author_actor_id ORDER BY created_at DESC,id DESC) AS n FROM recent),
    latest AS (SELECT id,created_at,author_actor_id,kind,head,tail FROM ranked ORDER BY n,created_at DESC,id DESC LIMIT 9),
    decisions AS (SELECT id,created_at,author_actor_id,kind,replace(substr(content,1,180),'` + "```" + `','''''''') AS head,
      CASE WHEN length(content)>180 THEN ' … '||replace(substr(content,-120),'` + "```" + `','''''''') ELSE '' END AS tail
      FROM messages WHERE topic_id=? AND kind IN ('brief','synthesis') ORDER BY created_at DESC,id DESC LIMIT 3),
    picks AS (SELECT * FROM decisions UNION SELECT * FROM latest)
    UPDATE discussion_group_members SET
      memory=substr(memory,-1100)||char(10)||(SELECT group_concat(line,char(10)) FROM
        (SELECT '['||id||' '||author_actor_id||'/'||kind||'] '||head||tail AS line FROM picks ORDER BY created_at,id)),
      cursor_id=(SELECT id FROM recent ORDER BY created_at DESC,id DESC LIMIT 1),
      cursor_at=(SELECT created_at FROM recent ORDER BY created_at DESC,id DESC LIMIT 1), compacted_at=?
    WHERE topic_id=? AND agent_id=? AND cursor_id=? AND EXISTS(SELECT 1 FROM recent)`).run(
      topic, state.cursor_at, state.cursor_id, topic, new Date().toISOString(), topic, agent, state.cursor_id);
  const next = load();
  if (next && changed.changes) next.compaction = { beforeChars, afterChars: next.memory.length };
  return next;
}
