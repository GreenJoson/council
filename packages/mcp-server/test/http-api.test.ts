/**
 * @input  依赖：隔离 HTTP 服务、REST 客户端与 canonical 请求体
 * @output 导出：REST 议题更正/关闭、决策包按 ID 接受、错误、CORS、安全头和连续请求集成测试
 * @pos    WebUI 本地 API 契约与安全基线的端到端验证
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { CouncilMessage, Decision, PaginatedTopics, Topic, TopicDetail, WorkItem } from "../src/types.js";
import { COUNCIL_SCHEMA_VERSION } from "../src/schema-migrator.js";
import {
  readEnvelope,
  startHttpHarness,
  TEST_ALLOWED_ORIGIN,
  TEST_BLOCKED_ORIGIN,
} from "./http-harness.js";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  Origin: TEST_ALLOWED_ORIGIN,
};

test("REST API 完成议题、消息和决策 canonical 生命周期", async () => {
  const harness = await startHttpHarness();
  try {
    const statusResponse = await fetch(`${harness.baseUrl}/api/v1/status`, {
      headers: { Origin: TEST_ALLOWED_ORIGIN },
    });
    assert.equal(statusResponse.status, 200);
    assert.equal(statusResponse.headers.get("access-control-allow-origin"), TEST_ALLOWED_ORIGIN);
    assert.equal(statusResponse.headers.get("x-powered-by"), null);
    assert.equal(statusResponse.headers.get("x-content-type-options"), "nosniff");
    assert.equal(statusResponse.headers.get("x-frame-options"), "SAMEORIGIN");
    const status = await readEnvelope<{
      ready: boolean;
      schemaVersion: number;
      databaseInstanceId: string;
    }>(statusResponse);
    assert.equal(status.data?.ready, true);
    assert.equal(status.data?.schemaVersion, COUNCIL_SCHEMA_VERSION);
    assert.match(status.data?.databaseInstanceId ?? "", /^[0-9a-f-]{36}$/u);

    const createResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        title: "会话同步",
        question: "如何让两个客户端共享讨论？",
        constraints: ["支持增量刷新"],
      }),
    });
    assert.equal(createResponse.status, 201);
    const created = await readEnvelope<Topic>(createResponse);
    assert.equal(created.code, 0);
    assert.equal(created.data?.title, "会话同步");
    const topicId = created.data?.id;
    assert(topicId);

    const updateResponse = await fetch(`${harness.baseUrl}/api/v1/topics/${topicId}`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        question: "如何让两个客户端可靠共享讨论？",
        expectedUpdatedAt: created.data?.updatedAt,
      }),
    });
    assert.equal(updateResponse.status, 200);
    const corrected = await readEnvelope<Topic>(updateResponse);
    assert.equal(corrected.data?.question, "如何让两个客户端可靠共享讨论？");

    const staleUpdateResponse = await fetch(`${harness.baseUrl}/api/v1/topics/${topicId}`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        question: "过期写入不得覆盖最新议题。",
        expectedUpdatedAt: created.data?.updatedAt,
      }),
    });
    assert.equal(staleUpdateResponse.status, 409);

    const listResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics?limit=10&offset=0`,
      { headers: { Origin: TEST_ALLOWED_ORIGIN } },
    );
    const page = await readEnvelope<PaginatedTopics>(listResponse);
    assert.equal(page.data?.total, 1);
    assert.equal(page.data?.topics[0]?.id, topicId);

    const messageResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}/messages`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          kind: "proposal",
          content: "用共享 SQLite revision 驱动刷新。",
        }),
      },
    );
    assert.equal(messageResponse.status, 201);
    const message = await readEnvelope<CouncilMessage>(messageResponse);
    assert.equal(message.data?.topicId, topicId);
    assert.equal(message.data?.actorId, "human");

    const decisionResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}/decisions`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: "采用本地事件流",
          decision: "使用 SQLite revision 与 SSE。",
          rationale: "跨进程且无需外部服务。",
          alternatives: ["手工刷新"],
          status: "accepted",
        }),
      },
    );
    assert.equal(decisionResponse.status, 201);
    const decision = await readEnvelope<Decision>(decisionResponse);
    assert.equal(decision.data?.status, "accepted");
    assert.equal(decision.data?.createdByActorId, "human");

    const addWorkItemsResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}/work-items`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          items: [{ title: "接入 SSE 刷新", details: "验证跨进程更新" }],
        }),
      },
    );
    assert.equal(addWorkItemsResponse.status, 201);
    const added = await readEnvelope<WorkItem[]>(addWorkItemsResponse);
    const workItem = added.data?.[0];
    assert.equal(workItem?.status, "pending");
    assert.equal(workItem?.createdByActorId, "human");
    assert(workItem);

    const criteria = await fetch(`${harness.baseUrl}/api/v1/tasks/${workItem.id}/delivery`, {
      method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ expectedVersion: workItem.version, mode: "acceptance", target: "", urls: [] }),
    });
    assert.equal(criteria.status, 200);
    const updateWorkItemResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}/work-items/${workItem.id}`,
      {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          status: "completed",
          statusNote: "验收通过",
          expectedVersion: workItem.version + 1,
        }),
      },
    );
    assert.equal(updateWorkItemResponse.status, 200);
    const updated = await readEnvelope<WorkItem>(updateWorkItemResponse);
    assert.equal(updated.data?.version, 3);
    assert.ok(updated.data?.completedAt);

    const detailResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}?messageLimit=10&messageOffset=0`,
    );
    const detail = await readEnvelope<TopicDetail>(detailResponse);
    assert.equal(detail.data?.topic.status, "decided");
    assert.equal(detail.data?.messages.length, 1);
    assert.equal(detail.data?.decisions.length, 1);
    assert.equal(detail.data?.workItems[0]?.status, "completed");

    const closeResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topicId}/actions/close`,
      { method: "POST", headers: JSON_HEADERS, body: "{}" },
    );
    assert.equal(closeResponse.status, 200);
    const closed = await readEnvelope<Topic>(closeResponse);
    assert.equal(closed.data?.status, "closed");
  } finally {
    await harness.close();
  }
});

test("REST API 按稳定 ID 接受多条决策且只在决策包完成后结束议题", async () => {
  const harness = await startHttpHarness();
  try {
    const topic = harness.database.createTopic({
      title: "多决策包",
      question: "多个独立结论如何分别确认？",
      constraints: [],
      createdByAlias: "human",
    });
    const createProposal = async (title: string): Promise<Decision> => {
      const response = await fetch(
        `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            title,
            decision: `${title}的正文`,
            rationale: `${title}的理由`,
            alternatives: [],
            status: "proposed",
          }),
        },
      );
      assert.equal(response.status, 201);
      const envelope = await readEnvelope<Decision>(response);
      assert(envelope.data);
      return envelope.data;
    };
    const first = await createProposal("协议边界");
    const second = await createProposal("观测边界");

    const acceptFirstResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions/accept`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ decisionIds: [first.id] }),
      },
    );
    assert.equal(acceptFirstResponse.status, 200);
    const acceptedFirst = await readEnvelope<Decision[]>(acceptFirstResponse);
    assert.equal(acceptedFirst.data?.[0]?.id, first.id);
    assert.equal(acceptedFirst.data?.[0]?.status, "accepted");

    const partial = harness.database.getTopicDetail(topic.id, 20);
    assert.equal(partial.topic.status, "open");
    assert.equal(partial.decisions.length, 2);
    assert.equal(
      partial.decisions.find((decision) => decision.id === second.id)?.status,
      "proposed",
    );

    const duplicateResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions/accept`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ decisionIds: [second.id, second.id] }),
      },
    );
    assert.equal(duplicateResponse.status, 400);

    const acceptSecondResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${topic.id}/decisions/accept`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ decisionIds: [second.id] }),
      },
    );
    assert.equal(acceptSecondResponse.status, 200);
    const complete = harness.database.getTopicDetail(topic.id, 20);
    assert.equal(complete.topic.status, "decided");
    assert.equal(complete.decisions.length, 2);
    assert.ok(complete.decisions.every((decision) => decision.status === "accepted"));
  } finally {
    await harness.close();
  }
});

test("REST API 拒绝非法输入、跨议题父消息和非白名单来源", async () => {
  const harness = await startHttpHarness();
  try {
    const invalidResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ title: " ", question: "有效问题", unknown: true }),
    });
    assert.equal(invalidResponse.status, 400);
    const invalid = await readEnvelope(invalidResponse);
    assert.equal(invalid.code, 400);
    assert.match(invalid.message, /校验/);

    const unknownFieldResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        title: "有效标题",
        question: "严格 schema 是否拒绝未知字段？",
        constraints: [],
        unknown: true,
      }),
    });
    assert.equal(unknownFieldResponse.status, 400);

    const malformedResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: "{",
    });
    assert.equal(malformedResponse.status, 400);
    const malformed = await readEnvelope(malformedResponse);
    assert.equal(malformed.message, "请求体不是合法 JSON。");

    const invalidProjectResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        title: "无效项目路径",
        question: "不存在的项目目录应如何处理？",
        projectPath: path.join(harness.directory, "missing"),
      }),
    });
    assert.equal(invalidProjectResponse.status, 400);
    const invalidProject = await readEnvelope(invalidProjectResponse);
    assert.equal(invalidProject.message, "项目路径不存在或不是文件夹。");

    const blockedResponse = await fetch(`${harness.baseUrl}/api/v1/status`, {
      headers: { Origin: TEST_BLOCKED_ORIGIN },
    });
    assert.equal(blockedResponse.status, 403);
    assert.equal(blockedResponse.headers.get("access-control-allow-origin"), null);

    const preflightResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "OPTIONS",
      headers: {
        Origin: TEST_ALLOWED_ORIGIN,
        "Access-Control-Request-Method": "POST",
      },
    });
    assert.equal(preflightResponse.status, 204);
    assert.equal(
      preflightResponse.headers.get("access-control-allow-origin"),
      TEST_ALLOWED_ORIGIN,
    );

    const firstTopic = harness.database.createTopic({
      title: "议题一",
      question: "父消息在哪个议题？",
      constraints: [],
      createdByAlias: "human",
    });
    const secondTopic = harness.database.createTopic({
      title: "议题二",
      question: "能否跨议题引用？",
      constraints: [],
      createdByAlias: "human",
    });
    const forgedTopicResponse = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        title: "伪造创建者",
        question: "浏览器能否伪造创建者？",
        constraints: [],
        createdByAlias: "claude",
      }),
    });
    assert.equal(forgedTopicResponse.status, 400);
    assert.equal(harness.database.listTopics({ limit: 100, offset: 0 }).total, 2);

    const forgedMessageResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${firstTopic.id}/messages`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          author: "codex",
          kind: "note",
          content: "伪造作者不得写入。",
        }),
      },
    );
    assert.equal(forgedMessageResponse.status, 400);
    assert.equal(harness.database.getTopicDetail(firstTopic.id, 20).messageTotal, 0);

    const forgedDecisionResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${firstTopic.id}/decisions`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: "越权接受",
          decision: "Agent 不得代替用户接受决策。",
          rationale: "用于验证身份边界。",
          alternatives: [],
          status: "accepted",
          createdByAlias: "claude",
        }),
      },
    );
    assert.equal(forgedDecisionResponse.status, 400);
    assert.equal(
      harness.database.getTopicDetail(firstTopic.id, 20).decisions.length,
      0,
    );

    const parent = harness.database.createMessage({
      topicId: firstTopic.id,
      actorAlias: "claude",
      kind: "proposal",
      content: "父消息",
    });
    const conflictResponse = await fetch(
      `${harness.baseUrl}/api/v1/topics/${secondTopic.id}/messages`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          kind: "critique",
          content: "错误引用",
          parentMessageId: parent.id,
        }),
      },
    );
    assert.equal(conflictResponse.status, 409);
    const conflict = await readEnvelope(conflictResponse);
    assert.equal(conflict.code, 409);
  } finally {
    await harness.close();
  }
});

test("REST API 连续读取状态可超过旧的每分钟 120 次", async () => {
  const harness = await startHttpHarness();
  try {
    for (let request = 0; request < 121; request += 1) {
      const response = await fetch(`${harness.baseUrl}/api/v1/status`);
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
  } finally {
    await harness.close();
  }
});

test("REST API 的 5xx 不泄漏内部错误", async () => {
  const broken = await startHttpHarness();
  try {
    broken.database.close();
    const response = await fetch(`${broken.baseUrl}/api/v1/status`);
    assert.equal(response.status, 500);
    const envelope = await readEnvelope(response);
    assert.equal(envelope.message, "服务器内部错误。");
    assert.doesNotMatch(JSON.stringify(envelope), /database|sqlite|closed/i);
  } finally {
    await broken.close();
  }
});

test("REST API 项目文件候选接口优先返回根目录 _README.md 且过滤敏感/隐藏目录与符号链接", async () => {
  const projectDir = mkdtempSync(path.join(tmpdir(), "council-topic-files-"));
  const outsideFile = path.join(tmpdir(), `council-outside-${String(Date.now())}.md`);
  writeFileSync(outsideFile, "outside", "utf8");
  writeFileSync(path.join(projectDir, "_README.md"), "# Index\n", "utf8");
  writeFileSync(path.join(projectDir, "package.json"), "{}\n", "utf8");
  writeFileSync(path.join(projectDir, ".env"), "SECRET=1\n", "utf8");
  writeFileSync(path.join(projectDir, ".DS_Store"), "bin", "utf8");
  mkdirSync(path.join(projectDir, "src"), { recursive: true });
  writeFileSync(path.join(projectDir, "src", "Composer.tsx"), "export {};\n", "utf8");
  mkdirSync(path.join(projectDir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(path.join(projectDir, "node_modules", "pkg", "index.js"), "", "utf8");
  mkdirSync(path.join(projectDir, ".claude"), { recursive: true });
  writeFileSync(path.join(projectDir, ".claude", "note.md"), "", "utf8");
  symlinkSync(outsideFile, path.join(projectDir, "linked.md"));

  const harness = await startHttpHarness();
  try {
    const topicRes = await fetch(`${harness.baseUrl}/api/v1/topics`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        title: "文件检索测试",
        question: "验证 @ 文件候选",
        projectPath: projectDir,
      }),
    });
    const topic = (await readEnvelope<Topic>(topicRes)).data!;

    const allRes = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/files?limit=20`);
    assert.equal(allRes.status, 200);
    const allItems = (await readEnvelope<{ items: Array<{ name: string; relativePath: string }> }>(allRes)).data!.items;
    assert.equal(allItems[0]?.relativePath, "_README.md");
    const paths = allItems.map((i) => i.relativePath);
    assert.equal(paths.includes("src/Composer.tsx"), true);
    assert.equal(paths.includes(".env"), false);
    assert.equal(paths.includes(".DS_Store"), false);
    assert.equal(paths.includes("linked.md"), false);
    assert.equal(paths.some((p) => p.startsWith("node_modules/") || p.startsWith(".claude/")), false);

    const filteredRes = await fetch(`${harness.baseUrl}/api/v1/topics/${topic.id}/files?q=composer`);
    const filtered = (await readEnvelope<{ items: Array<{ name: string; relativePath: string }> }>(filteredRes)).data!.items;
    assert.deepEqual(filtered, [{ name: "Composer.tsx", relativePath: "src/Composer.tsx" }]);
  } finally {
    await harness.close();
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(outsideFile, { force: true });
  }
});
