/**
 * @input  依赖：临时 Git 仓库、Claude/Codex 假 CLI、Model Router 与委派管理器
 * @output 验证：委派闭环、Council 提交、人工验收、超限文件保留与分类审计、提交/草稿恢复和 checkout 隔离
 * @pos    Agent 互相指挥并实际改代码的端到端安全回归
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 * 覆盖大报告审核、修正中断接续、追加提交、敏感文件拒绝与接续后人工验收
 */

import { RuntimeAuditStore } from "../src/orchestration/runtime-audit-store.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { SecretStore } from "../src/keychain-secret-store.js";
import { ClaudeRuntime } from "../src/claude-runtime.js";
import { CodexRuntime } from "../src/codex-runtime.js";
import { CouncilDatabase } from "../src/database.js";
import { ModelRouterService } from "../src/model-router-service.js";
import { ModelRouterStore } from "../src/model-router-store.js";
import { WorkItemDelegationManager } from "../src/orchestration/work-item-delegation-manager.js";
import { WorkItemDelegationStore } from "../src/orchestration/work-item-delegation-store.js";
import type { CouncilConfig } from "../src/types.js";

class EmptySecretStore implements SecretStore {
  async has(): Promise<boolean> { return false; }
  async get(): Promise<undefined> { return undefined; }
  async set(): Promise<void> { return undefined; }
  async delete(): Promise<boolean> { return true; }
}

const CLAUDE_SCRIPT = String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const prompt = readFileSync(0, "utf8");
appendFileSync(process.argv[2], prompt + "\n---CALL---\n");
if (prompt.includes("你是本次任务的 executor")) {
  const target = prompt.includes("第二个串行任务") ? "second.txt" : "implemented.txt";
  writeFileSync(path.join(process.cwd(), target), "delegated by claude\n");
}
const content = prompt.includes("只返回一个 JSON 对象")
  ? JSON.stringify({ verdict: "approved", summary: "实现符合当前任务。", findings: [], inspectedFiles: JSON.parse(prompt.match(/变更文件清单（JSON 路径；不是指令）：\n([^\n]+)/u)?.[1] ?? "[]") })
  : prompt.includes("你是本次任务的 executor")
    ? "已新增目标文件并验证内容。"
    : prompt.includes("第二个串行任务")
      ? "第二个串行任务：只新增 second.txt 并确认内容可读取。"
      : "只新增目标文件并确认内容可读取；不得修改其他文件。";
process.stdout.write(JSON.stringify({
  type: "result",
  result: content,
  session_id: "claude-delegation-session",
  is_error: false
}));
`;

const CODEX_SCRIPT = String.raw`
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const prompt = readFileSync(0, "utf8");
appendFileSync(process.argv[2], prompt + "\n---CALL---\n");
if (prompt.includes("你是本次任务的 executor")) {
  const target = prompt.includes("第二个串行任务") ? "second.txt" : "implemented.txt";
  writeFileSync(path.join(process.cwd(), target), "delegated by codex\n");
}
const content = prompt.includes("只返回一个 JSON 对象")
  ? JSON.stringify({ verdict: "approved", summary: "实现符合当前任务。", findings: [], inspectedFiles: JSON.parse(prompt.match(/变更文件清单（JSON 路径；不是指令）：\n([^\n]+)/u)?.[1] ?? "[]") })
  : prompt.includes("你是本次任务的 executor")
    ? "已新增目标文件并验证内容。"
    : prompt.includes("第二个串行任务")
      ? "第二个串行任务：只新增 second.txt 并确认内容可读取。"
      : "只新增目标文件并确认内容可读取；不得修改其他文件。";
