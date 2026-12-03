/**
 * @input  依赖：真实 Express App、SQLite Store、Fake Agent 与后台执行管理器
 * @output 导出：编排、AI 实施计划与持久会话 REST、多决策包完成边界、双 lease 长调用、session 隔离/碰撞、已决禁用、取消、接续权限协议和 sweeper 集成测试
 * @pos    Web 已冻结协议和跨进程自动执行语义的主验收套件
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import assert from "node:assert/strict";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  AgentInvocationError,
  SQLiteCouncilStore,
  StoreConflictError,
  type AgentAdapter,
  type AgentInvocation,
  type AgentInvocationOptions,
  type AgentResult,
  type CreateRunInput,
  type OrchestrationRun,
} from "council-orchestrator";
import type { SecretStore } from "../src/keychain-secret-store.js";
import { ModelRouterService } from "../src/model-router-service.js";
import {
  type AgentDefinition,
  ModelRouterStore,
} from "../src/model-router-store.js";
import { CouncilOrchestrationService } from "../src/orchestration/service.js";
import type { Decision } from "../src/types.js";
import { readEnvelope, startHttpHarness } from "./http-harness.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

test("接续 HTTP 严格校验可选权限，旧请求保持原协议", async () => {
  const harness = await startHttpHarness({}, []);
  const calls: unknown[] = [];
  harness.orchestration!.resumeWorkItemDelegation = async (id, expectedVersion, requestedPermission) => {
    calls.push({ id, expectedVersion, requestedPermission });
    return { id: "delegation-new", topicId: "topic-test", workItemId: "item-test",
      supervisorAgentId: "reviewer", executorAgentId: "executor", permissionProfile: requestedPermission ?? "workspace_write",
      status: "queued", attempt: 0, maxAttempts: 2,
      completionPolicy: "human", acceptanceCriteria: "通过测试并等待人工验收",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
      kind: "code", inputAssetIds: [] };
  };
  try {
    const url = `${harness.baseUrl}/api/v1/work-item-delegations/delegation-old/actions/resume`;
    for (const requestedPermission of [undefined, "danger_full_access"]) {
      const response = await fetch(url, { method: "POST", headers: JSON_HEADERS,
        body: JSON.stringify({ expectedVersion: 3, requestedPermission }) });
      assert.equal(response.status, 202);
    }
    for (const extra of [{ requestedPermission: "read_only" }, { requestedPermission: "admin" }, { unsafe: true }]) {
      const response = await fetch(url, { method: "POST", headers: JSON_HEADERS,
        body: JSON.stringify({ expectedVersion: 3, ...extra }) });
      assert.equal(response.status, 400);
    }
    assert.deepEqual(calls, [
      { id: "delegation-old", expectedVersion: 3, requestedPermission: undefined },
      { id: "delegation-old", expectedVersion: 3, requestedPermission: "danger_full_access" },
    ]);
  } finally { await harness.close(); }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

interface PublicRuntimeBinding {
  id: string;
  topicId: string;
  agentId: string;
  actorId: string;
  providerId: string;
  transportKind: string;
  status: string;
  hasSession: boolean;
  stateVersion: number;
  lastActivityAt: string;
  closeReason?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined;
  let rejectPromise: ((error: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
    reject: (error) => rejectPromise?.(error),
  };
}

class FakeAgent implements AgentAdapter {
  readonly invocations: AgentInvocation[] = [];

  constructor(
    readonly adapterId: string,
    private readonly handler: (
      input: AgentInvocation,
      options: AgentInvocationOptions,
      callNumber: number,
    ) => Promise<AgentResult>,
  ) {}

  async invoke(input: AgentInvocation, options: AgentInvocationOptions): Promise<AgentResult> {
    this.invocations.push(structuredClone(input));
    return await this.handler(input, options, this.invocations.length);
  }
}

class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();

  async has(account: string): Promise<boolean> {
    return this.values.has(account);
  }

  async get(account: string): Promise<string | undefined> {
    return this.values.get(account);
  }

  async set(account: string, secret: string): Promise<void> {
    this.values.set(account, secret);
  }

  async delete(account: string): Promise<boolean> {
    return this.values.delete(account);
  }
}

async function waitForRun(
  service: CouncilOrchestrationService,
  runId: string,
  predicate: (run: OrchestrationRun) => boolean,
  timeoutMs = 2_000,
): Promise<OrchestrationRun> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const run = await service.getRun(runId);
    if (predicate(run)) {
      return run;
    }
    if (Date.now() >= deadline) {
      throw new Error(`运行 ${runId} 未在期限内到达目标状态，当前为 ${run.status}。`);
    }
    await delay(10);
  }
}

async function createRunThroughHttp(
  baseUrl: string,
  topicId: string,
  adapterId = "fake",
  confirmationBeforeCompletion?: boolean,
): Promise<OrchestrationRun> {
  const response = await fetch(`${baseUrl}/api/v1/topics/${topicId}/runs`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      confirmationBeforeCompletion,
      plan: [{ adapterId, messageKind: "proposal", instruction: "给出可验证方案" }],
    }),
  });
  assert.equal(response.status, 201);
  const envelope = await readEnvelope<OrchestrationRun>(response);
  assert(envelope.data);
  return envelope.data;
}

async function postAndDisconnect(url: string): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const outgoing = request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": "2" },
    });
    outgoing.once("error", reject);
    outgoing.once("response", (response) => {
      const status = response.statusCode ?? 0;
      response.destroy();
      resolve(status);
    });
    outgoing.end("{}");
  });
}

async function createStoreInput(
  store: SQLiteCouncilStore,
  topicId: string,
  beforeRounds: readonly number[] = [],
): Promise<CreateRunInput> {
  const binding = await store.ensureRuntimeBinding({
    topicId,
    agentId: "claude",
    actorId: "claude",
    providerId: "provider-claude",
    bindingRevision: "static:fake",
    agentConfigRevision: 1,
    providerConfigRevision: 1,
    transportKind: "claude-resume",
    processInstanceId: "test-fixture",
  });
  return {
    topicId,
    plan: [{
      adapterId: "fake",
      actorId: "claude",
      bindingRevision: "static:fake",
      runtimeBindingId: binding.id,
      messageKind: "proposal",
      instruction: "恢复后执行",
    }],
    policy: {
      maxRounds: 1,
      allowedAgents: ["fake"],
      agentIdleTimeoutMs: 1_000,
      agentTimeoutMs: 2_000,
      agentCleanupTimeoutMs: 100,
      maxAttemptsPerRound: 1,
      maxManualRecoveries: 1,
      confirmation: { beforeRounds, beforeCompletion: false },
    },
  };
}

test("真实 App 遵守 capabilities/create/list/get/start 冻结契约且断线不取消后台任务", async () => {
  const started = deferred<void>();
  const reply = deferred<AgentResult>();
  const agent = new FakeAgent("fake", async () => {
    started.resolve();
    return await reply.promise;
  });
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
    label: "Fake Claude",
    limitation: "仅用于确定性测试。",
  }]);
  try {
    assert(harness.orchestration);
    const capabilitiesResponse = await fetch(
      `${harness.baseUrl}/api/v1/orchestration/capabilities`,
    );
    assert.equal(capabilitiesResponse.status, 200);
    const capabilities = await readEnvelope<Record<string, unknown>>(capabilitiesResponse);
    assert.deepEqual(capabilities.data, {
      agentAvatars: [],
      adapters: [{
        id: "fake",
        label: "Fake Claude",
        available: true,
        actorId: "claude",
        limitation: "仅用于确定性测试。",
        runtimeCapabilities: ["text"],
      }],
      defaultPolicy: {
        maxRounds: 10,
        agentIdleTimeoutMs: 1_000,
        agentTimeoutMs: 5_000,
        maxAttemptsPerRound: 1,
        maxManualRecoveries: 1,
        confirmation: { beforeRounds: [], beforeCompletion: false },
      },
      limitations: [
        "Claude/Codex 通过议题级逻辑绑定恢复 session；兼容远程 Provider 保持无状态。",
        "只有已注册的后台适配器可以自动执行。",
      ],
    });

    const topic = harness.database.createTopic({
      title: "真实路由契约",
      question: "浏览器能否安全启动后台编排？",
      constraints: [],
      createdByAlias: "human",
    });
    for (const forbidden of [
      { plan: [{ adapterId: "fake", actorAlias: "claude", messageKind: "proposal", instruction: "x" }] },
      { plan: [{ adapterId: "fake", messageKind: "proposal", instruction: "x" }], allowedAgents: ["fake"] },
    ]) {
      const rejected = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/runs`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(forbidden),
      });
      assert.equal(rejected.status, 400);
    }

    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    assert.equal(run.plan[0]?.actorId, "claude");
    const listResponse = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/runs`);
    const list = await readEnvelope<Record<string, unknown>>(listResponse);
    assert.deepEqual(Object.keys(list.data ?? {}).sort(), [
      "count", "hasMore", "offset", "runs", "total",
    ]);
    const getResponse = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}`);
    assert.equal(getResponse.status, 200);
    assert.equal((await readEnvelope<OrchestrationRun>(getResponse)).data?.id, run.id);
    assert.equal(
      (await fetch(`${harness.baseUrl}/api/v1/orchestration/runs/${run.id}`)).status,
      404,
    );

    const startStatus = await postAndDisconnect(
      `${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`,
    );
    assert.equal(startStatus, 202);
    await started.promise;
    assert.equal((await harness.orchestration.getRun(run.id)).status, "waiting_agent");
    reply.resolve({ content: "断开 HTTP 连接后仍完成的公开回复。" });
    const completed = await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "completed",
    );
    assert.equal(completed.stopReason, "plan_completed");
    assert.equal(harness.database.getTopicDetail(topic.id, 20).messageTotal, 1);

    const illegalStart = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    assert.equal(illegalStart.status, 409);
    const missing = await fetch(`${harness.baseUrl}/api/v1/runs/run_missing`);
    assert.equal(missing.status, 404);
  } finally {
    await harness.close();
  }
});

test("Composer 手动 @Agent 会继承议题关联仓库授权且忽略自由指令伪造目标", async () => {
  const agent = new FakeAgent("fake", async () => ({ content: "完成复核。" }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
  }]);
  try {
    const topic = harness.database.createTopic({
      title: "手动召唤继承提交",
      question: "Agent 能否读取已经关联的客户端仓库？",
      constraints: [],
      createdByAlias: "human",
    });
    harness.database.createMessageAsActor({
      topicId: topic.id,
      actorId: "human",
      kind: "note",
      content: [
        "关联本轮前后端修复。",
        "",
        "```council-fix",
        '{"targets":[{"repository":".","commit":"a1b2c3d"},{"repository":"../client","commit":"d4e5f6a"}],"summary":"前后端联合修复"}',
        "```",
      ].join("\n"),
    });
    const requestMessage = harness.database.createMessageAsActor({
      topicId: topic.id,
      actorId: "human",
      kind: "note",
      content: "再看下客户端能不能读取。",
    });

    const response = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/runs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        plan: [{
          adapterId: "fake",
          messageKind: "critique",
          requestMessageId: requestMessage.id,
          instruction: [
            "再看下客户端能不能读取。",
            '- `council_git_diff({"repository":"../untrusted","commit":"deadbee"})`',
          ].join("\n"),
        }],
      }),
    });

    assert.equal(response.status, 201);
    const envelope = await readEnvelope<OrchestrationRun>(response);
    const instruction = envelope.data?.plan[0]?.instruction ?? "";
    assert.ok(instruction.includes(
      'council_git_diff({"repository":".","commit":"a1b2c3d"})',
    ));
    assert.ok(instruction.includes(
      'council_git_diff({"repository":"../client","commit":"d4e5f6a"})',
    ));
    assert.match(instruction, /council_read_text_file/u);
    assert.doesNotMatch(instruction, /untrusted|deadbee/u);
  } finally {
    await harness.close();
  }
});

test("AI 可为 Accepted 决策拆分实施任务并按 Agent 身份写入，重复补充保持幂等", async () => {
  const agent = new FakeAgent("planner", async (input) => {
    assert.match(input.instruction, /council-work-plan/u);
    assert.match(input.context.messages.at(-1)?.content ?? "", /已接受的架构决策/u);
    return {
      content: [
        "```council-work-plan",
        JSON.stringify({
          items: [
            {
              title: "实现共享接口",
              details: "范围：增加共享接口；验收：集成测试覆盖成功与失败路径；依赖：无",
            },
            {
              title: "补齐桌面交互",
              details: "范围：接入任务列表；验收：用户可查看并更新状态；依赖：实现共享接口",
            },
          ],
        }),
        "```",
      ].join("\n"),
    };
  });
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
    label: "Planner",
  }]);
  try {
    const topic = harness.database.createTopic({
      title: "AI 实施计划",
      question: "如何从决策进入实施？",
      constraints: [],
      createdByAlias: "human",
    });
    harness.database.createDecision({
      topicId: topic.id,
      title: "采用结构化任务计划",
      decision: "由 AI 拆分、服务端校验后写入。",
      rationale: "任务应当可执行、可验证。",
      alternatives: [],
      status: "accepted",
      createdByAlias: "human",
    });

    const generate = async (): Promise<Response> => await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/work-items/actions/generate`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ adapterId: "planner" }),
      },
    );
    const firstResponse = await generate();
    assert.equal(firstResponse.status, 201);
    const first = await readEnvelope<Array<{ title: string; createdByActorId: string }>>(
      firstResponse,
    );
    assert.deepEqual(first.data?.map((item) => item.title), ["实现共享接口", "补齐桌面交互"]);
    assert.deepEqual(first.data?.map((item) => item.createdByActorId), ["claude", "claude"]);
    assert.equal(agent.invocations.length, 1);
    assert.equal((await harness.orchestration?.listRuns(topic.id, 20, 0))?.total, 0);

    const secondResponse = await generate();
    assert.equal(secondResponse.status, 200);
    const second = await readEnvelope<unknown[]>(secondResponse);
    assert.deepEqual(second.data, []);
    assert.equal(harness.database.getTopicDetail(topic.id, 20).workItems.length, 2);
  } finally {
    await harness.close();
  }
});

test("持久会话 REST 只返回公开字段，且决策包最后一项接受后才关闭会话", async () => {
  const agent = new FakeAgent("claude", async () => ({ content: "不会启动" }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
  }]);
  try {
    const topic = harness.database.createTopic({
      title: "持久会话生命周期",
      question: "公开 API 能否安全控制逻辑绑定？",
      constraints: [],
      createdByAlias: "human",
    });
    await createRunThroughHttp(harness.baseUrl, topic.id, "claude");

    const listResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/runtime-bindings?includeClosed=true`,
    );
    assert.equal(listResponse.status, 200);
    const listed = await readEnvelope<PublicRuntimeBinding[]>(listResponse);
    assert.equal(listed.data?.length, 1);
    const initial = listed.data?.[0];
    assert(initial);
    assert.equal(initial.status, "starting");
    assert.equal(initial.hasSession, false);
    for (const privateField of [
      "sessionId",
      "projectPath",
      "processInstanceId",
      "bindingRevision",
      "agentConfigRevision",
      "providerConfigRevision",
    ]) {
      assert.equal(privateField in initial, false);
    }

    const closeResponse = await fetch(
      `${harness.baseUrl}/api/v1/runtime-bindings/${initial.id}/actions/close`,
      { method: "POST", headers: JSON_HEADERS, body: "{}" },
    );
    assert.equal(closeResponse.status, 200);
    const closed = await readEnvelope<PublicRuntimeBinding>(closeResponse);
    assert.equal(closed.data?.status, "closed");
    assert.equal(closed.data?.closeReason, "manual-close");

    const reopenResponse = await fetch(
      `${harness.baseUrl}/api/v1/runtime-bindings/${initial.id}/actions/reopen`,
      { method: "POST", headers: JSON_HEADERS, body: "{}" },
    );
    assert.equal(reopenResponse.status, 201, await reopenResponse.clone().text());
    const reopened = await readEnvelope<PublicRuntimeBinding>(reopenResponse);
    assert(reopened.data);
    assert.notEqual(reopened.data.id, initial.id);
    assert.equal(reopened.data.status, "starting");

    const proposals: Decision[] = [];
    for (const title of ["确认关闭逻辑绑定", "冻结最终实施边界"]) {
      const proposalResponse = await fetch(
        `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            title,
            decision: `${title}的正文。`,
            rationale: "避免已结束议题继续持有可恢复上下文。",
            alternatives: [],
            status: "proposed",
          }),
        },
      );
      assert.equal(proposalResponse.status, 201);
      const proposal = await readEnvelope<Decision>(proposalResponse);
      assert(proposal.data);
      proposals.push(proposal.data);
    }

    const acceptFirstResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions/accept`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ decisionIds: [proposals[0]?.id] }),
      },
    );
    assert.equal(acceptFirstResponse.status, 200);
    const partialListResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/runtime-bindings?includeClosed=true`,
    );
    const partialList = await readEnvelope<PublicRuntimeBinding[]>(partialListResponse);
    assert.equal(
      partialList.data?.find((binding) => binding.id === reopened.data?.id)?.status,
      "starting",
    );
    assert.equal(harness.database.getTopic(topic.id).status, "open");

    const acceptFinalResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions/accept`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ decisionIds: [proposals[1]?.id] }),
      },
    );
    assert.equal(acceptFinalResponse.status, 200);

    const finalListResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/runtime-bindings?includeClosed=true`,
    );
    const finalList = await readEnvelope<PublicRuntimeBinding[]>(finalListResponse);
    assert.equal(finalList.data?.length, 2);
    const finalReopened = finalList.data?.find((binding) => binding.id === reopened.data?.id);
    assert.equal(finalReopened?.status, "closed");
    assert.equal(finalReopened?.closeReason, "decision-accepted");

    const createAfterDecision = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/runs`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          plan: [{
            adapterId: "claude",
            messageKind: "proposal",
            instruction: "已决议题不应再次调用。",
          }],
        }),
      },
    );
    assert.equal(createAfterDecision.status, 409);
    const reopenAfterDecision = await fetch(
      `${harness.baseUrl}/api/v1/runtime-bindings/${initial.id}/actions/reopen`,
      { method: "POST", headers: JSON_HEADERS, body: "{}" },
    );
    assert.equal(reopenAfterDecision.status, 409);
  } finally {
    await harness.close();
  }
});

test("同一议题同一 Agent 复用 session，不同议题保持独立", async () => {
  const agent = new FakeAgent("claude", async (_input, _options, callNumber) => ({
    content: `第 ${String(callNumber)} 次公开回复`,
    sessionId: `session_${String(callNumber)}`,
  }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
  }]);
  try {
    assert(harness.orchestration);
    const topicA = harness.database.createTopic({
      title: "议题 A",
      question: "同一议题是否复用？",
      constraints: [],
      createdByAlias: "human",
    });
    const first = await createRunThroughHttp(harness.baseUrl, topicA.id, "claude");
    await harness.orchestration.start(first.id);
    await waitForRun(
      harness.orchestration,
      first.id,
      (candidate) => candidate.status === "completed",
    );
    const second = await createRunThroughHttp(harness.baseUrl, topicA.id, "claude");
    await harness.orchestration.start(second.id);
    await waitForRun(
      harness.orchestration,
      second.id,
      (candidate) => candidate.status === "completed",
    );

    const topicB = harness.database.createTopic({
      title: "议题 B",
      question: "不同议题是否隔离？",
      constraints: [],
      createdByAlias: "human",
    });
    const third = await createRunThroughHttp(harness.baseUrl, topicB.id, "claude");
    await harness.orchestration.start(third.id);
    await waitForRun(
      harness.orchestration,
      third.id,
      (candidate) => candidate.status === "completed",
    );

    assert.equal(agent.invocations.length, 3);
    assert.equal(agent.invocations[0]?.sessionId, undefined);
    assert.equal(agent.invocations[1]?.sessionId, "session_1");
    assert.equal(agent.invocations[2]?.sessionId, undefined);
    assert.notEqual(
      agent.invocations[0]?.runtimeBindingId,
      agent.invocations[2]?.runtimeBindingId,
    );
  } finally {
    await harness.close();
  }
});

test("两个议题返回相同外部 session 时第二次原子提交失败并清除新绑定 session", async () => {
  const agent = new FakeAgent("claude", async (_input, _options, callNumber) => ({
    content: `第 ${String(callNumber)} 个议题的公开回复`,
    sessionId: "session_collision",
  }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
  }]);
  try {
    assert(harness.orchestration);
    const topicA = harness.database.createTopic({
      title: "session 所有权 A",
      question: "第一个议题能否独占外部 session？",
      constraints: [],
      createdByAlias: "human",
    });
    const first = await createRunThroughHttp(harness.baseUrl, topicA.id, "claude");
    await harness.orchestration.start(first.id);
    await waitForRun(
      harness.orchestration,
      first.id,
      (candidate) => candidate.status === "completed",
    );

    const topicB = harness.database.createTopic({
      title: "session 所有权 B",
      question: "第二个议题是否会错误恢复同一外部 session？",
      constraints: [],
      createdByAlias: "human",
    });
    const second = await createRunThroughHttp(harness.baseUrl, topicB.id, "claude");
    await harness.orchestration.start(second.id);
    const failed = await waitForRun(
      harness.orchestration,
      second.id,
      (candidate) => candidate.status === "failed",
    );

    assert.equal(failed.failure?.code, "store_failed");
    assert.equal(agent.invocations.length, 2);
    const firstBindings = await harness.orchestration.listRuntimeBindings(topicA.id, true);
    const secondBindings = await harness.orchestration.listRuntimeBindings(topicB.id, true);
    assert.equal(firstBindings.length, 1);
    assert.equal(firstBindings[0]?.sessionId, "session_collision");
    assert.equal(secondBindings.length, 1);
    assert.equal(secondBindings[0]?.status, "interrupted");
    assert.equal(secondBindings[0]?.sessionId, undefined);
    assert.equal(harness.database.getTopicDetail(topicB.id, 20).messageTotal, 0);
  } finally {
    await harness.close();
  }
});

test("不可用 Agent 在 capabilities 标记 false 且 create 严格拒绝", async () => {
  const agent = new FakeAgent("offline", async () => ({ content: "不应调用" }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
    label: "Offline Agent",
    checkAvailability: async () => false,
  }]);
  try {
    const response = await fetch(`${harness.baseUrl}/api/v1/orchestration/capabilities`);
    const envelope = await readEnvelope<{
      adapters: Array<{ available: boolean; limitation?: string }>;
    }>(response);
    assert.equal(envelope.data?.adapters[0]?.available, false);
    assert.equal(envelope.data?.adapters[0]?.limitation, "本地 Agent 自动调用当前不可用。");
    const topic = harness.database.createTopic({
      title: "不可用适配器",
      question: "是否应该创建必然失败的运行？",
      constraints: [],
      createdByAlias: "human",
    });
    const rejected = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/runs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        plan: [{ adapterId: "offline", messageKind: "proposal", instruction: "不要执行" }],
      }),
    });
    assert.equal(rejected.status, 400);
    assert.equal((await harness.orchestration?.listRuns(topic.id, 20, 0))?.total, 0);
  } finally {
    await harness.close();
  }
});

test("不可用 Agent 优先展示注册时提供的可执行 limitation 提示", async () => {
  const agent = new FakeAgent("codex", async () => ({ content: "不应调用" }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "codex",
    label: "Codex CLI",
    limitationWhenUnavailable: "请安装 codex 并运行 codex login 后重试。",
    checkAvailability: async () => false,
  }]);
  try {
    const response = await fetch(`${harness.baseUrl}/api/v1/orchestration/capabilities`);
    const envelope = await readEnvelope<{
      adapters: Array<{ available: boolean; limitation?: string }>;
    }>(response);
    assert.equal(envelope.data?.adapters[0]?.available, false);
    assert.equal(
      envelope.data?.adapters[0]?.limitation,
      "请安装 codex 并运行 codex login 后重试。",
    );
  } finally {
    await harness.close();
  }
});

test("CLI 登录后无需重启服务：createRun 强制复检并让缓存立即更新", async () => {
  let cliLoggedIn = false;
  let checkCount = 0;
  const agent = new FakeAgent("claude", async () => ({ content: "登录后的公开回复。" }));
  const harness = await startHttpHarness({}, [{
    adapter: agent,
    actorAlias: "claude",
    label: "Claude Code",
    checkAvailability: async () => {
      checkCount += 1;
      return cliLoggedIn;
    },
  }]);
  try {
    // 启动时检测一次：不可用
    assert.equal(checkCount, 1);
    const stale = await readEnvelope<{
      adapters: Array<{ available: boolean }>;
    }>(await fetch(`${harness.baseUrl}/api/v1/orchestration/capabilities`));
    assert.equal(stale.data?.adapters[0]?.available, false);
    // TTL 内 capabilities 走缓存，不重复拉起 CLI 检测
    assert.equal(checkCount, 1);

    // 模拟用户完成 CLI 登录
    cliLoggedIn = true;

    // 点名不可用适配器创建 run：强制复检后放行，而不是被旧缓存拦截
    const topic = harness.database.createTopic({
      title: "登录后直召",
      question: "登录后是否需要重启服务？",
      constraints: [],
      createdByAlias: "human",
    });
    const created = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/runs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        plan: [{ adapterId: "claude", messageKind: "note", instruction: "确认已接入" }],
      }),
    });
    assert.equal(created.status, 201);
    assert.equal(checkCount, 2);

    // 强制复检的结果写回缓存：capabilities 立即反映可用，且无额外检测
    const fresh = await readEnvelope<{
      adapters: Array<{ available: boolean; limitation?: string }>;
    }>(await fetch(`${harness.baseUrl}/api/v1/orchestration/capabilities`));
    assert.equal(fresh.data?.adapters[0]?.available, true);
    assert.equal(fresh.data?.adapters[0]?.limitation, undefined);
    assert.equal(checkCount, 2);
  } finally {
    await harness.close();
  }
});

test("产品服务将配置的消息上限传入 Agent 上下文 Store", async () => {
  const agent = new FakeAgent("fake", async () => ({ content: "只使用有界上下文。" }));
  const harness = await startHttpHarness(
    { defaultMessageLimit: 2 },
    [{ adapter: agent, actorAlias: "claude" }],
  );
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "Agent 上下文上限",
      question: "产品服务是否转发存储限制？",
      constraints: [],
      createdByAlias: "human",
    });
    for (let index = 1; index <= 5; index += 1) {
      harness.database.createMessage({
        topicId: topic.id,
        actorAlias: "human",
        kind: "note",
        content: `历史消息 ${String(index)}`,
      });
    }
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    const started = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    assert.equal(started.status, 202);
    await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "completed",
    );
    const boundedMessages = agent.invocations[0]?.context.messages ?? [];
    assert.equal(boundedMessages.filter(message => !message.memoryExcerpt).length, 2);
    assert.ok(boundedMessages.every((message) => message.content.startsWith("历史消息 ")));
  } finally {
    await harness.close();
  }
});

test("cancel 立即中止活动调用且迟到结果不能写入", async () => {
  const started = deferred<void>();
  const aborted = deferred<void>();
  const late = deferred<AgentResult>();
  const agent = new FakeAgent("fake", async (_input, { signal }) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    return await late.promise;
  });
  const harness = await startHttpHarness({}, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "取消迟到回复",
      question: "取消后是否还能落消息？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    const start = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    assert.equal(start.status, 202);
    await started.promise;
    const cancel = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/cancel`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    assert.equal(cancel.status, 200);
    assert.equal((await readEnvelope<OrchestrationRun>(cancel)).data?.status, "cancelled");
    await aborted.promise;
    late.resolve({ content: "这个迟到结果不得写入。" });
    await harness.orchestration.manager.waitForIdle();
    assert.equal((await harness.orchestration.getRun(run.id)).status, "cancelled");
    assert.equal(harness.database.getTopicDetail(topic.id, 20).messageTotal, 0);
  } finally {
    await harness.close();
  }
});

test("另一服务实例取消会失效 lease，并在一个心跳内中止当前持有者", async () => {
  const started = deferred<void>();
  const aborted = deferred<void>();
  const holderAgent = new FakeAgent("fake", async (_input, { signal }) => {
    return await new Promise<AgentResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted.resolve();
        reject(signal.reason);
      }, { once: true });
      started.resolve();
    });
  });
  const harness = await startHttpHarness({
    orchestrationLeaseTtlMs: 120,
    orchestrationLeaseRenewMs: 20,
    orchestrationSweepIntervalMs: 1_000,
  }, [{ adapter: holderAgent, actorAlias: "claude" }]);
  let canceller: CouncilOrchestrationService | undefined;
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "跨实例取消",
      question: "远端控制面能否中止当前 CLI？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    await started.promise;
    canceller = new CouncilOrchestrationService(harness.config, [{
      adapter: new FakeAgent("fake", async () => ({ content: "不应由取消者调用" })),
      actorAlias: "claude",
    }]);
    const cancelled = await canceller.cancel(run.id);
    assert.equal(cancelled.status, "cancelled");
    await Promise.race([
      aborted.promise,
      delay(500).then(() => {
        throw new Error("持有者没有在 lease 心跳内收到中止信号。");
      }),
    ]);
    await harness.orchestration.manager.waitForIdle();
    assert.equal((await harness.orchestration.getRun(run.id)).status, "cancelled");
    assert.equal(harness.database.getTopicDetail(topic.id, 20).messageTotal, 0);
  } finally {
    await canceller?.shutdown();
    canceller?.close();
    await harness.close();
  }
});

test("approval 首次 202、重放 200/applied=false，且重放可补调度 running", async () => {
  const agent = new FakeAgent("fake", async () => ({ content: "等待完成确认的回复。" }));
  const harness = await startHttpHarness(
    { orchestrationConfirmCompletion: false, orchestrationSweepIntervalMs: 1_000 },
    [{ adapter: agent, actorAlias: "claude" }],
  );
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "批准幂等",
      question: "批准重放是否跨门？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id, "fake", true);
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    const waiting = await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "waiting_user",
    );
    const approval = {
      expectedGateId: waiting.pendingGateId,
      expectedVersion: waiting.version,
      approvalId: "approval_http_replay",
    };
    const forged = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/approvals`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ ...approval, approvedByActorId: "claude" }),
    });
    assert.equal(forged.status, 400);

    const first = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/approvals`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify(approval),
    });
    assert.equal(first.status, 202);
    const firstResult = await readEnvelope<{ run: OrchestrationRun; applied: boolean }>(first);
    assert.equal(firstResult.data?.applied, true);
    const replay = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/approvals`, {
      method: "POST", headers: JSON_HEADERS, body: JSON.stringify(approval),
    });
    assert.equal(replay.status, 200);
    assert.equal(
      (await readEnvelope<{ run: OrchestrationRun; applied: boolean }>(replay)).data?.applied,
      false,
    );
    await waitForRun(harness.orchestration, run.id, (candidate) => candidate.status === "completed");

    const replayTopic = harness.database.createTopic({
      title: "重放补调度",
      question: "外部批准提交后重放能否补回后台调度？",
      constraints: [],
      createdByAlias: "human",
    });
    const replayRun = await createRunThroughHttp(
      harness.baseUrl,
      replayTopic.id,
      "fake",
      true,
    );
    await fetch(`${harness.baseUrl}/api/v1/runs/${replayRun.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    const replayWaiting = await waitForRun(
      harness.orchestration,
      replayRun.id,
      (candidate) => candidate.status === "waiting_user",
    );
    const externallyApplied = {
      runId: replayRun.id,
      expectedGateId: replayWaiting.pendingGateId ?? "",
      expectedVersion: replayWaiting.version,
      approvalId: "approval_external_then_replay",
      approvedByActorId: "human" as const,
    };
    const externalStore = new SQLiteCouncilStore(harness.databasePath, 5_000);
    try {
      assert.equal((await externalStore.approveGate(externallyApplied)).applied, true);
    } finally {
      externalStore.close();
    }
    const replayResponse = await fetch(
      `${harness.baseUrl}/api/v1/runs/${replayRun.id}/approvals`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          expectedGateId: externallyApplied.expectedGateId,
          expectedVersion: externallyApplied.expectedVersion,
          approvalId: externallyApplied.approvalId,
        }),
      },
    );
    assert.equal(replayResponse.status, 200);
    assert.equal(
      (await readEnvelope<{ run: OrchestrationRun; applied: boolean }>(replayResponse)).data?.applied,
      false,
    );
    await waitForRun(
      harness.orchestration,
      replayRun.id,
      (candidate) => candidate.status === "completed",
    );
  } finally {
    await harness.close();
  }
});

test("recover 路由只恢复 failed 并异步完成，非法恢复返回 409", async () => {
  const agent = new FakeAgent("fake", async (_input, _options, callNumber) => {
    if (callNumber === 1) {
      throw new AgentInvocationError("测试失败。", false);
    }
    return { content: "恢复后的公开回复。" };
  });
  const harness = await startHttpHarness({}, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "显式恢复",
      question: "失败后能否受预算恢复？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    await waitForRun(harness.orchestration, run.id, (candidate) => candidate.status === "failed");
    const recover = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/recover`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    assert.equal(recover.status, 202);
    assert.equal((await readEnvelope<OrchestrationRun>(recover)).data?.status, "running");
    await waitForRun(harness.orchestration, run.id, (candidate) => candidate.status === "completed");
    const illegal = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/recover`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    assert.equal(illegal.status, 409);
  } finally {
    await harness.close();
  }
});

test("createRun 与配置修改共享互斥边界，停用 Agent 后失败 Run 恢复返回 409", async () => {
  let dynamicAgent: AgentDefinition | undefined;
  const harness = await startHttpHarness({}, undefined, async (config) => {
    const router = new ModelRouterService(
      new ModelRouterStore(config.databasePath, config.sqliteBusyTimeoutMs),
      new MemorySecretStore(),
    );
    const provider = await router.createProvider({
      templateId: "deepseek",
      slug: "deepseek",
      displayName: "DeepSeek",
      baseUrl: "https://api.example.com/v1",
      apiKey: "test-key",
      active: true,
    });
    dynamicAgent = router.createAgent({
      providerId: provider.id,
      slug: "deepseek-reviewer",
      displayName: "DeepSeek Reviewer",
      model: "fixture-model",
      mentionAlias: "deepseek",
      enabled: true,
    });
    return new CouncilOrchestrationService(
      config,
      [],
      router,
      undefined,
      (agent) => ({
        adapter: new FakeAgent(agent.id, async () => {
          throw new AgentInvocationError("测试动态 Agent 失败。", false);
        }),
        checkAvailability: async () => true,
      }),
    );
  });
  try {
    assert(harness.orchestration);
    assert(dynamicAgent);
    for (let read = 0; read < 2; read += 1) {
      const capabilities = await harness.orchestration.capabilitiesFresh() as {
        adapters: Array<{ id: string; available: boolean }>;
      };
      assert.equal(
        capabilities.adapters.find((adapter) => adapter.id === dynamicAgent?.id)?.available,
        true,
      );
    }
    const barrierTopic = harness.database.createTopic({
      title: "配置互斥",
      question: "创建运行和停用是否可能穿透？",
      constraints: [],
      createdByAlias: "human",
    });
    const [createdResult, updateResult] = await Promise.allSettled([
      harness.orchestration.createRun(barrierTopic.id, [{
        adapterId: dynamicAgent.id,
        messageKind: "proposal",
        instruction: "验证配置屏障。",
      }]),
      harness.orchestration.updateAgent(dynamicAgent.id, {
        displayName: dynamicAgent.displayName,
        model: dynamicAgent.model,
        mentionAlias: dynamicAgent.mentionAlias,
        enabled: false,
      }),
    ]);
    assert.equal(createdResult.status, "fulfilled");
    assert.equal(updateResult.status, "rejected");
    assert.match(
      updateResult.status === "rejected" && updateResult.reason instanceof Error
        ? updateResult.reason.message
        : "",
      /活动 Run/u,
    );
    if (createdResult.status !== "fulfilled") {
      throw new Error("createRun 应先在共享互斥边界内完成。");
    }
    await harness.orchestration.cancel(createdResult.value.id);

    const failedTopic = harness.database.createTopic({
      title: "停用恢复",
      question: "停用后的失败运行能否恢复？",
      constraints: [],
      createdByAlias: "human",
    });
    const failedRun = await harness.orchestration.createRun(failedTopic.id, [{
      adapterId: dynamicAgent.id,
      messageKind: "proposal",
      instruction: "制造可观察失败。",
    }]);
    await harness.orchestration.start(failedRun.id);
    await waitForRun(
      harness.orchestration,
      failedRun.id,
      (candidate) => candidate.status === "failed",
    );
    await harness.orchestration.updateAgent(dynamicAgent.id, {
      displayName: dynamicAgent.displayName,
      model: dynamicAgent.model,
      mentionAlias: dynamicAgent.mentionAlias,
      enabled: false,
    });
    const recover = await fetch(
      `${harness.baseUrl}/api/v1/runs/${failedRun.id}/actions/recover`,
      { method: "POST", headers: JSON_HEADERS, body: "{}" },
    );
    assert.equal(recover.status, 409);
    assert.match((await readEnvelope(recover)).message, /已停用或删除/u);
  } finally {
    await harness.close();
  }
});

test("Model Router DTO 拒绝 credentialRef，未知设置异常只返回通用 500", async () => {
  const agent = new FakeAgent("fake", async () => ({ content: "不执行" }));
  const harness = await startHttpHarness({}, [{ adapter: agent, actorAlias: "claude" }]);
  const validBody = {
    templateId: "openai",
    slug: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.example.com/v1",
    apiKey: "test-key",
    active: true,
  };
  try {
    assert(harness.orchestration);
    const forged = await fetch(`${harness.baseUrl}/api/v1/settings/providers`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        ...validBody,
        credentialRef: "forged-keychain-reference",
      }),
    });
    assert.equal(forged.status, 400);

    Object.defineProperty(harness.orchestration, "createProvider", {
      configurable: true,
      value: async () => {
        throw new Error("sensitive internal settings failure");
      },
    });
    const failed = await fetch(`${harness.baseUrl}/api/v1/settings/providers`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(validBody),
    });
    assert.equal(failed.status, 500);
    const envelope = await readEnvelope(failed);
    assert.equal(envelope.message, "服务器内部错误。");
    assert.doesNotMatch(JSON.stringify(envelope), /sensitive internal settings failure/u);
  } finally {
    await harness.close();
  }
});

test("Model Router REST 拒绝修改或删除 Claude/Codex 系统身份", async () => {
  const harness = await startHttpHarness({}, undefined, async (config) => {
    const router = new ModelRouterService(
      new ModelRouterStore(config.databasePath, config.sqliteBusyTimeoutMs),
      new MemorySecretStore(),
    );
    return new CouncilOrchestrationService(
      config,
      [],
      router,
      undefined,
      (agent) => ({
        adapter: new FakeAgent(agent.id, async () => ({ content: "不执行" })),
        checkAvailability: async () => true,
      }),
    );
  });
  try {
    const snapshotResponse = await fetch(
      `${harness.baseUrl}/api/v1/settings/model-router`,
    );
    const snapshot = await readEnvelope<{
      agents: AgentDefinition[];
    }>(snapshotResponse);
    assert.equal(snapshotResponse.status, 200);
    assert(snapshot.data);
    for (const expected of [
      { actorId: "claude", displayName: "Claude", mentionAlias: "claude" },
      { actorId: "codex", displayName: "Codex", mentionAlias: "codex" },
    ]) {
      const systemAgent: AgentDefinition | undefined = snapshot.data.agents.find(
        (candidate) => candidate.actorId === expected.actorId,
      );
      assert(systemAgent);
      const renamed = await fetch(
        `${harness.baseUrl}/api/v1/settings/agents/${systemAgent.id}`,
        {
          method: "PUT",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            displayName: `${expected.displayName} Custom`,
            model: systemAgent.model,
            mentionAlias: expected.mentionAlias,
            enabled: systemAgent.enabled,
          }),
        },
      );
      assert.equal(renamed.status, 200);

      const realiased = await fetch(
        `${harness.baseUrl}/api/v1/settings/agents/${systemAgent.id}`,
        {
          method: "PUT",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            displayName: expected.displayName,
            model: systemAgent.model,
            mentionAlias: `${expected.mentionAlias}-custom`,
            enabled: systemAgent.enabled,
          }),
        },
      );
      assert.equal(realiased.status, 400);
      assert.match((await readEnvelope(realiased)).message, /@alias 不能修改/u);

      const removed = await fetch(
        `${harness.baseUrl}/api/v1/settings/agents/${systemAgent.id}`,
        { method: "DELETE" },
      );
      assert.equal(removed.status, 409);
      assert.match((await readEnvelope(removed)).message, /系统 Agent 不能删除/u);
    }
  } finally {
    await harness.close();
  }
});

test("损坏运行快照只返回通用 500，不泄露 codec 或 SQLite 细节", async () => {
  const agent = new FakeAgent("fake", async () => ({ content: "不应执行" }));
  const harness = await startHttpHarness({}, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    const topic = harness.database.createTopic({
      title: "损坏快照",
      question: "HTTP 是否泄露内部结构？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    const raw = new DatabaseSync(harness.databasePath);
    try {
      raw.prepare("UPDATE orchestration_runs SET snapshot_json = ? WHERE id = ?")
        .run("{broken", run.id);
    } finally {
      raw.close();
    }

    const response = await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}`);
    assert.equal(response.status, 500);
    const envelope = await readEnvelope(response);
    assert.equal(envelope.message, "服务器内部错误。");
    assert.doesNotMatch(JSON.stringify(envelope), /snapshot|json|sqlite|codec|broken/i);
  } finally {
    await harness.close();
  }
});

test("启动恢复按 active status 完整分页：忽略大量终态、恢复 running、中断 waiting_agent、保留 waiting_user", async () => {
  const harness = await startHttpHarness({ orchestrationRunPageLimit: 1 });
  let service: CouncilOrchestrationService | undefined;
  try {
    const oldTopic = harness.database.createTopic({
      title: "旧议题",
      question: "大量终态后活动运行会被漏掉吗？",
      constraints: [],
      createdByAlias: "human",
    });
    const interruptedTopic = harness.database.createTopic({
      title: "中断议题", question: "未知 Agent 结果如何处理？", constraints: [], createdByAlias: "human",
    });
    const waitingTopic = harness.database.createTopic({
      title: "用户确认", question: "等待用户时是否自动推进？", constraints: [], createdByAlias: "human",
    });
    const store = new SQLiteCouncilStore(harness.databasePath, 5_000);
    let running: OrchestrationRun;
    let interrupted: OrchestrationRun;
    let waitingUser: OrchestrationRun;
    try {
      for (let index = 0; index < 25; index += 1) {
        const terminal = await store.createRun(await createStoreInput(store, oldTopic.id));
        await store.cancelRun(terminal.id);
      }
      const idle = await store.createRun(await createStoreInput(store, oldTopic.id));
      running = await store.replaceRun({ ...idle, status: "running" }, idle.version);
      const idleInterrupted = await store.createRun(
        await createStoreInput(store, interruptedTopic.id),
      );
      const activeInterrupted = await store.replaceRun(
        { ...idleInterrupted, status: "running" },
        idleInterrupted.version,
      );
      interrupted = await store.replaceRun({
        ...activeInterrupted,
        status: "waiting_agent",
        activeAgentId: "fake",
        currentAttempt: 1,
      }, activeInterrupted.version);
      const idleWaiting = await store.createRun(
        await createStoreInput(store, waitingTopic.id, [1]),
      );
      waitingUser = await store.replaceRun({
        ...idleWaiting,
        status: "waiting_user",
        pendingGateId: "before_round:1",
      }, idleWaiting.version);
    } finally {
      store.close();
    }
    const agent = new FakeAgent("fake", async () => ({ content: "启动恢复回复。" }));
    service = new CouncilOrchestrationService(harness.config, [
      { adapter: agent, actorAlias: "claude" },
    ]);
    await service.initialize();
    await service.manager.waitForIdle();
    assert.equal((await service.getRun(running.id)).status, "completed");
    const failed = await service.getRun(interrupted.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failure?.code, "execution_interrupted");
    assert.equal((await service.getRun(waitingUser.id)).status, "waiting_user");
    assert.deepEqual(agent.invocations.map((item) => item.runId), [running.id]);
  } finally {
    await service?.shutdown();
    service?.close();
    await harness.close();
  }
});

test("旧有效 lease 到期后 sweeper 无需二次重启即可接管 running 与 waiting_agent", async () => {
  const harness = await startHttpHarness({
    orchestrationLeaseTtlMs: 100,
    orchestrationLeaseRenewMs: 30,
    orchestrationSweepIntervalMs: 20,
  });
  let service: CouncilOrchestrationService | undefined;
  try {
    const runningTopic = harness.database.createTopic({
      title: "旧 running lease", question: "TTL 后是否接管？", constraints: [], createdByAlias: "human",
    });
    const waitingTopic = harness.database.createTopic({
      title: "旧 waiting lease", question: "TTL 后是否中断？", constraints: [], createdByAlias: "human",
    });
    const store = new SQLiteCouncilStore(harness.databasePath, 5_000);
    let running: OrchestrationRun;
    let waiting: OrchestrationRun;
    try {
      const first = await store.createRun(await createStoreInput(store, runningTopic.id));
      running = await store.replaceRun({ ...first, status: "running" }, first.version);
      await store.claimRunLease({ runId: running.id, ownerId: "old-owner-a", ttlMs: 100 });
      const second = await store.createRun(await createStoreInput(store, waitingTopic.id));
      const secondRunning = await store.replaceRun({ ...second, status: "running" }, second.version);
      waiting = await store.replaceRun({
        ...secondRunning,
        status: "waiting_agent",
        activeAgentId: "fake",
        currentAttempt: 1,
      }, secondRunning.version);
      await store.claimRunLease({ runId: waiting.id, ownerId: "old-owner-b", ttlMs: 100 });
    } finally {
      store.close();
    }
    const agent = new FakeAgent("fake", async () => ({ content: "TTL 接管后的回复。" }));
    service = new CouncilOrchestrationService(harness.config, [
      { adapter: agent, actorAlias: "claude" },
    ]);
    await service.initialize();
    await waitForRun(service, running.id, (candidate) => candidate.status === "completed", 2_000);
    const failed = await waitForRun(service, waiting.id, (candidate) => candidate.status === "failed", 2_000);
    assert.equal(failed.failure?.code, "execution_interrupted");
  } finally {
    await service?.shutdown();
    service?.close();
    await harness.close();
  }
});

test("扫描上限明确阻止启动，shutdown 清理 sweeper", async () => {
  const harness = await startHttpHarness({
    orchestrationStartupScanLimit: 1,
    orchestrationSweepIntervalMs: 20,
  });
  let service: CouncilOrchestrationService | undefined;
  try {
    const topics = [0, 1].map((index) => harness.database.createTopic({
      title: `上限议题 ${String(index)}`,
      question: "是否明确失败？",
      constraints: [],
      createdByAlias: "human",
    }));
    const store = new SQLiteCouncilStore(harness.databasePath, 5_000);
    try {
      for (const topic of topics) {
        const idle = await store.createRun(await createStoreInput(store, topic.id));
        await store.replaceRun({ ...idle, status: "running" }, idle.version);
      }
    } finally {
      store.close();
    }
    service = new CouncilOrchestrationService(harness.config, [
      { adapter: new FakeAgent("fake", async () => ({ content: "不应执行" })), actorAlias: "claude" },
    ]);
    await assert.rejects(service.initialize(), /超过配置上限/);
    await service.shutdown();
    await delay(60);
    const check = new SQLiteCouncilStore(harness.databasePath, 5_000);
    try {
      for (const topic of topics) {
        const page = await check.listRunsForTopic({ topicId: topic.id, limit: 10, offset: 0 });
        assert.equal(page.runs[0]?.status, "running");
      }
    } finally {
      check.close();
    }
  } finally {
    service?.close();
    await harness.close();
  }
});

test("续租丢失留下的 waiting_agent 由同一进程 sweeper 收敛为中断失败", async () => {
  const started = deferred<void>();
  const agent = new FakeAgent("fake", async (_input, { signal }) => {
    started.resolve();
    return await new Promise<AgentResult>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const harness = await startHttpHarness({
    orchestrationLeaseTtlMs: 120,
    orchestrationLeaseRenewMs: 20,
    orchestrationSweepIntervalMs: 20,
  }, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "续租丢失", question: "同一进程能否自愈？", constraints: [], createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    await started.promise;
    const raw = new SQLiteCouncilStore(harness.databasePath, 5_000);
    try {
      const page = await raw.listRestartCandidates({ limit: 10, offset: 0 });
      assert.equal(page.runs.some((item) => item.id === run.id), true);
    } finally {
      raw.close();
    }
    const direct = new DatabaseSync(harness.databasePath);
    direct.prepare("DELETE FROM orchestration_run_leases WHERE run_id = ?").run(run.id);
    direct.close();
    const failed = await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "failed",
      2_000,
    );
    assert.equal(failed.failure?.code, "execution_interrupted");
  } finally {
    await harness.close();
  }
});

test("shutdown 等待取消清理但受总预算限制，永不 settle 的 Adapter 不再写 Store", async () => {
  const started = deferred<void>();
  let observedAbort = false;
  const agent = new FakeAgent("fake", async (_input, { signal }) => {
    signal.addEventListener("abort", () => {
      observedAbort = true;
    }, { once: true });
    started.resolve();
    return await new Promise<AgentResult>(() => undefined);
  });
  const harness = await startHttpHarness({
    orchestrationAgentCleanupTimeoutMs: 30,
    orchestrationShutdownTimeoutMs: 50,
    runtimeBindingIdleTimeoutMs: 1_800_000,
    orchestrationSweepIntervalMs: 20,
  }, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "关闭清理屏障",
      question: "永不退出的 Adapter 会否拖死关闭？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    await started.promise;
    const before = Date.now();
    await harness.orchestration.shutdown();
    assert.ok(Date.now() - before < 200);
    assert.equal(observedAbort, true);
    await delay(60);
    assert.equal((await harness.orchestration.getRun(run.id)).status, "waiting_agent");
    assert.equal(harness.database.getTopicDetail(topic.id, 20).messageTotal, 0);
  } finally {
    await harness.close();
  }
});

test("长调用跨越 RuntimeBinding TTL 且瞬时续租失败时仍能提交", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  const agent = new FakeAgent("fake", async () => {
    started.resolve();
    // 模拟一次长思考：调用期间必须真正跨过初始 RuntimeBinding TTL。
    await release.promise;
    return { content: "长思考后的公开结论。" } satisfies AgentResult;
  });
  const harness = await startHttpHarness({
    orchestrationLeaseTtlMs: 400,
    orchestrationLeaseRenewMs: 20,
    orchestrationSweepIntervalMs: 20,
  }, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "瞬时续租失败",
      question: "一次瞬时故障会不会杀死健康调用？",
      constraints: [],
      createdByAlias: "human",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id);
    const orchestrator = harness.orchestration.orchestrator;
    const original = orchestrator.renewRunLease.bind(orchestrator);
    let injected = 0;
    // 前两拍续约抛瞬时故障（既不是 LeaseLost 也不是 LeaseConflict）。
    orchestrator.renewRunLease = async (input) => {
      if (injected < 2) {
        injected += 1;
        throw new Error("database is locked");
      }
      return await original(input);
    };
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST", headers: JSON_HEADERS, body: "{}",
    });
    await started.promise;
    await new Promise((resolve) => setTimeout(resolve, 650));
    orchestrator.renewRunLease = original;
    release.resolve();

    const settled = await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(injected, 2);
    assert.equal(settled.status, "completed");
    assert.equal(settled.failure, undefined);
    assert.equal(harness.database.getTopicDetail(topic.id, 20).messageTotal, 1);
    const [binding] = await harness.orchestration.listRuntimeBindings(topic.id, true);
    assert.equal(binding?.status, "idle");
  } finally {
    release.resolve();
    await harness.close();
  }
});

test("Agent 正在执行当前轮次或刚抢到会话租约时拒绝手动压缩，不中断活动回复也不推进压缩游标", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  let currentHandler: (input: AgentInvocation, options: AgentInvocationOptions) => Promise<AgentResult> =
    async (_input, options) => {
      started.resolve();
      await Promise.race([
        release.promise,
        new Promise<void>((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        }),
      ]);
      return { content: "正常完成的回复" };
    };
  const agent = new FakeAgent("claude", (input, options) => currentHandler(input, options));
  const harness = await startHttpHarness({}, [{ adapter: agent, actorAlias: "claude" }]);
  try {
    assert(harness.orchestration);
    const topic = harness.database.createTopic({
      title: "活动压缩互斥",
      question: "活动轮次期间点击立即压缩是否会被安全拦截？",
      constraints: [],
      createdByAlias: "human",
    });
    harness.database.createMessage({
      topicId: topic.id,
      actorAlias: "human",
      kind: "note",
      content: "第一条上下文消息",
    });
    const run = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
    await fetch(`${harness.baseUrl}/api/v1/runs/${run.id}/actions/start`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    await started.promise;

    const compactWhileBusy = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(compactWhileBusy.status, 409);

    release.resolve();
    const settled = await waitForRun(
      harness.orchestration,
      run.id,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(settled.status, "completed");

    const compactWhenIdle = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(compactWhenIdle.status, 200);
    const closedBindings = await harness.orchestration.listRuntimeBindings(topic.id, true);
    assert.equal(closedBindings[0]?.status, "closed");

    // 竞态验证 1：binding 仍显示 idle，但并发调用者刚获取了未过期 runtime_binding_leases 尚未切态，
    // 单事务 CAS 必须拒绝关闭（409），且保留该有效租约不被删除。
    const warmup = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
    await fetch(`${harness.baseUrl}/api/v1/runs/${warmup.id}/actions/start`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    await waitForRun(harness.orchestration, warmup.id, (candidate) => candidate.status === "completed", 3_000);

    const idleBindings = await harness.orchestration.listRuntimeBindings(topic.id, false);
    const idleBinding = idleBindings.find((item) => item.agentId === "claude");
    assert(idleBinding);
    assert.equal(idleBinding.status, "idle");
    const directStore = new SQLiteCouncilStore(harness.config.databasePath, 5_000);
    try {
      const heldLease = await directStore.claimRuntimeBindingLease({
        bindingId: idleBinding.id,
        ownerId: "concurrent-runner",
        processInstanceId: "concurrent-process",
        ttlMs: 30_000,
      });
      const compactDuringLeaseClaim = await fetch(
        `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
        {
          method: "PUT",
          headers: JSON_HEADERS,
          body: JSON.stringify({ compact: true }),
        },
      );
      assert.equal(compactDuringLeaseClaim.status, 409);
      assert.equal(await directStore.releaseRuntimeBindingLease(heldLease), true, "有效租约不得被压缩请求误删");
    } finally {
      directStore.close();
    }

    // 竞态验证 2：并发启动新 Run 与手动压缩，压缩返回 409 且绝不向活动调用发送 abort。
    const secondStarted = deferred<void>();
    const secondRelease = deferred<void>();
    let secondAborted = false;
    currentHandler = async (_input, options) => {
      secondStarted.resolve();
      options.signal.addEventListener("abort", () => {
        secondAborted = true;
      }, { once: true });
      await secondRelease.promise;
      return { content: "并发启动后仍完整完成的回复" };
    };
    const raceRun = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
    const startPromise = fetch(`${harness.baseUrl}/api/v1/runs/${raceRun.id}/actions/start`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{}",
    });
    await secondStarted.promise;
    const raceCompact = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(raceCompact.status, 409);
    assert.equal(secondAborted, false, "手动压缩冲突时不得向活动调用发送 abort");
    secondRelease.resolve();
    await startPromise;
    const raceSettled = await waitForRun(
      harness.orchestration,
      raceRun.id,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(raceSettled.status, "completed");

    // 竞态验证 3a：已创建但尚未 start 的 idle Run 已冻结 runtimeBindingId，压缩必须返回 409，保证该 idle Run 随后正常完成。
    const prebuiltIdleRun = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
    const compactWhileIdleRunPending = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(compactWhileIdleRunPending.status, 409);
    currentHandler = async () => ({ content: "预建 idle Run 正常完成", sessionId: "session_before_compact" });
    await harness.orchestration.start(prebuiltIdleRun.id);
    const prebuiltSettled = await waitForRun(
      harness.orchestration,
      prebuiltIdleRun.id,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(prebuiltSettled.status, "completed");

    // 竞态验证 3b：关闭会话与推进压缩游标处于同一事务；即使适配器 closeBinding 回调期间立即新建并启动下一轮 Run，
    // 新回合拿到的已是全新 RuntimeBinding（无旧 sessionId）且已读到同事务提交的压缩记忆。
    harness.database.createMessage({
      topicId: topic.id,
      actorAlias: "human",
      kind: "brief",
      content: "COMPACT_ATOMIC_MARKER_" + "X".repeat(600),
    });
    let invocationDuringCloseSawCompaction = false;
    let invocationDuringCloseSessionId: string | undefined;
    currentHandler = async (input) => {
      invocationDuringCloseSawCompaction = Boolean(input.context.compaction)
        || input.context.messages.some((m) => Boolean(m.memoryExcerpt));
      invocationDuringCloseSessionId = input.sessionId;
      return { content: "压缩事务提交后立即启动的新回复" };
    };
    let interleavedRunId: string | undefined;
    (agent as AgentAdapter).closeBinding = async () => {
      if (!interleavedRunId) {
        const created = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
        interleavedRunId = created.id;
        await harness.orchestration!.start(created.id);
      }
    };
    const atomicCompact = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(atomicCompact.status, 200);
    assert(interleavedRunId);
    const postCompactSettled = await waitForRun(
      harness.orchestration,
      interleavedRunId,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(postCompactSettled.status, "completed");
    assert.equal(invocationDuringCloseSessionId, undefined, "已关闭的旧绑定不得再把旧 sessionId 传给新回合");
    assert.equal(invocationDuringCloseSawCompaction, true, "closeBinding 期间启动的新 Run 必须已读到同事务提交的压缩结果");
    delete (agent as AgentAdapter).closeBinding;

    // 竞态验证 3c：精确复现“独立 ensureRuntimeBinding 返回后、Run 插入前触发 HTTP compact”窗口。
    // 1) 旧调用方若持过期 runtimeBindingId 直接写库，createRun 在同一 BEGIN IMMEDIATE 内复验并拒绝，绝不落库坏 idle Run；
    // 2) HTTP /runs 走单事务 ensureRuntimeBindings + Run 插入，即使刚发生过 compact 也原子重开新绑定、落库有效 idle Run，
    //    随后再次 compact 立即看到该新 idle Run 返回 409，启动后回复完整落库不丢失。
    const interleavedStore = new SQLiteCouncilStore(harness.config.databasePath, 5_000);
    try {
      const bindingRevision = harness.orchestration.listRuntimeBindings(topic.id, false);
      const currentOpen = (await bindingRevision).find((item) => item.agentId === "claude");
      assert(currentOpen);
      assert.equal(currentOpen.status, "idle");
      const ensuredBeforeCompact = await interleavedStore.ensureRuntimeBinding({
        topicId: topic.id,
        agentId: currentOpen.agentId,
        actorId: currentOpen.actorId,
        providerId: currentOpen.providerId,
        bindingRevision: currentOpen.bindingRevision,
        agentConfigRevision: currentOpen.agentConfigRevision,
        providerConfigRevision: currentOpen.providerConfigRevision,
        transportKind: currentOpen.transportKind,
        processInstanceId: "interleaved-caller",
      });
      assert.equal(ensuredBeforeCompact.id, currentOpen.id);

      const compactInWindow = await fetch(
        `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
        {
          method: "PUT",
          headers: JSON_HEADERS,
          body: JSON.stringify({ compact: true }),
        },
      );
      assert.equal(compactInWindow.status, 200);

      await assert.rejects(
        interleavedStore.createRun({
          topicId: topic.id,
          plan: [{
            adapterId: "claude",
            actorId: "claude",
            bindingRevision: ensuredBeforeCompact.bindingRevision,
            runtimeBindingId: ensuredBeforeCompact.id,
            messageKind: "proposal",
            instruction: "过期绑定不得落库",
          }],
          policy: {
            maxRounds: 1,
            allowedAgents: ["claude"],
            agentIdleTimeoutMs: 1_000,
            agentTimeoutMs: 2_000,
            agentCleanupTimeoutMs: 100,
            maxAttemptsPerRound: 1,
            maxManualRecoveries: 1,
            confirmation: { beforeRounds: [], beforeCompletion: false },
          },
        }),
        StoreConflictError,
      );
    } finally {
      interleavedStore.close();
    }

    const atomicHttpRun = await createRunThroughHttp(harness.baseUrl, topic.id, "claude");
    const compactAfterAtomicCreate = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/discussion-group/claude`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ compact: true }),
      },
    );
    assert.equal(compactAfterAtomicCreate.status, 409, "单事务创建的 idle Run 必须对后续 compact 立即可见");
    currentHandler = async () => ({ content: "单事务创建 Run 启动后完整落库的回复" });
    await harness.orchestration.start(atomicHttpRun.id);
    const atomicSettled = await waitForRun(
      harness.orchestration,
      atomicHttpRun.id,
      (candidate) => candidate.status === "completed" || candidate.status === "failed",
      3_000,
    );
    assert.equal(atomicSettled.status, "completed");
  } finally {
    release.resolve();
    await harness.close();
  }
});
