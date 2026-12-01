/** 显式代码委派在当前 worktree 单独启动 Harness；会话 ID 可用于恢复，子进程在阶段结束时释放。 */
import { randomUUID } from "node:crypto";
import { AcpDelegatedRuntime } from "../acp-delegated-runtime.js";
import { createProductionAcpRuntimeRegistry } from "../acp-runtime-registry.js";
import type { CouncilConfig } from "../types.js";
import type { ModelRouterService } from "../model-router-service.js";
import type { NativeRuntimeProgressListener } from "../native-runtime-progress.js";
import type { DelegationRuntimeInput } from "./delegation-runtime-stage.js";

export function deepSeekDelegation(config: CouncilConfig, router: ModelRouterService) {
  const runtime = new AcpDelegatedRuntime(config);
  const definition = createProductionAcpRuntimeRegistry(config).require("deepseek-harness");
  return async (input: DelegationRuntimeInput, onProgress: NativeRuntimeProgressListener) => {
    if (input.mcpServers || input.permissionProfile === "danger_full_access") {
      throw new Error("DeepSeek Harness 委派支持工作区执行和只读审核。");
    }
    const write = input.stage === "execution" && input.permissionProfile === "workspace_write";
    const bindingId = randomUUID();
    const calls = new Set<string>();
    try {
      return await runtime.generate({
        definition, bindingId, apiKey: await router.getApiKeyForAgent(input.agent.id),
        cwd: input.cwd, sessionId: input.sessionId, model: input.agent.model, prompt: input.prompt, signal: input.signal,
        grantedCapabilities: write ? ["text", "repository_read", "repository_write", "shell_write"] : ["text", "repository_read"],
        onUpdate(update) {
          if (update.sessionUpdate === "tool_call") calls.add(update.toolCallId);
          onProgress({ toolCalls: calls.size });
        },
      });
    } finally {
      await runtime.closeBinding(bindingId);
    }
  };
}