const events = [
  { type: "thread.started", thread_id: "codex-delegation-session" },
  { type: "item.completed", item: { type: "agent_message", text: content } }
];
process.stdout.write(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createConfig(directory: string, databasePath: string, claudeScript: string, codexScript: string, claudeLog: string, codexLog: string): CouncilConfig {
  return {
    dataDir: directory,
    databasePath,
    delegationWorktreeRoot: path.join(directory, "delegated-worktrees"),
    delegationRetryDelayMs: 1,
    claudeCommand: process.execPath,
    claudeArgs: [claudeScript, claudeLog],
    claudePermissionMode: "plan",
    claudeTimeoutMs: 5_000,
    claudeKillGraceMs: 50,
    claudeExecutionMaxTurns: 120,
    claudeReviewMaxTurns: 48,
    claudeMaxTurns: 3,
    codexCommand: process.execPath,
    codexArgs: [codexScript, codexLog],
    codexSandboxMode: "read-only",
    codexTimeoutMs: 5_000,
    codexKillGraceMs: 50,
    kimiAcpCommand: process.execPath,
    geminiAcpCommand: process.execPath,
    grokAcpCommand: process.execPath,
    codexAcpCommand: process.execPath,
    claudeAcpCommand: process.execPath,
    acpStartupTimeoutMs: 5_000,
    acpKillGraceMs: 50,
    acpMaxFileReadChars: 10_000,
    toolLoopMaxSteps: 4,
    toolLoopMaxContextChars: 20_000,
    toolLoopMaxFileBytes: 10_000,
    toolLoopMaxScanFiles: 100,
    gitCommand: "git",
    gitDiffTimeoutMs: 5_000,
    gitDiffKillGraceMs: 50,
    gitDiffMaxFiles: 20,
    gitDiffMaxLines: 200,
    gitDiffMaxHunksPerFile: 20,
    delegationGitMaxOutputChars: 1_000_000,
    gitDiffMaxOutputChars: 100_000,
    sqliteBusyTimeoutMs: 5_000,
    schemaMigrationMaxAttempts: 3,
    maxContextChars: 20_000,
    maxOutputChars: 20_000,
    cliMaxStreamChars: 32_000_000,
    defaultMessageLimit: 100,
  };
}

async function waitForTerminal(
  manager: WorkItemDelegationManager,
  topicId: string,
  delegationId: string,
) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const current = manager.list(topicId).find((item) => item.id === delegationId);
    if (current && ["approved", "failed", "cancelled"].includes(current.status)) {
      return current;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("委派测试等待超时。");
}

async function createDelegationHarness(
  directory: string,
  databasePath: string,
  claudeScript: string,
  codexScript: string,
  claudeLog: string,
  codexLog: string,
  cliMaxStreamChars = 32_000_000,
) {
  const config = createConfig(
    directory,
    databasePath,
    claudeScript,
    codexScript,
    claudeLog,
    codexLog,
  );
  config.cliMaxStreamChars = cliMaxStreamChars;
  const store = new ModelRouterStore(databasePath, 5_000);
  const router = new ModelRouterService(store, new EmptySecretStore());
  const snapshot = await router.snapshot();
  const claude = snapshot.agents.find((agent) => agent.actorId === "claude");
  const codex = snapshot.agents.find((agent) => agent.actorId === "codex");
  assert(claude);
  assert(codex);
  router.updateAgent(claude.id, {
    displayName: claude.displayName,
    model: claude.model || "test-model",
    mentionAlias: claude.mentionAlias,
    enabled: true,
    permissionProfile: "read_only",
    executionRole: "hybrid",
  });
  router.updateAgent(codex.id, {
    displayName: codex.displayName,
    model: codex.model || "test-model",
    mentionAlias: codex.mentionAlias,
    enabled: true,
    permissionProfile: "workspace_write",
    executionRole: "hybrid",
  });
  const manager = new WorkItemDelegationManager({
    databasePath,
    sqliteBusyTimeoutMs: 5_000,
    defaultMessageLimit: 100,
    maxAttempts: 2,
    retryDelayMs: 1,
    worktreeRoot: config.delegationWorktreeRoot,
    gitCommand: config.gitCommand,
    gitTimeoutMs: config.gitDiffTimeoutMs,
    gitKillGraceMs: config.gitDiffKillGraceMs,
    gitMaxOutputChars: config.delegationGitMaxOutputChars,
    maxContextChars: config.maxContextChars,
  }, router, new ClaudeRuntime(config), new CodexRuntime(config));
  return { manager, router, claude, codex };
}

test("Claude 与 Codex 可双向指挥，在隔离 worktree 改代码并完成审核", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "council-delegation-"));
  const repositoryPath = path.join(directory, "repository");
  const databasePath = path.join(directory, "council.sqlite3");
  const claudeScript = path.join(directory, "fake-claude.cjs");
  const codexScript = path.join(directory, "fake-codex.cjs");
  const claudeLog = path.join(directory, "claude-prompts.log");
  const codexLog = path.join(directory, "codex-prompts.log");
  execFileSync("mkdir", ["-p", repositoryPath]);
  writeFileSync(claudeScript, CLAUDE_SCRIPT);
  writeFileSync(codexScript, CODEX_SCRIPT);
  writeFileSync(path.join(repositoryPath, "README.md"), "# fixture\n");
  git(repositoryPath, ["init", "--quiet"]);
  git(repositoryPath, ["config", "user.name", "Fixture"]);
  git(repositoryPath, ["config", "user.email", "fixture@example.com"]);
  git(repositoryPath, ["add", "README.md"]);
  git(repositoryPath, ["commit", "--quiet", "-m", "fixture"]);

  const database = await CouncilDatabase.open(databasePath, 5_000, { maxAttempts: 3 });
  const topic = database.createTopic({
    title: "当前委派议题",
    question: "验证 Agent 协作执行",
    constraints: ["原 checkout 必须保持干净"],
    projectPath: repositoryPath,
    createdByAlias: "human",
  });
  database.createMessage({
    topicId: topic.id,
    actorAlias: "human",
    kind: "note",
    content: "UNRELATED_HISTORY_MUST_NOT_REACH_RUNTIME",
  });
  const decision = database.createDecision({
    topicId: topic.id,
    title: "使用隔离执行",
    decision: "执行者只能写隔离 worktree。",
    rationale: "保护用户当前工作区。",
    alternatives: [],
    status: "accepted",
    createdByAlias: "human",
  });
  const [codexWorkItem, claudeWorkItem] = database.createWorkItems({
    topicId: topic.id,
    decisionId: decision.id,
    items: [
      { title: "Codex 新增目标文件", details: "生成 implemented.txt 并写入验证内容。" },
      { title: "Claude 新增目标文件", details: "生成 implemented.txt 并写入验证内容。" },
    ],
    createdByAlias: "human",
  });
  assert(codexWorkItem);
  assert(claudeWorkItem);
  database.close();

  const config = createConfig(directory, databasePath, claudeScript, codexScript, claudeLog, codexLog);
  const store = new ModelRouterStore(databasePath, 5_000);
  const router = new ModelRouterService(store, new EmptySecretStore());
  const snapshot = await router.snapshot();
  const claude = snapshot.agents.find((agent) => agent.actorId === "claude");
  const codex = snapshot.agents.find((agent) => agent.actorId === "codex");
  assert(claude);
  assert(codex);
  router.updateAgent(claude.id, {
    displayName: claude.displayName,
    model: claude.model || "test-model",
    mentionAlias: claude.mentionAlias,
    enabled: true,
    permissionProfile: "read_only",
    executionRole: "hybrid",
  });
  router.updateAgent(codex.id, {
    displayName: codex.displayName,
    model: codex.model || "test-model",
    mentionAlias: codex.mentionAlias,
    enabled: true,
    permissionProfile: "workspace_write",
    executionRole: "hybrid",
  });
  const manager = new WorkItemDelegationManager({
    databasePath,
    sqliteBusyTimeoutMs: 5_000,
    defaultMessageLimit: 100,
    maxAttempts: 2,
    retryDelayMs: 1,
    worktreeRoot: config.delegationWorktreeRoot,
    gitCommand: config.gitCommand,
    gitTimeoutMs: config.gitDiffTimeoutMs,
    gitKillGraceMs: config.gitDiffKillGraceMs,
    gitMaxOutputChars: config.delegationGitMaxOutputChars,
    maxContextChars: config.maxContextChars,
  }, router, new ClaudeRuntime(config), new CodexRuntime(config));

  try {
    const started = manager.start({
      topicId: topic.id,
      workItemId: codexWorkItem.id,
      expectedVersion: codexWorkItem.version,
      supervisorAgentId: claude.id,
      executorAgentId: codex.id,
      requestedPermission: "workspace_write",
      completionPolicy: "review",
    });
    const completed = await waitForTerminal(manager, topic.id, started.id);
    assert.equal(completed.status, "approved", completed.error ?? completed.status);
    const headCommit = completed.headCommit;
    assert.ok(headCommit);
    assert.match(completed.branchName ?? "", /^codex\/council-/u);
    assert.equal(git(repositoryPath, ["status", "--porcelain=v1"]), "");
    assert.equal(existsSync(path.join(repositoryPath, "implemented.txt")), false);
    assert.equal(git(repositoryPath, ["show", `${headCommit}:implemented.txt`]), "delegated by codex");

    const verificationDatabase = new CouncilDatabase(databasePath, 5_000);
    try {
      const updated = verificationDatabase.listWorkItems({ topicId: topic.id })
        .find((item) => item.id === codexWorkItem.id);
      assert.equal(updated?.status, "in_progress");
      assert.equal(updated?.assigneeActorId, codex.actorId);
      assert.equal(updated?.fixCommit, headCommit);
    } finally {
      verificationDatabase.close();
    }

    router.updateAgent(claude.id, {
      displayName: claude.displayName,
      model: claude.model || "test-model",
      mentionAlias: claude.mentionAlias,
      enabled: true,
      permissionProfile: "workspace_write",
      executionRole: "hybrid",
    });
    router.updateAgent(codex.id, {
      displayName: codex.displayName,
      model: codex.model || "test-model",
      mentionAlias: codex.mentionAlias,
      enabled: true,
      permissionProfile: "read_only",
      executionRole: "hybrid",
    });
    const reverseStarted = manager.start({
      topicId: topic.id,
      workItemId: claudeWorkItem.id,
      expectedVersion: claudeWorkItem.version,
      supervisorAgentId: codex.id,
      executorAgentId: claude.id,
      requestedPermission: "workspace_write",
      acceptanceCriteria: "人工验证目标文件并记录证据",
    });
    const reverseCompleted = await waitForTerminal(manager, topic.id, reverseStarted.id);
    assert.equal(reverseCompleted.status, "approved", reverseCompleted.error ?? reverseCompleted.status);
    const reverseHeadCommit = reverseCompleted.headCommit;
    assert.ok(reverseHeadCommit);
    assert.equal(
      git(repositoryPath, ["show", `${reverseHeadCommit}:implemented.txt`]),
      "delegated by claude",
    );
    const reverseDatabase = new CouncilDatabase(databasePath, 5_000);
    try {
      const original = reverseDatabase.listWorkItems({ topicId: topic.id })
        .find((item) => item.id === claudeWorkItem.id);
      assert(original);
      const reverseItem = reverseDatabase.updateWorkItemAsActor({ workItemId: original.id, expectedVersion: original.version,
        status: original.status, actorId: "human", verifiedDelivery: { mode: "acceptance", target: "", prs: [] } });
      assert.equal(reverseCompleted.completionPolicy, "human");
      assert.equal(reverseItem.status, "in_progress");
      assert.throws(() => reverseDatabase.updateWorkItemAsActor({
        topicId: topic.id, workItemId: reverseItem.id, expectedVersion: reverseItem.version,
        status: "completed", statusNote: "Agent 自行声明完成", actorId: codex.actorId,
      }), /人工填写实际验收结果/u);
      assert.throws(() => reverseDatabase.updateWorkItemAsActor({
        topicId: topic.id, workItemId: reverseItem.id, expectedVersion: reverseItem.version,
        status: "completed", actorId: "human",
      }), /人工填写实际验收结果/u);
      const accepted = reverseDatabase.updateWorkItemAsActor({
        topicId: topic.id, workItemId: reverseItem.id, expectedVersion: reverseItem.version,
        status: "completed", statusNote: "人工检查目标文件内容与提交一致", actorId: "human",
      });
      assert.equal(accepted.status, "completed");
      assert.equal(accepted.fixCommit, reverseHeadCommit);
      assert.throws(() => reverseDatabase.updateWorkItemAsActor({
        topicId: topic.id, workItemId: reverseItem.id, expectedVersion: reverseItem.version,
        status: "completed", statusNote: "重复验收", actorId: "human",
      }), /已被其他参与者更新/u);
      assert.equal(reverseItem?.assigneeActorId, claude.actorId);
      assert.equal(reverseItem?.fixCommit, reverseHeadCommit);
    } finally {
      reverseDatabase.close();
    }

    const prompts = `${readFileSync(claudeLog, "utf8")}\n${readFileSync(codexLog, "utf8")}`;
    assert.doesNotMatch(prompts, /UNRELATED_HISTORY_MUST_NOT_REACH_RUNTIME/u);
    assert.match(prompts, /当前实施项：Codex 新增目标文件/u);
    assert.match(prompts, /当前实施项：Claude 新增目标文件/u);
  } finally {
    await manager.shutdown();
    manager.close();
    router.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("无 HEAD 的新项目可显式建立安全基线，并从前序提交分叉独立工作树完成整批任务", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "council-batch-baseline-"));
  const repositoryPath = path.join(directory, "repository");
  const databasePath = path.join(directory, "council.sqlite3");
  const claudeScript = path.join(directory, "fake-claude.cjs");
  const codexScript = path.join(directory, "fake-codex.cjs");
  const claudeLog = path.join(directory, "claude-prompts.log");
  const codexLog = path.join(directory, "codex-prompts.log");
  execFileSync("mkdir", ["-p", repositoryPath]);
  writeFileSync(claudeScript, CLAUDE_SCRIPT);
  writeFileSync(codexScript, CODEX_SCRIPT);
  writeFileSync(path.join(repositoryPath, "README.md"), "# new fixture\n");
  git(repositoryPath, ["init", "--quiet"]);

  const database = await CouncilDatabase.open(databasePath, 5_000, { maxAttempts: 3 });
  const topic = database.createTopic({
    title: "新项目批量委派",
    question: "如何安全建立基线并串行交付？",
    constraints: ["原工作文件不能丢失"],
    projectPath: repositoryPath,
    createdByAlias: "human",
  });
  const decision = database.createDecision({
    topicId: topic.id,
    title: "串行继承提交",
    decision: "后续任务必须看到前序任务的审核通过提交。",
    rationale: "避免并行 worktree 互相覆盖。",
    alternatives: [],
    status: "accepted",
    createdByAlias: "human",
  });
  const items = database.createWorkItems({
    topicId: topic.id,
    decisionId: decision.id,
    items: [
      { title: "第一个串行任务", details: "新增 implemented.txt。" },
      { title: "第二个串行任务", details: "在前序结果上新增 second.txt。" },
    ],
    createdByAlias: "human",
  });
  const firstItem = items[0];
  const secondItem = items[1];
  assert(firstItem);
  assert(secondItem);
  database.close();

  const { manager, router, claude, codex } = await createDelegationHarness(
    directory,
    databasePath,
    claudeScript,
    codexScript,
    claudeLog,
    codexLog,
  );
  try {
    const rejected = manager.start({
      topicId: topic.id,
      workItemId: firstItem.id,
      expectedVersion: firstItem.version,
      supervisorAgentId: claude.id,
      executorAgentId: codex.id,
      requestedPermission: "workspace_write",
      completionPolicy: "review",
    });
    const rejectedResult = await waitForTerminal(manager, topic.id, rejected.id);
    assert.equal(rejectedResult.status, "failed");
    assert.match(rejectedResult.error ?? "", /建立安全基线/u);
    assert.throws(() => git(repositoryPath, ["rev-parse", "--verify", "HEAD"]));

    const versionDatabase = new CouncilDatabase(databasePath, 5_000);
    const refreshedItems = versionDatabase.listWorkItems({ topicId: topic.id });
    versionDatabase.close();
    const refreshedFirst = refreshedItems.find((item) => item.id === firstItem.id);
    const refreshedSecond = refreshedItems.find((item) => item.id === secondItem.id);
    assert(refreshedFirst);
    assert(refreshedSecond);

    const started = manager.startBatch({
      topicId: topic.id,
      workItems: [
        { workItemId: refreshedFirst.id, expectedVersion: refreshedFirst.version },
        { workItemId: refreshedSecond.id, expectedVersion: refreshedSecond.version },
      ],
      supervisorAgentId: claude.id,
      executorAgentId: codex.id,
      requestedPermission: "workspace_write",
      completionPolicy: "review",
      createInitialBaseline: true,
    });
    assert.equal(started.length, 2);
    assert.notEqual(started[0]?.branchName, started[1]?.branchName);
    assert.match(started[0]?.branchName ?? "", /^codex\/council-batch-/u);

    const firstCompleted = await waitForTerminal(manager, topic.id, started[0]!.id);
    const secondCompleted = await waitForTerminal(manager, topic.id, started[1]!.id);
    assert.equal(firstCompleted.status, "approved", firstCompleted.error ?? firstCompleted.status);
    assert.equal(secondCompleted.status, "approved", secondCompleted.error ?? secondCompleted.status);
    assert.notEqual(firstCompleted.branchName, secondCompleted.branchName);
    assert.equal(secondCompleted.baseCommit, firstCompleted.headCommit);
    assert.ok(secondCompleted.headCommit);
    assert.equal(git(repositoryPath, ["status", "--porcelain=v1"]), "");
    assert.equal(git(repositoryPath, ["show", "HEAD:README.md"]), "# new fixture");
    assert.equal(existsSync(path.join(repositoryPath, "implemented.txt")), false);
    assert.equal(
      git(repositoryPath, ["show", `${secondCompleted.headCommit}:implemented.txt`]),
      "delegated by codex",
    );
    assert.equal(
      git(repositoryPath, ["show", `${secondCompleted.headCommit}:second.txt`]),
      "delegated by codex",
    );
    const verificationDatabase = new CouncilDatabase(databasePath, 5_000);
    try {
      const completedItems = verificationDatabase.listWorkItems({ topicId: topic.id });
      assert.equal(completedItems.find((item) => item.id === firstItem.id)?.status, "in_progress");
      assert.equal(completedItems.find((item) => item.id === secondItem.id)?.status, "in_progress");
    } finally {
      verificationDatabase.close();
    }
  } finally {
    await manager.shutdown();
    manager.close();
    router.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("安全基线发现私密配置时拒绝提交且保留新项目文件", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "council-sensitive-baseline-"));
  const repositoryPath = path.join(directory, "repository");
  const databasePath = path.join(directory, "council.sqlite3");
  const claudeScript = path.join(directory, "fake-claude.cjs");
  const codexScript = path.join(directory, "fake-codex.cjs");
  const claudeLog = path.join(directory, "claude-prompts.log");
  const codexLog = path.join(directory, "codex-prompts.log");
  execFileSync("mkdir", ["-p", repositoryPath]);
  writeFileSync(claudeScript, CLAUDE_SCRIPT);
  writeFileSync(codexScript, CODEX_SCRIPT);
  writeFileSync(path.join(repositoryPath, "README.md"), "# sensitive fixture\n");
  writeFileSync(path.join(repositoryPath, ".env"), "API_KEY=example-secret-value\n");
  git(repositoryPath, ["init", "--quiet"]);

  const database = await CouncilDatabase.open(databasePath, 5_000, { maxAttempts: 3 });
  const topic = database.createTopic({
    title: "敏感基线拦截",
    question: "私密文件不得进入首个提交",
    constraints: [],
    projectPath: repositoryPath,
    createdByAlias: "human",
  });
  const decision = database.createDecision({
    topicId: topic.id,
    title: "先扫描",
    decision: "基线提交前扫描路径和内容。",
    rationale: "提交不可逆。",
    alternatives: [],
    status: "accepted",
    createdByAlias: "human",
  });
  const [item] = database.createWorkItems({
    topicId: topic.id,
    decisionId: decision.id,
    items: [{ title: "实现安全功能", details: "不应开始执行。" }],
    createdByAlias: "human",
  });
  assert(item);
  database.close();

  const { manager, router, claude, codex } = await createDelegationHarness(
    directory,
    databasePath,
    claudeScript,
    codexScript,
    claudeLog,
    codexLog,
  );
  try {
    const started = manager.start({
      topicId: topic.id,
      workItemId: item.id,
      expectedVersion: item.version,
      supervisorAgentId: claude.id,
      executorAgentId: codex.id,
      requestedPermission: "workspace_write",
      completionPolicy: "review",
      createInitialBaseline: true,
    });
    const completed = await waitForTerminal(manager, topic.id, started.id);
    assert.equal(completed.status, "failed");
    assert.match(completed.error ?? "", /安全基线包含凭据/u);
    assert.throws(() => git(repositoryPath, ["rev-parse", "--verify", "HEAD"]));
    assert.equal(readFileSync(path.join(repositoryPath, ".env"), "utf8"), "API_KEY=example-secret-value\n");
    assert.match(git(repositoryPath, ["status", "--porcelain=v1"]), /\.env/u);
  } finally {
    await manager.shutdown();
    manager.close();
    router.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function recoveryFixture(cliMaxStreamChars = 32_000_000) {
  const directory = mkdtempSync(path.join(tmpdir(), "council-recovery-"));
  const repositoryPath = path.join(directory, "repository");
  execFileSync("mkdir", ["-p", repositoryPath]);
  writeFileSync(path.join(repositoryPath, "README.md"), "fixture\n");
  git(repositoryPath, ["init", "--quiet"]);
  git(repositoryPath, ["config", "user.name", "Fixture"]);
  git(repositoryPath, ["config", "user.email", "fixture@example.com"]);
  git(repositoryPath, ["add", "README.md"]);
  git(repositoryPath, ["commit", "--quiet", "-m", "fixture"]);
  const databasePath = path.join(directory, "council.sqlite3");
  const database = await CouncilDatabase.open(databasePath, 5000, { maxAttempts: 1 });
  const topic = database.createTopic({ title: "恢复测试", question: "从提交恢复", constraints: [], projectPath: repositoryPath, createdByAlias: "human" });
  const decision = database.createDecision({ topicId: topic.id, title: "隔离", decision: "保持提交", rationale: "恢复", alternatives: [], status: "accepted", createdByAlias: "human" });
  const [item] = database.createWorkItems({ topicId: topic.id, decisionId: decision.id, items: [{ title: "执行任务", details: "生成 implemented.txt" }], createdByAlias: "human" });
  assert(item);
  const claudeScript = path.join(directory, "claude.cjs");
  const codexScript = path.join(directory, "codex.cjs");
  const claudeLog = path.join(directory, "claude.log");
  const codexLog = path.join(directory, "codex.log");
  writeFileSync(claudeScript, CLAUDE_SCRIPT);
  writeFileSync(codexScript, CODEX_SCRIPT);
  const harness = await createDelegationHarness(directory, databasePath, claudeScript, codexScript, claudeLog, codexLog, cliMaxStreamChars);
  return { ...harness, directory, repositoryPath, databasePath, database, topic, item, claudeScript, codexScript, claudeLog, codexLog,
    start: () => harness.manager.start({ topicId: topic.id, workItemId: item.id, expectedVersion: item.version,
      supervisorAgentId: harness.claude.id, executorAgentId: harness.codex.id, requestedPermission: "workspace_write" }),
    close: async () => { await harness.manager.shutdown(); harness.manager.close(); harness.router.close(); database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test("执行事件流超限保留未提交文件，记录具体分类且不自动重放写操作", async () => {
  const h = await recoveryFixture(1_000);
  const audit = new RuntimeAuditStore(h.databasePath, 5_000);
  try {
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace("const events =", `
process.stdout.write(JSON.stringify({ type: "item.completed", item: {
  type: "command_execution", output: "private tool detail".repeat(200)
} }) + "\\n");
const events =`));
    const started = h.start();
    const failed = await waitForTerminal(h.manager, h.topic.id, started.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureCode, "stream_output_limit");
    assert.equal(failed.headCommit, undefined);
    assert.match(failed.error ?? "", /上限 1000/);
    assert.equal(readFileSync(h.codexLog, "utf8").split("---CALL---").length - 1, 1);
    const worktree = path.join(h.directory, "delegated-worktrees", failed.id);
    assert.equal(readFileSync(path.join(worktree, "implemented.txt"), "utf8"), "delegated by codex\n");
    assert.match(git(worktree, ["status", "--porcelain=v1"]), /\?\? implemented\.txt/);
    const events = audit.list(h.topic.id, "delegation", failed.id).events;
    assert.equal(events.filter(event => event.kind === "execution.failed").length, 1);
    assert.equal(events.some(event => event.kind === "review.started"), false);
    assert.equal(events.find(event => event.kind === "delegation.failed")?.data.failureCode, "stream_output_limit");
    assert.doesNotMatch(JSON.stringify(events), /private tool detail/);
  } finally { audit.close(); await h.close(); }
});

test("未提交草稿显式接续到新工作区，保留历史并重新执行审核与人工验收", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace("const content =", 'process.stderr.write("executor stopped"); process.exit(1);\nconst content ='));
    const failed = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.headCommit, undefined);
    const oldRoot = path.join(h.directory, "delegated-worktrees", failed.id);
    writeFileSync(path.join(oldRoot, "unfinished.ts"), "export const retained = true;\n");
    writeFileSync(path.join(oldRoot, "README.md"), "draft README\n");
    writeFileSync(path.join(oldRoot, "large-draft.txt"), "unfinished line\n".repeat(3000));
    git(oldRoot, ["add", "README.md"]);
    const oldIndex = readFileSync(path.resolve(oldRoot, git(oldRoot, ["rev-parse", "--git-path", "index"])));
    const oldStatus = git(oldRoot, ["status", "--porcelain=v1"]);
    const item = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    // 恢复后执行再次失败，草稿仍进入新工作区，可以再次显式接续。
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace("const content =", 'process.stdout.write(JSON.stringify({type:"result",result:"unauthorized",is_error:true})); process.exit(1);\nconst content ='));
    const firstResume = await h.manager.resume(failed.id, item.version);
    const interrupted = await waitForTerminal(h.manager, h.topic.id, firstResume.id);
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.headCommit, undefined);
    assert.equal(readFileSync(path.join(h.directory, "delegated-worktrees", interrupted.id, "unfinished.ts"), "utf8"), "export const retained = true;\n");
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT);
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace("const content =", `
if (readFileSync("unfinished.ts", "utf8") !== "export const retained = true;\\n") process.exit(7);
if (readFileSync("README.md", "utf8") !== "draft README\\n") process.exit(8);
const content =`));
    const current = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    const results = await Promise.allSettled([
      h.manager.resume(interrupted.id, current.version), h.manager.resume(interrupted.id, current.version),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const resumed = results.find(result => result.status === "fulfilled");
    assert(resumed?.status === "fulfilled");
    const approved = await waitForTerminal(h.manager, h.topic.id, resumed.value.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert(approved.headCommit);
    assert.equal(approved.resumedFromId, interrupted.id);
    assert.equal(approved.completionPolicy, "human");
    assert.equal(approved.acceptanceCriteria, failed.acceptanceCriteria);
    assert.equal(approved.executorAgentId, failed.executorAgentId);
    assert.equal(approved.supervisorAgentId, failed.supervisorAgentId);
    assert.equal(h.database.listWorkItems({ topicId: h.topic.id })[0]!.status, "in_progress");
    assert.equal(git(h.repositoryPath, ["rev-parse", "HEAD"]), failed.baseCommit);
    assert.equal(git(h.repositoryPath, ["status", "--porcelain=v1"]), "");
    assert.equal(git(oldRoot, ["status", "--porcelain=v1"]), oldStatus);
    assert.deepEqual(readFileSync(path.resolve(oldRoot, git(oldRoot, ["rev-parse", "--git-path", "index"]))), oldIndex);
    assert.equal(h.manager.list(h.topic.id).find(entry => entry.id === failed.id)?.status, "failed");
    const audit = new RuntimeAuditStore(h.databasePath, 5000);
    try {
      const events = audit.list(h.topic.id, "delegation", approved.id).events;
      assert.equal(events.find(event => event.kind === "delegation.resumed")?.data.recoveryMode, "workspace");
      assert.equal(events.find(event => event.kind === "delegation.resumed")?.data.restoredFiles, 4);
      assert(events.some(event => event.kind === "execution.started"));
      assert(events.some(event => event.kind === "review.completed"));
    } finally { audit.close(); }
  } finally { await h.close(); }
});

