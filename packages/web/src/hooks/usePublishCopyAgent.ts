/**
 * @input  依赖：localStorage 与全局自定义同步事件
 * @output 导出：usePublishCopyAgent（跨右侧快捷设置、发布编排器与小红书工坊同步所选 AI 文案执行者）
 * @pos    用户自由选择更便宜或更快的 AI 模型/Agent 撰写发布文案与组图卡片的单一持久化偏好
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { useCallback, useEffect, useState } from "react";

const STORAGE_KEY = "council.publish.copyAgentId";
const SYNC_EVENT = "council:publish-copy-agent-change";

function readStoredAgentId(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function usePublishCopyAgent(): [string, (agentId: string) => void] {
  const [agentId, setAgentIdState] = useState<string>(() => readStoredAgentId());

  useEffect(() => {
    const onSync = () => setAgentIdState(readStoredAgentId());
    window.addEventListener(SYNC_EVENT, onSync);
    window.addEventListener("storage", onSync);
    return () => {
      window.removeEventListener(SYNC_EVENT, onSync);
      window.removeEventListener("storage", onSync);
    };
  }, []);

  const setAgentId = useCallback((next: string) => {
    const clean = next.trim();
    try {
      if (clean) {
        window.localStorage.setItem(STORAGE_KEY, clean);
      } else {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // 隐私模式或存储受限时静默忽略
    }
    setAgentIdState(clean);
    window.dispatchEvent(new Event(SYNC_EVENT));
  }, []);

  return [agentId, setAgentId];
}
