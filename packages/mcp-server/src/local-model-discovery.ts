/** 读取本机 CLI 初始化或 ACP 会话公开的模型目录。探测在临时目录运行，不发送用户消息。 */
import { discoveredModel, type DiscoveredModel } from "./model-diagnostics.js";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { IS_POSIX, terminateProcessTree } from "./process-utils.js";
import { logger } from "./logger.js";
import { ownWorkerChild } from "./service-worker.js";
import type { CouncilConfig } from "./types.js";
import type { AcpRuntimeDefinition } from "./acp-runtime-registry.js";
import type { ProviderProfile } from "./model-router-store.js";

type Frame = Record<string, unknown>;
function object(value: unknown): Frame {
  return typeof value === "object" && value !== null ? value as Frame : {};
}
function failure(diagnosticCode: string): Error {
  return Object.assign(new Error("读取运行时模型列表失败。"), { diagnosticCode });
}
function values(list: unknown, key: string, configDefaultModel?: string, modelIdPattern?: RegExp): DiscoveredModel[] {
  if (!Array.isArray(list)) throw failure("models_unsupported");
  return list.flatMap(item => {
    const row = object(item);
    const id = row[key];
    if (typeof id !== "string" || id.length > 200 || !(modelIdPattern ?? /^[A-Za-z0-9][A-Za-z0-9._:/,+@-]*(?:\[1m\])?$/u).test(id)) return [];
    const model = discoveredModel(id, row.displayName ?? row.name ?? row.label, row.description);
    if (key === "model" && Array.isArray(row.supportedReasoningEfforts)) {
      model.reasoningEfforts = row.supportedReasoningEfforts.map(item => object(item).reasoningEffort)
        .filter((level): level is string => typeof level === "string" && /^[a-z][a-z0-9_-]{0,31}$/u.test(level));
      if (typeof row.defaultReasoningEffort === "string" && model.reasoningEfforts.includes(row.defaultReasoningEffort)) {
        model.defaultReasoningEffort = row.defaultReasoningEffort;
      }
      model.isDefault = configDefaultModel ? id === configDefaultModel : row.isDefault === true;
    }
    return [model];
  });
}

/**
 * CLI 冷启动、自动更新或与正在回复的 Agent 抢占配置文件时偶发失败；
 * 除「不支持模型列表」外自动重试一次，并把诊断码写本地日志，便于下次定位。
 */
export async function listLocalModels(provider: ProviderProfile, config: CouncilConfig, acp?: AcpRuntimeDefinition): Promise<DiscoveredModel[]> {
  try {
    return await listLocalModelsOnce(provider, config, acp);
  } catch (error) {
    const code = diagnosticCodeOf(error);
    logger.warn("model-discovery", `读取 ${provider.protocol} 模型列表失败：code=${code}，重试一次`);
    if (code === "models_unsupported") throw error;
    try {
      return await listLocalModelsOnce(provider, config, acp);
    } catch (retryError) {
      logger.error("model-discovery", `读取 ${provider.protocol} 模型列表重试仍失败：code=${diagnosticCodeOf(retryError)}`);
      throw retryError;
    }
  }
}

function diagnosticCodeOf(error: unknown): string {
  if (error && typeof error === "object" && "diagnosticCode" in error && typeof error.diagnosticCode === "string") return error.diagnosticCode;
  return error instanceof Error ? error.name : "unknown";
}