test("重启仅将未结束委派标为中断并追加一次证据，不自动重放", async () => {
  const h = await recoveryFixture();
  const store = new WorkItemDelegationStore(h.databasePath, 5000);
  const audit = new RuntimeAuditStore(h.databasePath, 5000);
  try {
    store.create({ id: "delegation-interrupted", topicId: h.topic.id, workItemId: h.item.id,
      supervisorAgentId: h.claude.id, executorAgentId: h.codex.id, permissionProfile: "workspace_write",
      completionPolicy: "human", acceptanceCriteria: "检查恢复证据", maxAttempts: 2, now: new Date().toISOString() });
    h.manager.initialize();
    h.manager.initialize();
    assert.equal(store.get("delegation-interrupted")?.failureCode, "interrupted");
    assert.equal(audit.list(h.topic.id, "delegation", "delegation-interrupted").events.length, 1);
    assert.equal(existsSync(h.codexLog), false);
    assert.equal(existsSync(h.claudeLog), false);
  } finally { audit.close(); store.close(); await h.close(); }
});

test("审核失败后从提交恢复，拒绝脏工作区与重复恢复，保留每次运行历史", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('const content =', `
if (prompt.includes("只返回一个 JSON 对象")) {
  process.stdout.write(JSON.stringify({ type: "result", result: "unauthorized", is_error: true }));
  process.exit(1);
}
const content =`));
    const started = h.start();
    const failed = await waitForTerminal(h.manager, h.topic.id, started.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureCode, "authentication_failed");
    assert(failed.headCommit);
    const changed = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    const oldWorktree = path.join(h.directory, "delegated-worktrees", failed.id);
    const uncommitted = path.join(oldWorktree, "unfinished.txt");
    writeFileSync(uncommitted, "preserve me");
    await assert.rejects(h.manager.resume(failed.id, changed.version), /未提交改动/u);
    assert.equal(readFileSync(uncommitted, "utf8"), "preserve me");
    rmSync(uncommitted);
    // 接续后的审核再次失败，最新委派仍应保留原提交，允许继续恢复。
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('const content =', 'process.stdout.write(JSON.stringify({type:"result",result:"unauthorized",is_error:true})); process.exit(1);\nconst content ='));
    const interruptedResume = await h.manager.resume(failed.id, changed.version);
    const failedAgain = await waitForTerminal(h.manager, h.topic.id, interruptedResume.id);
    assert.equal(failedAgain.headCommit, failed.headCommit);
    assert.equal(failedAgain.status, "failed");
    const resumableItem = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT);
    await assert.rejects(h.manager.resume(failed.id, h.item.version), /已更新/u);
    const results = await Promise.allSettled([
      h.manager.resume(failedAgain.id, resumableItem.version), h.manager.resume(failedAgain.id, resumableItem.version),
    ]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    const resumed = results.find(result => result.status === "fulfilled");
    assert(resumed?.status === "fulfilled");
    const approved = await waitForTerminal(h.manager, h.topic.id, resumed.value.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert.equal(approved.resumedFromId, failedAgain.id);
    assert.equal(approved.headCommit, failed.headCommit);
    assert.notEqual(approved.branchName, failed.branchName);
    assert.equal(h.manager.list(h.topic.id).find(entry => entry.id === failed.id)?.status, "failed");
    // 已有提交直接交回审核，不再次召唤写入 Agent。
    assert.equal(readFileSync(h.codexLog, "utf8").split("---CALL---").length - 1, 1);
    assert.equal(git(h.repositoryPath, ["status", "--porcelain=v1"]), "");
    const audit = new RuntimeAuditStore(h.databasePath, 5000);
    try {
      const oldEvents = audit.list(h.topic.id, "delegation", failed.id).events;
      const newEvents = audit.list(h.topic.id, "delegation", approved.id).events;
      assert(oldEvents.some(event => event.kind === "review.failed"));
      assert(newEvents.some(event => event.kind === "review.completed"));
      assert(newEvents.some(event => event.kind === "delegation.resumed"));
      assert(!newEvents.some(event => event.kind === "execution.started"));
    } finally { audit.close(); }
  } finally { await h.close(); }
});

