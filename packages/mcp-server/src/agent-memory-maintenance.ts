// 每次只收录用户明确点名要求记住的一行；游标提交后，手动删除的记忆不会被下一轮恢复。
import type { DatabaseSync } from "node:sqlite";
import type { AgentPersona } from "./agent-persona.js";

export function resetMemoryCheckpoint(db: DatabaseSync, id: string, now: string): void {
  db.prepare(`UPDATE agent_definitions SET memory_checkpoint = json_object(
    'cursor', (SELECT coalesce(max(rowid), 0) FROM messages), 'checkedAt', ?) WHERE id = ?`).run(now, id);
}

export function maintainAgentMemories(db: DatabaseSync, hour: number, busy: (id: string) => boolean, now = new Date()): void {
  const cutoff = new Date(now);
  cutoff.setHours(hour, 0, 0, 0);
  if (cutoff > now) cutoff.setDate(cutoff.getDate() - 1);
  const stamp = cutoff.toISOString();
  const due = db.prepare(`SELECT id FROM agent_definitions WHERE enabled = 1 AND deleted_at IS NULL
    AND json_extract(persona_json,'$.nightly') = 1 AND json_extract(memory_checkpoint,'$.checkedAt') < ?`).all(stamp);
  for (const { id } of due) {
    if (typeof id !== "string" || busy(id)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db.prepare(`SELECT persona_json, mention_alias, json_extract(memory_checkpoint,'$.cursor') AS cursor
        FROM agent_definitions WHERE id = ? AND enabled = 1 AND deleted_at IS NULL AND json_extract(persona_json,'$.nightly') = 1
        AND json_extract(memory_checkpoint,'$.checkedAt') < ?`).get(id, stamp);
      if (row && typeof row.persona_json === "string" && typeof row.cursor === "number") {
        const profile: AgentPersona = JSON.parse(row.persona_json);
        const memories = new Set(profile.memories);
        // 先由 SQLite 筛选单行短消息，避免加载历史长对话。保留用户手写条目及其顺序。
        const entries = db.prepare(`SELECT content FROM messages WHERE rowid > ? AND author_actor_id = 'human'
          AND length(content) <= 300 AND substr(trim(content),1,1) = '@' ORDER BY rowid`);
        for (const entry of entries.iterate(row.cursor)) {
          if (memories.size >= 20) break;
          const command = /^@([\w-]+)\s+记住[：:][ \t]*([^\r\n]+)$/u.exec(String(entry.content).trim());
          if (command && command[1]?.toLowerCase() === row.mention_alias && command[2]?.trim() && command[2].trim().length <= 200) memories.add(command[2].trim());
        }
        if (memories.size > profile.memories.length) {
          db.prepare("UPDATE agent_definitions SET persona_json=?, config_revision=config_revision+1, updated_at=? WHERE id=?")
            .run(JSON.stringify({ ...profile, memories: [...memories] }), now.toISOString(), id);
        }
        resetMemoryCheckpoint(db, id, now.toISOString());
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}