async function listLocalModelsOnce(provider: ProviderProfile, config: CouncilConfig, acp?: AcpRuntimeDefinition): Promise<DiscoveredModel[]> {
  const claude = provider.protocol === "claude-cli";
  const cwd = await mkdtemp(path.join(tmpdir(), "council-models-"));
  try {
    const command = acp?.agentCommand ?? (claude ? config.claudeCommand : config.codexCommand);
    const args = acp ? acp.buildLaunchArgs({ cwd, model: "" }) : claude
      ? [...config.claudeArgs, "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--no-session-persistence"]
      : [...config.codexArgs, "app-server"];
    const child = spawn(command, args, { cwd, detached: IS_POSIX, env: { ...process.env, ...acp?.launchEnvironment?.() }, stdio: "pipe" });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    let bytes = 0;
    let stop!: (reason: Error) => void;
    const stopped = new Promise<never>((_, reject) => { stop = reject; });
    child.once("error", () => stop(failure("provider_unavailable")));
    child.stdin.on("error", () => stop(failure("provider_unavailable")));
    let release: () => void;
    try { release = ownWorkerChild(child.pid); }
    catch (error) { lines.close(); await terminateProcessTree(child, closed, config.acpKillGraceMs); throw error; }
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > config.cliMaxStreamChars) stop(failure("invalid_response"));
    });
    const timer = setTimeout(() => stop(failure("timeout")), config.acpStartupTimeoutMs);
    const send = (frame: Frame) => child.stdin.write(JSON.stringify(frame) + "\n");
    const receive = async (id: number | string) => {
      for (;;) {
        const line = await iterator.next();
        if (line.done) throw failure("provider_unavailable");
        // CLI 偶尔向 stdout 打印更新提示等非 JSON 行；跳过而不是让整次发现失败。
        let parsed: unknown;
        try { parsed = JSON.parse(line.value); } catch { continue; }
        const frame = object(parsed);
        if (claude) {
          const reply = object(frame.response);
          if (frame.type !== "control_response" || reply.request_id !== id) continue;
          if (reply.subtype !== "success") throw failure("invalid_response");
          return object(reply.response);
        }
        if (frame.method && frame.id !== undefined) {
          send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not supported" } });
          continue;
        }
        if (frame.id !== id) continue;
        if (frame.error) throw failure(object(frame.error).code === -32601 ? "models_unsupported" : "provider_unavailable");
        return object(frame.result);
      }
    };
    const discover = async () => {
      if (claude) {
        send({ type: "control_request", request_id: "models", request: { subtype: "initialize" } });
        return values((await receive("models")).models, "value").filter(model => model.id !== "default");
      }
      let id = 0;
      const request = (method: string, params: Frame) => {
        send({ jsonrpc: "2.0", id: ++id, method, params });
        return receive(id);
      };
      const clientInfo = { name: "Council", version: "1" };
      if (acp) {
        await request("initialize", { protocolVersion: 1, clientInfo, clientCapabilities: { session: { configOptions: {} } } });
        const session = await request("session/new", { cwd, mcpServers: [] });
        // agy 的 configOptions 仅列模型家族；完整模型 ID 同时适用于 ACP 与官方无头 CLI。
        if (acp.id === "antigravity") return values(object(session.models).availableModels, "modelId");
        const selector = Array.isArray(session.configOptions) && session.configOptions.map(object)
          .find(item => item.type === "select" && (item.category === "model" || item.id === "model"));
        if (selector && Array.isArray(selector.options)) {
          return values(selector.options.flatMap(item => Array.isArray(object(item).options) ? object(item).options : [item]), "value", undefined, acp.modelIdPattern);
        }
        return values(object(session.models).availableModels, "modelId");
      }
      await request("initialize", { clientInfo });
      send({ jsonrpc: "2.0", method: "initialized" });
      const models: DiscoveredModel[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await request("model/list", cursor ? { cursor } : {});
        models.push(...values(page.data, "model", config.codexModel));
        cursor = typeof page.nextCursor === "string" && page.nextCursor || undefined;
        if (cursor && seen.has(cursor)) throw failure("invalid_response");
        if (cursor) seen.add(cursor);
      } while (cursor);
      return models;
    };
    try {
      const entries = await Promise.race([discover(), stopped]);
      return [...new Map(entries.map(entry => [entry.id, entry])).values()];
    } finally {
      clearTimeout(timer);
      lines.close();
      try { await terminateProcessTree(child, closed, config.acpKillGraceMs); } finally { release(); }
    }
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