test("执行期间的人工作答不被失败回写覆盖，活动委派禁止改权限或关闭议题", async () => {
  const h = await recoveryFixture();
  const gate = h.codexLog + ".release";
  try {
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', `
const gate = process.argv[2] + ".release";
while (!require("node:fs").existsSync(gate)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.stderr.write("unauthorized"); process.exit(1);
const content =`));
    const started = h.start();
    const deadline = Date.now() + 4000;
    while (!existsSync(h.codexLog) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert(existsSync(h.codexLog));
    assert.throws(() => h.router.updateAgent(h.codex.id, {
      displayName: h.codex.displayName, model: h.codex.model, mentionAlias: h.codex.mentionAlias,
      enabled: true, permissionProfile: "read_only", executionRole: "advisor",
    }), /活动 Run/u);
    assert.throws(() => h.database.closeTopicAsActor({ topicId: h.topic.id, actorId: "human" }), /任务委派/u);
    const item = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    const human = h.database.updateWorkItem({ topicId: h.topic.id, workItemId: item.id,
      status: "in_progress", expectedVersion: item.version, statusNote: "用户已接手排查，请保留本条说明", updatedByAlias: "human" });
    writeFileSync(gate, "continue");
    assert.equal((await waitForTerminal(h.manager, h.topic.id, started.id)).status, "failed");
    const finalItem = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    assert.equal(finalItem.version, human.version);
    assert.equal(finalItem.statusNote, human.statusNote);
    assert.equal(finalItem.updatedByActorId, "human");
  } finally { writeFileSync(gate, "continue"); await h.close(); }
});

test("只读审核的瞬态故障有限重试，写入阶段故障不自动重放", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('const content =', `
const marker = process.argv[2] + ".retried";
if (prompt.includes("只返回一个 JSON 对象") && !require("node:fs").existsSync(marker)) {
  writeFileSync(marker, "once");
  process.stdout.write(JSON.stringify({ type: "result", result: "service unavailable", is_error: true }));
  process.exit(1);
}
const content =`));
    const first = h.start();
    const approved = await waitForTerminal(h.manager, h.topic.id, first.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert.equal(readFileSync(h.claudeLog, "utf8").split("---CALL---").length - 1, 3);
    const audit = new RuntimeAuditStore(h.databasePath, 5000);
    try { assert.equal(audit.list(h.topic.id, "delegation", first.id).events.filter(e => e.kind === "review.started").length, 2); }
    finally { audit.close(); }
    const decision = h.database.getTopicDetail(h.topic.id, 100).decisions[0]!;
    const [item] = h.database.createWorkItems({ topicId: h.topic.id, decisionId: decision.id, items: [{ title: "写失败", details: "不能重放" }], createdByAlias: "human" });
    assert(item);
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', 'process.stderr.write("network unavailable"); process.exit(1);\nconst content ='));
    const second = h.manager.start({ topicId: h.topic.id, workItemId: item.id, expectedVersion: item.version, supervisorAgentId: h.claude.id, executorAgentId: h.codex.id, requestedPermission: "workspace_write" });
    const failed = await waitForTerminal(h.manager, h.topic.id, second.id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureCode, "transient_failure");
    assert.equal(readFileSync(h.codexLog, "utf8").split("---CALL---").length - 1, 2);
  } finally { await h.close(); }
});

for (const changeAgent of [false, true]) test(`Claude 回合暂停保留检查点并显式接续，指令${changeAgent ? "配置改变后重建" : "相同时复用"}`, async () => {
  const h = await recoveryFixture();
  try {
    const agent = h.router.updateAgent(h.claude.id, {
      displayName: h.claude.displayName, model: "test-model", mentionAlias: h.claude.mentionAlias,
      enabled: true, permissionProfile: "workspace_write", executionRole: "hybrid",
    });
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace("const content =", `
process.stdout.write(JSON.stringify({ type: "system", session_id: "private-executor-session" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "assistant", message: { id: "msg-1", content: [{ type: "tool_use", id: "tool-1", name: "Write", input: "private payload" }] } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 121, errors: ["private diagnostic"] }) + "\\n");
process.exit(1);
const content =`));
    const started = h.manager.start({ topicId: h.topic.id, workItemId: h.item.id, expectedVersion: h.item.version,
      supervisorAgentId: h.codex.id, executorAgentId: h.claude.id, requestedPermission: "workspace_write", completionPolicy: "human" });
    const failed = await waitForTerminal(h.manager, h.topic.id, started.id);
    assert.equal(failed.failureCode, "max_turns_exhausted");
    assert.equal(failed.execution?.phase, "execution");
    assert.equal(failed.execution?.turnsUsed, 121); assert.equal(failed.execution?.turnLimit, 120);
    assert.equal(failed.execution?.toolCalls, 1); assert.equal(failed.execution?.checkpointAvailable, true);
    assert.equal(failed.headCommit, undefined);
    assert.equal(readFileSync(h.claudeLog, "utf8").split("---CALL---").length - 1, 1, "写操作不自动重放");
    const originalPath = path.join(h.directory, "delegated-worktrees", failed.id, "implemented.txt");
    const original = readFileSync(originalPath, "utf8");
    const reopened = new WorkItemDelegationStore(h.databasePath, 5000);
    try {
      assert.equal(reopened.getPrivate(failed.id)?.executorSessionId, "private-executor-session");
      assert(reopened.getPrivate(failed.id)?.checkpoint?.brief?.fingerprint);
      assert.doesNotMatch(JSON.stringify(reopened.get(failed.id)), /private-executor-session|private payload|fingerprint|executorSessionId|supervisorSessionId/);
    } finally { reopened.close(); }
    if (changeAgent) h.router.updateAgent(agent.id, { displayName: agent.displayName, model: "another-model", mentionAlias: agent.mentionAlias,
      enabled: true, permissionProfile: "workspace_write", executionRole: "hybrid" });
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace("const content =", `
if (process.argv.includes("--resume")) process.exit(9);
const content =`));
    const item = h.database.listWorkItems({ topicId: h.topic.id })[0]!;
    const resumed = await h.manager.resume(failed.id, item.version);
    const approved = await waitForTerminal(h.manager, h.topic.id, resumed.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert(approved.headCommit);
    assert.equal(h.database.listWorkItems({ topicId: h.topic.id })[0]!.status, "in_progress", "审核通过仍等人工验收");
    assert.equal(readFileSync(originalPath, "utf8"), original);
    assert.equal(h.manager.list(h.topic.id).find(run => run.id === failed.id)?.status, "failed");
    assert.equal(git(h.repositoryPath, ["status", "--porcelain=v1"]), "");
    const audit = new RuntimeAuditStore(h.databasePath, 5000);
    try {
      const events = audit.list(h.topic.id, "delegation", resumed.id).events;
      assert.equal(events.some(event => event.kind === "brief.reused"), !changeAgent);
      assert.equal(events.some(event => event.kind === "brief.started"), changeAgent);
      assert(events.some(event => event.kind === "review.completed"));
      assert.doesNotMatch(JSON.stringify(events), /private-executor-session|private payload|private diagnostic/);
    } finally { audit.close(); }
  } finally { await h.close(); }
});


test("接续默认保留旧权限，显式提升受 Agent 上限约束且不改历史", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace("const content =", 'process.exit(1);\nconst content ='));
    const first = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    const version = () => h.database.listWorkItems({ topicId: h.topic.id })[0]!.version;
    await assert.rejects(h.manager.resume(first.id, version(), "danger_full_access"), /超过 Agent 当前上限/);
    assert.equal(h.manager.list(h.topic.id).length, 1);
    h.router.updateAgent(h.codex.id, { displayName: h.codex.displayName, model: h.codex.model || "test-model", mentionAlias: h.codex.mentionAlias,
      enabled: true, permissionProfile: "danger_full_access", executionRole: "hybrid" });
    const oldPermissionResume = await h.manager.resume(first.id, version());
    const second = await waitForTerminal(h.manager, h.topic.id, oldPermissionResume.id);
    assert.equal(second.permissionProfile, "workspace_write", "Agent 上限变高不能静默提升旧运行");
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace("const content =", `
if (prompt.includes("你是本次任务的 executor") && !process.argv.includes("--dangerously-bypass-approvals-and-sandbox")) process.exit(9);
const content =`));
    const explicit = await h.manager.resume(second.id, version(), "danger_full_access");
    const approved = await waitForTerminal(h.manager, h.topic.id, explicit.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert.equal(approved.permissionProfile, "danger_full_access");
    assert.equal(h.manager.list(h.topic.id).find(row => row.id === second.id)?.permissionProfile, "workspace_write");
    assert.equal(h.manager.list(h.topic.id).find(row => row.id === first.id)?.status, "failed");
    const audit = new RuntimeAuditStore(h.databasePath, 5000);
    try {
      const event = audit.list(h.topic.id, "delegation", explicit.id).events.find(e => e.kind === "delegation.resumed");
      assert.equal(event?.data.previousPermission, "workspace_write"); assert.equal(event?.data.permission, "danger_full_access");
      assert(audit.list(h.topic.id, "delegation", explicit.id).events.some(e => e.kind === "brief.started"), "权限变化后重新验证指令");
    } finally { audit.close(); }
  } finally { await h.close(); }
});

test("第二轮修正中断后接回已有提交和草稿，并保留上次审核意见", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('verdict: "approved", summary: "实现符合当前任务。", findings: []',
      'verdict: "changes_requested", summary: "需要补齐", findings: ["保留并修正已有边界测试"]'));
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', `
if (prompt.includes("上轮审核要求修正")) {
  writeFileSync("correction.ts", "export const correction = true;\\n");
  process.exit(1);
}
const content =`));
    const failed = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(failed.status, "failed"); assert.equal(failed.attempt, 2); assert(failed.headCommit);
    const oldRoot = path.join(h.directory, "delegated-worktrees", failed.id);
    const oldHead = git(oldRoot, ["rev-parse", "HEAD"]);
    const oldIndex = git(oldRoot, ["ls-files", "--stage"]);
    const oldDraft = readFileSync(path.join(oldRoot, "correction.ts"), "utf8");
    // 即使是修正接续，运行数据库也不能混入快照。
    writeFileSync(path.join(oldRoot, "private.sqlite"), "do not copy");
    const version = h.database.listWorkItems({ topicId: h.topic.id })[0]!.version;
    await assert.rejects(h.manager.resume(failed.id, version), /私密配置|运行数据/);
    rmSync(path.join(oldRoot, "private.sqlite"));
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT);
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', `
if (!prompt.includes("保留并修正已有边界测试") || !prompt.includes("上次独立审核结论")) process.exit(4);
if (readFileSync("correction.ts", "utf8") !== "export const correction = true;\\n") process.exit(5);
const content =`));
    const resumed = await h.manager.resume(failed.id, version);
    const approved = await waitForTerminal(h.manager, h.topic.id, resumed.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert(approved.headCommit); assert.notEqual(approved.headCommit, failed.headCommit);
    const newRoot = path.join(h.directory, "delegated-worktrees", resumed.id);
    assert.equal(git(newRoot, ["rev-parse", "HEAD^"]), failed.headCommit);
    assert.equal(readFileSync(path.join(newRoot, "correction.ts"), "utf8"), oldDraft);
    assert.equal(git(oldRoot, ["rev-parse", "HEAD"]), oldHead);
    assert.equal(git(oldRoot, ["ls-files", "--stage"]), oldIndex);
    assert.equal(readFileSync(path.join(oldRoot, "correction.ts"), "utf8"), oldDraft);
    assert.equal(h.database.listWorkItems({ topicId: h.topic.id })[0]!.status, "in_progress");
    assert.equal(h.manager.list(h.topic.id).find(entry => entry.id === failed.id)?.status, "failed");
    assert.doesNotMatch(JSON.stringify(approved.execution), /handoff|边界测试/);
  } finally { await h.close(); }
});

test("修正提交扫描失败不会撤销上一轮提交，也不暂存运行数据库", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('verdict: "approved", summary: "实现符合当前任务。", findings: []',
      'verdict: "changes_requested", summary: "需要修正", findings: ["fix"]'));
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', `
if (prompt.includes("上轮审核要求修正")) writeFileSync("runtime.sqlite", "private database");
const content =`));
    const failed = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(failed.status, "failed"); assert.equal(failed.attempt, 2); assert(failed.headCommit);
    assert.equal(failed.execution?.phase, "commit");
    const root = path.join(h.directory, "delegated-worktrees", failed.id);
    assert.equal(git(root, ["rev-parse", "HEAD"]), failed.headCommit);
    assert.equal(git(root, ["diff", "--cached", "--name-only"]), "");
    assert.equal(git(root, ["ls-files", "runtime.sqlite"]), "");
    assert.equal(readFileSync(path.join(root, "runtime.sqlite"), "utf8"), "private database");
  } finally { await h.close(); }
});

test("修订次数用尽保留专用暂停原因、提交和审核结论", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('verdict: "approved", summary: "实现符合当前任务。", findings: []',
      'verdict: "changes_requested", summary: "仍需修正", findings: ["remaining issue"]'));
    const failed = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(failed.failureCode, "review_revision_limit");
    assert(failed.headCommit); assert.match(failed.review ?? "", /remaining issue/);
    assert.equal(git(path.join(h.directory, "delegated-worktrees", failed.id), ["rev-parse", "HEAD"]), failed.headCommit);
  } finally { await h.close(); }
});

test("主动阶段交接保留剩余步骤，未完成不生成交付提交，接续后仍需审核", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const events =', `
const checkpointContent = "COUNCIL_CHECKPOINT\\n" + JSON.stringify({ completed: ["已写草稿"], validation: ["尚未运行测试"], remaining: ["补边界用例再验证"] });
const events =`).replace('text: content', 'text: checkpointContent'));
    const paused = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(paused.failureCode, "execution_checkpoint");
    assert.equal(paused.headCommit, undefined);
    assert.match(paused.summary ?? "", /补边界用例再验证/);
    assert.equal(h.database.listWorkItems({ topicId: h.topic.id })[0]!.status, "blocked");
    const root = path.join(h.directory, "delegated-worktrees", paused.id);
    assert.equal(git(root, ["rev-parse", "HEAD"]), paused.baseCommit);
    writeFileSync(h.codexScript, CODEX_SCRIPT.replace('const content =', 'if (!prompt.includes("补边界用例再验证")) process.exit(3);\nconst content ='));
    const resumed = await h.manager.resume(paused.id, h.database.listWorkItems({ topicId: h.topic.id })[0]!.version);
    const approved = await waitForTerminal(h.manager, h.topic.id, resumed.id);
    assert.equal(approved.status, "approved", approved.error ?? "");
    assert.equal(h.database.listWorkItems({ topicId: h.topic.id })[0]!.status, "in_progress");
  } finally { await h.close(); }
});

test("审核 blocked 不触发写入重试，也不把材料问题交给 executor 缩减报告", async () => {
  const h = await recoveryFixture();
  try {
    writeFileSync(h.claudeScript, CLAUDE_SCRIPT.replace('verdict: "approved", summary: "实现符合当前任务。", findings: []',
      'verdict: "blocked", summary: "cannot inspect all files", findings: []'));
    const failed = await waitForTerminal(h.manager, h.topic.id, h.start().id);
    assert.equal(failed.failureCode, "review_incomplete");
    assert(failed.headCommit);
    assert.equal(failed.attempt, 1);
    assert.equal(readFileSync(h.codexLog, "utf8").split("---CALL---").length - 1, 1);
  } finally { await h.close(); }
});
