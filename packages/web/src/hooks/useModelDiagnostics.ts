/** @input 已保存连接与编辑项；@output 自动模型发现和显式诊断；@pos 两类请求独立，切换连接忽略旧响应。 */
import { useEffect, useRef, useState } from "react";
import type { OrchestrationRepository } from "../data/orchestration-repository";
import type { AgentConnectionTest, ProviderModels } from "../types/model-router";

// 本会话内每个连接最近一次成功的模型列表。CLI 冷启动等偶发失败时沿用它，
// 而不是退回内置目录、让已选模型（如 fable[1m]）从下拉框里消失。
const lastAvailableModels = new Map<string, ProviderModels>();

function withLastAvailable(providerId: string, value: ProviderModels): ProviderModels {
  if (value.status === "available") {
    lastAvailableModels.set(providerId, value);
    return value;
  }
  const previous = lastAvailableModels.get(providerId);
  if (!previous || value.status !== "failed") return value;
  return { ...value, source: previous.source, models: previous.models, ...(previous.entries ? { entries: previous.entries } : {}), stale: true };
}

export function useModelDiagnostics(repository: OrchestrationRepository, scope: string, modelScope: string, agentId?: string, providerId?: string) {
  const [revision, setRevision] = useState(0);
  const testGeneration = useRef(0);
  const [testing, setTesting] = useState(false);
  const [discovery, setDiscovery] = useState<{ scope: string; value?: ProviderModels; error?: string }>();
  const [diagnosis, setDiagnosis] = useState<{ scope: string; value?: AgentConnectionTest; error?: string }>();
  useEffect(() => {
    let active = true;
    if (providerId) {
      void repository.listProviderModels(providerId).then(value => active && setDiscovery({ scope: modelScope, value: withLastAvailable(providerId, value) }))
        .catch(error => active && setDiscovery({ scope: modelScope, error: error instanceof Error ? error.message : "连接诊断失败" }));
    }
    return () => { active = false; };
  }, [repository, providerId, modelScope, revision]);
  useEffect(() => {
    setTesting(false); setDiagnosis(undefined);
    return () => { testGeneration.current++; };
  }, [scope, repository]);
  async function test() {
    if (!agentId || testing) return;
    const generation = ++testGeneration.current;
    setTesting(true); setDiagnosis(undefined);
    try {
      const value = await repository.testAgent(agentId);
      if (generation === testGeneration.current) setDiagnosis({ scope, value });
    } catch (error) {
      if (generation === testGeneration.current) setDiagnosis({ scope, error: error instanceof Error ? error.message : "连接诊断失败" });
    } finally { if (generation === testGeneration.current) setTesting(false); }
  }
  const current = discovery?.scope === modelScope ? discovery : undefined;
  const checked = diagnosis?.scope === scope ? diagnosis : undefined;
  const busy = testing ? "test" as const
    : providerId && !current ? "models" as const : null;
  return { models: current?.value, result: checked?.value, error: current?.error ?? checked?.error, busy,
    refresh: () => { setDiscovery(undefined); setRevision(value => value + 1); },
    test };
}
