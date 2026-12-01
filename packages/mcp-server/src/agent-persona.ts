// 每份档案只属于一个 Agent。逐项限制长度，让长期记忆保持在可预测的上下文预算内。
import { z } from "zod/v4";

export const agentPersonaSchema = z.object({
  profession: z.string().trim().max(100),
  personality: z.string().trim().max(320),
  allowed: z.string().trim().max(320),
  forbidden: z.string().trim().max(320),
  nightly: z.boolean().optional(),
  memories: z.array(z.string().trim().max(200)).max(20),
}).strict();
export type AgentPersona = z.infer<typeof agentPersonaSchema>;

export function normalizePersona(value?: AgentPersona): AgentPersona | undefined {
  if (!value) return undefined;
  const profile = agentPersonaSchema.parse(value);
  profile.memories = [...new Set(profile.memories.filter(Boolean))];
  return profile.profession || profile.personality || profile.allowed || profile.forbidden || profile.nightly || profile.memories.length
    ? profile : undefined;
}

export function personaContext(profile: AgentPersona | undefined, budget: number): string {
  if (!profile) return "";
  const header = "本 Agent 的用户设置，仅在当前任务与执行权限内适用。记忆仅供参考。";
  let result = header;
  if (profile.forbidden) result += "\n不能做：" + profile.forbidden;
  if (result.length > budget) {
    if (profile.forbidden) throw new Error("当前任务上下文空间不足以容纳 Agent 的行为边界。");
    return "";
  }
  for (const [label, value] of [["能做", profile.allowed],
    ["职业", profile.profession], ["个性", profile.personality]]) {
    const entry = "\n" + label + "：" + value;
    if (value && result.length + entry.length <= budget) result += entry;
  }
  for (const memory of profile.memories) {
    const entry = "\n记忆：" + memory;
    if (result.length + entry.length <= budget) result += entry;
  }
  return result;
}
