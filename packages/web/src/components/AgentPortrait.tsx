/** 头像按 Actor 或 Agent 的稳定 ID 查找，历史别名和重名不会串图。 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import catalog from "../../../mcp-server/resources/agent-avatars.json";
import type { OrchestrationCapabilities } from "../types/orchestration";

export const agentAvatarOptions = Object.entries(catalog);
const PortraitContext = createContext<ReadonlyMap<string, string>>(new Map());

export function AgentPortraitProvider({ entries, children }: {
  entries?: OrchestrationCapabilities["agentAvatars"]; children: ReactNode;
}) {
  const portraits = useMemo(() => {
    const result = new Map<string, string>();
    for (const { agentId, actorId, avatarId } of entries ?? []) {
      result.set(actorId, avatarId);
      result.set(agentId, avatarId);
    }
    return result;
  }, [entries]);
  return <PortraitContext.Provider value={portraits}>{children}</PortraitContext.Provider>;
}

export function AgentPortrait({ avatarId, identity, size, children }: {
  avatarId?: string | null; identity?: string; size: number; children?: ReactNode;
}) {
  const portraits = useContext(PortraitContext);
  const id = identity ? portraits.get(identity) : avatarId;
  if (!id || !Object.hasOwn(catalog, id)) return <>{children}</>;
  return <img className="agent-portrait" src={`${import.meta.env.BASE_URL}agent-avatars/${id}.png`}
    width={size} height={size} alt="" draggable={false} />;
}
