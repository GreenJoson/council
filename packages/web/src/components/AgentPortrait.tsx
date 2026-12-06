/**
 * @input  依赖：内置头像目录 agent-avatars.json、编排 capabilities.agentAvatars 与自定义头像地址解析 custom-avatars
 * @output 导出：agentAvatarOptions、AgentPortraitProvider（离线重连时保留上次非空映射防止头像闪烁）、
 *         AgentPortrait（同时支持内置插画与 custom:<uuid> 自定义头像，图片加载异常时自动回退到 children）
 * @pos    全局唯一的 Agent 头像渲染组件；按 Actor 或 Agent 的稳定 ID 查找，历史别名和重名不会串图
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import catalog from "../../../mcp-server/resources/agent-avatars.json";
import {
  getCachedCustomAvatarUrl,
  isCustomAvatarId,
  primeCustomAvatarBaseUrl,
  resolveCustomAvatarUrl,
} from "../data/custom-avatars";
import type { OrchestrationCapabilities } from "../types/orchestration";

export const agentAvatarOptions = Object.entries(catalog);
const PortraitContext = createContext<ReadonlyMap<string, string>>(new Map());

export function AgentPortraitProvider({ entries, children }: {
  entries?: OrchestrationCapabilities["agentAvatars"]; children: ReactNode;
}) {
  // 重连或离线快照缺少 agentAvatars 时沿用上次已加载的映射，避免页面头像突然闪回字母缩写。
  const lastKnownRef = useRef<OrchestrationCapabilities["agentAvatars"]>(undefined);
  if (entries !== undefined) {
    lastKnownRef.current = entries;
  }
  const effectiveEntries = entries ?? lastKnownRef.current;

  useEffect(() => {
    void primeCustomAvatarBaseUrl();
  }, []);

  const portraits = useMemo(() => {
    const result = new Map<string, string>();
    for (const { agentId, actorId, avatarId } of effectiveEntries ?? []) {
      result.set(actorId, avatarId);
      result.set(agentId, avatarId);
    }
    return result;
  }, [effectiveEntries]);
  return <PortraitContext.Provider value={portraits}>{children}</PortraitContext.Provider>;
}

export function AgentPortrait({ avatarId, identity, size, children }: {
  avatarId?: string | null; identity?: string; size: number; children?: ReactNode;
}) {
  const portraits = useContext(PortraitContext);
  const id = identity ? portraits.get(identity) : avatarId;
  const isBuiltin = Boolean(id && Object.hasOwn(catalog, id));
  const isCustom = !isBuiltin && isCustomAvatarId(id);

  const [resolvedCustomUrl, setResolvedCustomUrl] = useState<string | undefined>(() =>
    isCustom && id ? getCachedCustomAvatarUrl(id) : undefined,
  );
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!isCustom || !id) {
      setResolvedCustomUrl(undefined);
      return;
    }
    const cached = getCachedCustomAvatarUrl(id);
    if (cached) {
      setResolvedCustomUrl(cached);
      return;
    }
    let active = true;
    void resolveCustomAvatarUrl(id).then((url) => {
      if (active) setResolvedCustomUrl(url);
    });
    return () => { active = false; };
  }, [isCustom, id]);

  const src = isBuiltin && id
    ? `${import.meta.env.BASE_URL}agent-avatars/${id}.png`
    : isCustom
      ? resolvedCustomUrl
      : undefined;

  if (!src || failedSrc === src) return <>{children}</>;

  return (
    <img
      className={isCustom ? "agent-portrait agent-portrait-custom" : "agent-portrait"}
      src={src}
      width={size}
      height={size}
      alt=""
      draggable={false}
      onError={() => setFailedSrc(src)}
    />
  );
}
