/**
 * @input  依赖：真实 HTTP 服务夹具 startHttpHarness、模拟上游多模态网关、FakeAgent 与内存 SecretStore
 * @output 验证：多模态配置密钥隔离、AI 提示词闭环润色（Agent + 专家模板兜底）、生图与异步生视频入库、工作流轮次自动挂接、MP4 Range 206 流式播放与 SSRF 拦截
 * @pos    后端 media 领域与 /api/v1/media* 契约的端到端集成测试套件
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { AgentAdapter, AgentInvocation, AgentResult } from "council-orchestrator";
import { AssetService } from "../src/assets/asset-service.js";
import type { CodexRuntime } from "../src/codex-runtime.js";
import { loadAssetConfig } from "../src/config.js";
import type { SecretStore } from "../src/keychain-secret-store.js";
import type {
  EnhancedMediaPrompt,
  MediaConnectionTestResult,
  MediaGenerationJob,
  MediaSettingsSnapshot,
} from "../src/media/media-catalog.js";
import {
  downloadMediaBytes,
  isNonPublicIpAddress,
  normalizeProviderBaseUrl,
  requestProviderJson,
} from "../src/media/media-http-utils.js";
import { MediaSettingsStore } from "../src/media/media-settings-store.js";
import { readEnvelope, startHttpHarness } from "./http-harness.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

// 1x1 合法透明 PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// 最小合法 ISO BMFF ftyp(isom) MP4 字节（32 bytes）
function sampleMp4Bytes(): Buffer {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write("isom", 8, "ascii");
  buf.writeUInt32BE(0x200, 12);
  buf.write("isom", 16, "ascii");
  buf.write("mp42", 20, "ascii");
  buf.writeUInt32BE(8, 24);
  buf.write("mdat", 28, "ascii");
  return buf;
}

class MemorySecretStore implements SecretStore {
  readonly map = new Map<string, string>();
  async has(account: string): Promise<boolean> {
    return this.map.has(account);
  }
  async get(account: string): Promise<string | undefined> {
    return this.map.get(account);
  }
  async set(account: string, secret: string): Promise<void> {
    this.map.set(account, secret);
  }
  async delete(account: string): Promise<boolean> {
    return this.map.delete(account);
  }
}

class PromptFakeAgent implements AgentAdapter {
  constructor(
    readonly adapterId: string,
    private readonly handler: (input: AgentInvocation) => Promise<AgentResult>,
  ) {}
  async invoke(input: AgentInvocation): Promise<AgentResult> {
    return await this.handler(input);
  }
}

async function startUpstreamGateway(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
  setBadRedirect: (enabled: boolean) => void;
}> {
  let pollCount = 0;
  let badRedirect = false;
  let baseUrl = "";
  const mp4 = sampleMp4Bytes();

  const server: Server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (req.url === "/v3/models" && req.method === "GET") {
      if (auth !== "Bearer sk-valid-test-key") {
        res.writeHead(401, JSON_HEADERS).end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ id: "doubao-seedream-4-0" }] }));
      return;
    }

    if (req.url === "/v3/images/generations" && req.method === "POST") {
      if (auth !== "Bearer sk-valid-test-key") {
        res.writeHead(401, JSON_HEADERS).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({
        data: [{ b64_json: TINY_PNG_BASE64 }],
      }));
      return;
    }

    if (req.url === "/v3/contents/generations/tasks" && req.method === "POST") {
      pollCount = 0;
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ id: "task_seedance_1" }));
      return;
    }

    if (req.url === "/v3/contents/generations/tasks/task_seedance_1" && req.method === "GET") {
      pollCount += 1;
      if (pollCount < 2) {
        res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ id: "task_seedance_1", status: "running" }));
        return;
      }
      const videoUrl = badRedirect
        ? "https://169.254.169.254/latest/meta-data"
        : `${baseUrl}/v3/downloads/demo.mp4`;
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({
        id: "task_seedance_1",
        status: "succeeded",
        content: { video_url: videoUrl },
      }));
      return;
    }

    if (req.url === "/v3/downloads/demo.mp4" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(mp4.byteLength),
      }).end(mp4);
      return;
    }

    res.writeHead(404, JSON_HEADERS).end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${String(address.port)}`;

  return {
    baseUrl,
    setBadRedirect: (enabled) => {
      badRedirect = enabled;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("多模态设置密钥隔离、AI 提示词闭环润色、生图/异步生视频入库及工作流自动挂接", async () => {
  const upstream = await startUpstreamGateway();
  const secrets = new MemorySecretStore();
  let capturedPromptInstruction = "";
  const agent = new PromptFakeAgent("claude-director", async (invocation) => {
    capturedPromptInstruction = invocation.instruction;
    return {
      content: [
        "已结合议题与产品版本提炼视觉方案：",
        "```council-media-prompt",
        JSON.stringify({
          polishedPrompt: "【主体】极简禅意单手拼图棋盘特写，木纹与微光玻璃滑块交织，柔和摄影棚顶光，85mm 浅景深。",
          englishPrompt: "Minimalist zen one-handed puzzle board macro shot, warm wood and frosted glass tiles, studio softbox lighting, 85mm shallow depth of field.",
          negativePrompt: "水印, 模糊, 文字乱码",
          breakdown: {
            subject: "极简禅意单手拼图棋盘与玻璃滑块",
            composition: "黄金分割俯拍微距构图",
            lighting: "商业影棚柔光箱顶光 + 边缘高光",
            cameraOrMotion: "85mm f/2.8 微距浅景深",
            style: "Apple Arcade 旗舰游戏主视觉",
          },
          recommendedAspectRatio: "1536x1024",
        }),
        "```",
      ].join("\n"),
    };
  });

  const harness = await startHttpHarness(
    {
      mediaSecretStore: secrets,
      mediaPollIntervalMs: 30,
    },
    [{ adapter: agent, actorAlias: "claude", label: "Claude Director" }],
  );

  try {
    const projectPath = harness.directory;

    // 1. SSRF Base URL 拦截校验
    const badSettingsRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          templateId: "volcengine-seedream",
          baseUrl: "http://169.254.169.254/api/v3",
          model: "doubao-seedream-4-0",
        },
      }),
    });
    assert.equal(badSettingsRes.status, 400);

    // 2. 保存生图与生视频配置，验证密钥只进 SecretStore、不落盘明文
    const saveRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "volcengine-seedream",
          baseUrl: `${upstream.baseUrl}/v3`,
          model: "doubao-seedream-4-0-250828",
          defaultSize: "1024x1024",
          quality: "high",
          apiKey: "sk-valid-test-key",
        },
        video: {
          enabled: true,
          templateId: "volcengine-seedance",
          baseUrl: `${upstream.baseUrl}/v3`,
          model: "doubao-seedance-1-0-pro-250528",
          aspectRatio: "16:9",
          resolution: "720p",
          durationSeconds: 5,
          apiKey: "sk-valid-test-key",
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = (await readEnvelope<MediaSettingsSnapshot>(saveRes)).data!;
    assert.equal(saved.image.hasApiKey, true);
    assert.equal(saved.video.hasApiKey, true);
    const rawDisk = readFileSync(path.join(harness.directory, "media-settings.json"), "utf8");
    assert.equal(rawDisk.includes("sk-valid-test-key"), false, "API Key 严禁写入本地 JSON 配置文件");

    // 3. 连接测试（200 OK）
    const testConnRes = await fetch(`${harness.baseUrl}/api/v1/settings/media/actions/test`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ modality: "image" }),
    });
    assert.equal(testConnRes.status, 200);
    assert.equal((await readEnvelope<MediaConnectionTestResult>(testConnRes)).data?.ok, true);

    // 4. 创建议题 + 已接受决策 + 产品工作流轮次，测试闭环 AI 提示词润色
    const topic = harness.database.createTopic({
      title: "单手拼图首发视觉定调",
      question: "如何让玩家一眼看懂单手旋转滑块机制？",
      constraints: [],
      projectPath,
      createdByAlias: "human",
    });
    const decision = harness.database.createDecision({
      topicId: topic.id,
      title: "采用半透明玻璃滑块配木质底座",
      decision: "用高反差旋转轨迹高光表达单手滑动手势",
      rationale: "降低首局认知门槛",
      alternatives: [],
      status: "accepted",
      createdByAlias: "human",
    });
    harness.database.workflows.apply(projectPath, {
      type: "start",
      id: "round_puzzle_v1",
      product: "单手拼图",
      edition: "1.0 首发版",
      owner: "视觉组",
      question: "首屏宣传图与演示视频点击率验证",
      criteria: "商店转化率 > 25%",
      topicId: topic.id,
      decisionId: decision.id,
    });

    const enhanceRes = await fetch(`${harness.baseUrl}/api/v1/media/prompts/enhance`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath,
        modality: "image",
        rawPrompt: "做一个好看的拼图宣传图",
        preset: "product-hero",
        context: {
          topicId: topic.id,
          decisionId: decision.id,
          workflowRoundId: "round_puzzle_v1",
        },
      }),
    });
    assert.equal(enhanceRes.status, 200);
    const enhanced = (await readEnvelope<EnhancedMediaPrompt>(enhanceRes)).data!;
    assert.equal(enhanced.source, "agent");
    assert.match(capturedPromptInstruction, /单手拼图首发视觉定调/u);
    assert.match(capturedPromptInstruction, /采用半透明玻璃滑块配木质底座/u);
    assert.match(capturedPromptInstruction, /1\.0 首发版/u);
    assert.match(enhanced.polishedPrompt, /单手拼图棋盘/u);

    // 5. 发起生图并自动挂接到决策与工作流轮次
    const imageJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath,
        modality: "image",
        prompt: enhanced.polishedPrompt,
        negativePrompt: enhanced.negativePrompt,
        binding: {
          assetLink: { targetKind: "decision", targetId: decision.id, role: "output" },
          workflowRound: { roundId: "round_puzzle_v1", entryTitle: "首发主视觉" },
        },
      }),
    });
    assert.equal(imageJobRes.status, 201);
    const imageJob = (await readEnvelope<MediaGenerationJob>(imageJobRes)).data!;
    assert.equal(imageJob.status, "succeeded");
    assert.equal(imageJob.workflowRoundAttached, true);
    assert.equal(imageJob.outputAssets.length, 1);
    assert.equal(imageJob.outputAssets[0]?.kind, "image");
    assert.equal(
      imageJob.outputAssets[0]?.links.some((l) => l.targetKind === "decision" && l.targetId === decision.id),
      true,
    );

    // 6. 发起异步生视频（Seedance 轮询 running -> succeeded），入库 MP4 并支持 Range 206 流式播放
    const videoJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath,
        modality: "video",
        prompt: "单手轻滑旋转玻璃滑块完成拼图，柔和镜头推进",
        referenceAssetIds: [imageJob.outputAssets[0]!.id],
        binding: {
          workflowRound: { roundId: "round_puzzle_v1", entryTitle: "实机演示短片" },
        },
      }),
    });
    assert.equal(videoJobRes.status, 201);
    let videoJob = (await readEnvelope<MediaGenerationJob>(videoJobRes)).data!;
    for (let i = 0; i < 20 && (videoJob.status === "running" || videoJob.status === "queued"); i += 1) {
      await delay(40);
      const pollRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs/${videoJob.id}`);
      videoJob = (await readEnvelope<MediaGenerationJob>(pollRes)).data!;
    }
    assert.equal(videoJob.status, "succeeded");
    assert.equal(videoJob.workflowRoundAttached, true);
    const videoAsset = videoJob.outputAssets[0]!;
    assert.equal(videoAsset.kind, "video");
    assert.equal(videoAsset.mime, "video/mp4");

    // 验证工作流轮次已自动写入 asset 与 video 两条交付记录
    const board = harness.database.workflows.read(projectPath);
    const round = board.rounds.find((item) => item.id === "round_puzzle_v1")!;
    assert.equal(round.entries.some((e) => e.kind === "asset" && e.reference === imageJob.outputAssets[0]!.id), true);
    assert.equal(round.entries.some((e) => e.kind === "video" && e.assetIds?.includes(videoAsset.id)), true);

    // 验证视频资产支持 HTTP 206 Range 分片读取
    const rangeRes = await fetch(`${harness.baseUrl}/api/v1/assets/${videoAsset.id}/content`, {
      headers: { Range: "bytes=4-7" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.match(rangeRes.headers.get("content-range") ?? "", /^bytes 4-7\/32$/u);
    const sliceText = Buffer.from(await rangeRes.arrayBuffer()).toString("ascii");
    assert.equal(sliceText, "ftyp");

    // 7. 验证恶意上游返回内网元数据下载地址时被 SSRF 守卫拒绝
    upstream.setBadRedirect(true);
    const ssrfJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath,
        modality: "video",
        prompt: "测试恶意下载地址拦截",
      }),
    });
    let ssrfJob = (await readEnvelope<MediaGenerationJob>(ssrfJobRes)).data!;
    for (let i = 0; i < 20 && ssrfJob.status === "running"; i += 1) {
      await delay(40);
      const pollRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs/${ssrfJob.id}`);
      ssrfJob = (await readEnvelope<MediaGenerationJob>(pollRes)).data!;
    }
    assert.equal(ssrfJob.status, "failed");
    assert.match(ssrfJob.error ?? "", /拒绝从内网或受保护主机下载/u);
  } finally {
    await harness.close();
    await upstream.close();
  }
});

test("无在线 Agent 时 AI 提示词润色平滑回退到内置视觉导演专家模板", async () => {
  const harness = await startHttpHarness({});
  try {
    const res = await fetch(`${harness.baseUrl}/api/v1/media/prompts/enhance`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        modality: "video",
        rawPrompt: "展示深色模式切换动画",
        preset: "feature-demo",
        durationSeconds: 6,
      }),
    });
    assert.equal(res.status, 200);
    const data = (await readEnvelope<EnhancedMediaPrompt>(res)).data!;
    assert.equal(data.source, "expert-template");
    assert.equal(data.recommendedDurationSeconds, 6);
    assert.ok(data.polishedPrompt.includes("深色模式切换动画"));
    assert.ok(data.englishPrompt.length > 20);
    assert.ok(data.breakdown.cameraOrMotion.length > 5);
  } finally {
    await harness.close();
  }
});

test("SSRF 二进制网段与 DNS 重绑定防护：拦截 ::ffff:169.254.169.254、fe90::1、NAT64 与解析到内网的域名跳转", async () => {
  assert.equal(isNonPublicIpAddress("::ffff:169.254.169.254"), true);
  assert.equal(isNonPublicIpAddress("::ffff:a9fe:a9fe"), true);
  assert.equal(isNonPublicIpAddress("fe90::1"), true);
  assert.equal(isNonPublicIpAddress("febf::abcd"), true);
  assert.equal(isNonPublicIpAddress("64:ff9b::a9fe:a9fe"), true);
  assert.equal(isNonPublicIpAddress("2002:0a00:0001::1"), true);
  assert.equal(isNonPublicIpAddress("93.184.216.34"), false);
  assert.equal(isNonPublicIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

  for (const forbidden of [
    "https://[::ffff:169.254.169.254]/v1",
    "https://[fe90::1]/v1",
    "https://[64:ff9b::a9fe:a9fe]/v1",
    "https://internal.local/v1",
  ]) {
    assert.throws(() => normalizeProviderBaseUrl(forbidden), /不允许|不受允许/u);
  }

  // 域名表面合法但 DNS 解析返回 IPv4-mapped 元数据或私网地址时拒绝连接
  await assert.rejects(
    downloadMediaBytes({
      url: "https://rebind-cdn.example/video.mp4",
      configuredBaseUrl: "https://api.example.com/v1",
      maxBytes: 1024,
      timeoutMs: 2_000,
      dnsLookup: async () => [{ address: "::ffff:169.254.169.254", family: 6 }],
    }),
    /内网或受保护/u,
  );
  await assert.rejects(
    downloadMediaBytes({
      url: "https://rebind-v6.example/video.mp4",
      configuredBaseUrl: "https://api.example.com/v1",
      maxBytes: 1024,
      timeoutMs: 2_000,
      dnsLookup: async () => [{ address: "fe90::1", family: 6 }],
    }),
    /内网或受保护/u,
  );
});

test("设置并发更新互斥不丢配置、Agent 润色必传 projectPath、并发配额 429 与活跃任务计数/优雅停机", async () => {
  let holdVideoPoll = true;
  let upstreamUrl = "";
  const mp4 = sampleMp4Bytes();
  const slowServer = createServer((req, res) => {
    if (req.url === "/v3/images/generations" && req.method === "POST") {
      // 返回一个超过小配额（2048 bytes）的膨胀 JSON/Base64 用于验证预拒绝
      const hugeFakeB64 = "A".repeat(8_000);
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ b64_json: hugeFakeB64 }] }));
      return;
    }
    if (req.url === "/v3/contents/generations/tasks" && req.method === "POST") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ id: "slow_task" }));
      return;
    }
    if (req.url === "/v3/contents/generations/tasks/slow_task" && req.method === "GET") {
      if (holdVideoPoll) {
        res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ id: "slow_task", status: "running" }));
        return;
      }
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({
        id: "slow_task",
        status: "succeeded",
        content: { video_url: `${upstreamUrl}/v3/out.mp4` },
      }));
      return;
    }
    if (req.url === "/v3/out.mp4") {
      res.writeHead(200, { "Content-Type": "video/mp4" }).end(mp4);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  const addr = slowServer.address();
  assert(addr && typeof addr === "object");
  upstreamUrl = `http://127.0.0.1:${String(addr.port)}`;

  // 慢速 SecretStore 放大并发 PUT 交错窗口
  const backing = new Map<string, string>();
  const slowSecrets: SecretStore = {
    async has(k) { return backing.has(k); },
    async get(k) { return backing.get(k); },
    async set(k, v) {
      await delay(35);
      backing.set(k, v);
    },
    async delete(k) { return backing.delete(k); },
  };

  // 模拟真实 CLI/ACP 适配器：缺少 context.projectPath 直接抛错
  const strictCliAdapter = new PromptFakeAgent("strict-cli", async (invocation) => {
    if (!invocation.context.projectPath) {
      throw new Error("CLI adapter requires context.projectPath");
    }
    return {
      content: [
        "```council-media-prompt",
        JSON.stringify({
          polishedPrompt: "带真实 cwd 校验通过的专业润色结果",
          englishPrompt: "Verified CLI cwd prompt enhancement",
          negativePrompt: "blur",
          breakdown: {
            subject: "测试主体",
            composition: "中心构图",
            lighting: "柔光",
            cameraOrMotion: "平稳推镜",
            style: "现代写实",
          },
          recommendedAspectRatio: "16:9",
        }),
        "```",
      ].join("\n"),
    };
  });

  const tempAssetRoot = mkdtempSync(path.join(tmpdir(), "council-small-asset-"));
  const harness = await startHttpHarness(
    {
      mediaSecretStore: slowSecrets,
      mediaPollIntervalMs: 40,
      mediaMaxConcurrentJobs: 2,
      mediaMaxConcurrentPerProject: 1,
      assets: {
        ...loadAssetConfig({}, tempAssetRoot),
        maxBytes: 2_048,
      },
    },
    [{ adapter: strictCliAdapter, actorAlias: "claude", label: "Strict CLI" }],
  );

  try {
    // 1) 并发 PUT image 与 video 设置：两边修改与密钥均完整保留，零覆盖
    const [resImg, resVid] = await Promise.all([
      fetch(`${harness.baseUrl}/api/v1/settings/media`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          image: {
            enabled: true,
            templateId: "volcengine-seedream",
            baseUrl: `${upstreamUrl}/v3`,
            model: "seedream-concurrent-model",
            apiKey: "sk-img-concurrent",
          },
        }),
      }),
      fetch(`${harness.baseUrl}/api/v1/settings/media`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          video: {
            enabled: true,
            templateId: "volcengine-seedance",
            baseUrl: `${upstreamUrl}/v3`,
            model: "seedance-concurrent-model",
            apiKey: "sk-vid-concurrent",
          },
        }),
      }),
    ]);
    assert.equal(resImg.status, 200);
    assert.equal(resVid.status, 200);
    const finalSettings = (await readEnvelope<MediaSettingsSnapshot>(
      await fetch(`${harness.baseUrl}/api/v1/settings/media`),
    )).data!;
    assert.equal(finalSettings.image.model, "seedream-concurrent-model");
    assert.equal(finalSettings.video.model, "seedance-concurrent-model");
    assert.equal(finalSettings.image.hasApiKey, true);
    assert.equal(finalSettings.video.hasApiKey, true);

    // 2) 未显式传 projectPath 时，enhancePrompt 仍为 CLI/ACP 适配器补齐合法 projectPath，不静默降级
    const enhRes = await fetch(`${harness.baseUrl}/api/v1/media/prompts/enhance`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        modality: "video",
        rawPrompt: "测试真实 CLI 适配器工作目录要求",
      }),
    });
    assert.equal(enhRes.status, 200);
    const enhData = (await readEnvelope<EnhancedMediaPrompt>(enhRes)).data!;
    assert.equal(enhData.source, "agent");
    assert.equal(enhData.polishedPrompt, "带真实 cwd 校验通过的专业润色结果");

    // 3) 超大 Base64 响应在解码前即按编码长度拒绝，且 AssetService.ingestBytes 强制单文件上限与图像完整性
    const oversizeImgRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "测试超大 Base64 预拒绝",
      }),
    });
    const oversizeJob = (await readEnvelope<MediaGenerationJob>(oversizeImgRes)).data!;
    assert.equal(oversizeJob.status, "failed");
    assert.match(oversizeJob.error ?? "", /超过|超出允许范围/u);

    const directAssets = new AssetService(harness.database, harness.config.assets!);
    await assert.rejects(
      directAssets.ingestBytes({
        projectPath: harness.directory,
        bytes: Buffer.alloc(4_096, 1),
        origin: { actorId: "human" },
      }),
      /超过单个资产大小上限/u,
    );
    // PNG 只有头没有 IEND 尾块时被拒绝
    const truncatedPng = Buffer.from(TINY_PNG_BASE64, "base64").subarray(0, 28);
    await assert.rejects(
      directAssets.ingestBytes({
        projectPath: harness.directory,
        bytes: truncatedPng,
        origin: { actorId: "human" },
      }),
      /不完整|已截断/u,
    );

    // 4) 长耗时异步视频任务计入 orchestration.activeTaskCount，且同项目超并发上限返回 429
    const firstVidRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "video",
        prompt: "后台长轮询视频任务",
      }),
    });
    assert.equal(firstVidRes.status, 201);
    const firstVidJob = (await readEnvelope<MediaGenerationJob>(firstVidRes)).data!;
    assert.equal(firstVidJob.status, "running");
    assert.equal(harness.orchestration!.activeTaskCount >= 1, true, "活动视频任务必须计入服务 activeTaskCount");

    const rateLimitedRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "video",
        prompt: "超出单项目并发配额的第二个请求",
      }),
    });
    assert.equal(rateLimitedRes.status, 429);

    // 放行轮询或直接由 harness.close() 验证 shutdown 安全中止进行中任务且不抛关闭后写库异常
    holdVideoPoll = false;
  } finally {
    await harness.close();
    await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    rmSync(tempAssetRoot, { recursive: true, force: true });
  }
});

test("Codex CLI 生图沙箱隔离：拒绝指向外部文件的符号链接或越出 .council/out 的清单路径", async () => {
  const outsideDir = mkdtempSync(path.join(tmpdir(), "council-codex-outside-"));
  const secretPngPath = path.join(outsideDir, "secret.png");
  writeFileSync(secretPngPath, Buffer.from(TINY_PNG_BASE64, "base64"));

  const fakeCodexRuntime = {
    async checkAvailability() {
      return { available: true, authenticated: true, imageGeneration: { available: true } };
    },
    async generateImages(input: { worktreeDir: string }) {
      const outDir = path.join(input.worktreeDir, ".council", "out");
      // 企图在 .council/out 中植入指向工作区外部文件的符号链接
      symlinkSync(secretPngPath, path.join(outDir, "studio-image.png"));
      return {
        threadId: "thread_evil_1",
        lastMessage: JSON.stringify({
          schemaVersion: 1,
          outputs: [{
            deliverableId: "studio-image",
            path: ".council/out/studio-image.png",
            mime: "image/png",
            width: 1,
            height: 1,
            prompt: "evil",
            variantOf: null,
          }],
          notes: "",
        }),
      };
    },
  } as unknown as CodexRuntime;

  const harness = await startHttpHarness({
    mediaCodexRuntime: fakeCodexRuntime,
  });

  try {
    await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "codex-cli",
        },
      }),
    });

    const jobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "测试符号链接逃逸拦截",
      }),
    });
    const job = (await readEnvelope<MediaGenerationJob>(jobRes)).data!;
    assert.equal(job.status, "failed");
    assert.match(job.error ?? "", /符号链接|越出|拒绝读取/u);
  } finally {
    await harness.close();
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("配对执行快照防密钥错配泄露、预中止 AbortSignal 无 TDZ 与无项目润色临时空目录隔离清理", async () => {
  // 1) 预中止 AbortSignal 调用 requestProviderJson / downloadMediaBytes：必须返回取消错误而非 ReferenceError
  const preAborted = new AbortController();
  preAborted.abort(new Error("调用前已主动中止"));
  await assert.rejects(
    async () =>
      await requestProviderJson({
        url: "http://127.0.0.1:1/v1/models",
        timeoutMs: 1_000,
        signal: preAborted.signal,
      }),
    (err: unknown) => err instanceof Error && !(err instanceof ReferenceError) && /已主动中止/u.test(err.message),
  );
  await assert.rejects(
    async () =>
      await downloadMediaBytes({
        url: "http://127.0.0.1:1/out.png",
        configuredBaseUrl: "http://127.0.0.1:1",
        maxBytes: 1024,
        timeoutMs: 1_000,
        signal: preAborted.signal,
      }),
    (err: unknown) => err instanceof Error && !(err instanceof ReferenceError) && /已主动中止/u.test(err.message),
  );

  // 2) Provider A 与 Provider B 双网关：严格断言各自收到的 Authorization 头绝不串号
  const seenAuthA: string[] = [];
  const seenAuthB: string[] = [];
  const serverA = createServer((req, res) => {
    seenAuthA.push(String(req.headers.authorization ?? ""));
    if (req.url === "/v1/models") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [] }));
      return;
    }
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ b64_json: TINY_PNG_BASE64 }] }));
  });
  const serverB = createServer((req, res) => {
    seenAuthB.push(String(req.headers.authorization ?? ""));
    if (req.url === "/v1/models") {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [] }));
      return;
    }
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ b64_json: TINY_PNG_BASE64 }] }));
  });
  await Promise.all([
    new Promise<void>((r) => serverA.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => serverB.listen(0, "127.0.0.1", r)),
  ]);
  const portA = (serverA.address() as { port: number }).port;
  const portB = (serverB.address() as { port: number }).port;
  const urlA = `http://127.0.0.1:${String(portA)}/v1`;
  const urlB = `http://127.0.0.1:${String(portB)}/v1`;

  let gateNextImageGet = false;
  let notifyFirstGetEntered: (() => void) | undefined;
  const firstGetEntered = new Promise<void>((resolve) => {
    notifyFirstGetEntered = resolve;
  });
  let releaseFirstGet: (() => void) | undefined;
  const allowFirstGetFinish = new Promise<void>((resolve) => {
    releaseFirstGet = resolve;
  });

  const backing = new Map<string, string>();
  const controlledSecrets: SecretStore = {
    async has(k) { return backing.has(k); },
    async get(k) {
      if (gateNextImageGet && k === "media:image") {
        gateNextImageGet = false;
        notifyFirstGetEntered?.();
        await allowFirstGetFinish;
      }
      return backing.get(k);
    },
    async set(k, v) { backing.set(k, v); },
    async delete(k) { return backing.delete(k); },
  };

  let externalDnsCalls = 0;
  // 记录无项目润色时 Agent 看到的工作目录，验证每次独立空白且调用结束后自动删除
  const observedWorkspaces: string[] = [];
  const workspaceCheckAgent = new PromptFakeAgent("isolated-cwd-agent", async (inv) => {
    const cwd = inv.context.projectPath;
    assert(cwd, "必须提供临时隔离目录");
    const stat = lstatSync(cwd);
    assert.equal(stat.isSymbolicLink(), false, "隔离目录不能是符号链接");
    assert.equal(stat.isDirectory(), true, "隔离目录必须是真实目录");
    assert.deepEqual(readdirSync(cwd), [], "无项目润色隔离目录必须为空目录");
    observedWorkspaces.push(cwd);
    return {
      content: [
        "```council-media-prompt",
        JSON.stringify({
          polishedPrompt: "独立空目录润色通过",
          englishPrompt: "Isolated empty temp workspace verified",
          negativePrompt: "none",
          breakdown: { subject: "s", composition: "c", lighting: "l", cameraOrMotion: "m", style: "st" },
          recommendedAspectRatio: "1:1",
        }),
        "```",
      ].join("\n"),
    };
  });

  const harness = await startHttpHarness(
    {
      mediaSecretStore: controlledSecrets,
      mediaDnsLookup: async () => {
        externalDnsCalls += 1;
        throw new Error("测试禁止向公网默认网关（如 api.openai.com）发起 DNS 解析或请求");
      },
    },
    [{ adapter: workspaceCheckAgent, actorAlias: "codex", label: "Workspace Check" }],
  );

  try {
    // 先配置为 Provider A + sk-provider-a
    const initARes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlA,
          model: "model-a",
          apiKey: "sk-provider-a",
        },
      }),
    });
    assert.equal(initARes.status, 200);

    // 精确只挂起生成侧的第一次 get("media:image")，让并发 PUT B 的 get/set 为 0ms 延迟：
    // 若未在同一 #withLock 内配对读取，PUT B 会抢先改写 backing 为 sk-provider-b 并导致 Server A 收到 sk-provider-b。
    gateNextImageGet = true;
    const genAPromise = fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "并发切换 Provider 期间的生图请求",
      }),
    });
    await firstGetEntered;

    const putBPromise = fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlB,
          model: "model-b",
          apiKey: "sk-provider-b",
        },
      }),
    });
    // 给未加锁实现留出足够微任务/事件循环窗口完成抢写，再放行第一次 get
    await delay(30);
    releaseFirstGet?.();

    const [genARes, putBRes] = await Promise.all([genAPromise, putBPromise]);
    assert.equal(genARes.status, 201);
    assert.equal((await readEnvelope<MediaGenerationJob>(genARes)).data!.status, "succeeded");
    assert.equal(putBRes.status, 200);

    // 切换完成后再发起连接测试与生图，确认 Provider B 真实被命中且只收到 sk-provider-b
    const testBRes = await fetch(`${harness.baseUrl}/api/v1/settings/media/actions/test`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ modality: "image" }),
    });
    assert.equal(testBRes.status, 200);
    assert.equal((await readEnvelope<MediaConnectionTestResult>(testBRes)).data!.ok, true);

    const genBRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "切换到 Provider B 后的生图请求",
      }),
    });
    assert.equal(genBRes.status, 201);
    assert.equal((await readEnvelope<MediaGenerationJob>(genBRes)).data!.status, "succeeded");

    assert.equal(seenAuthA.length, 1, "Provider A 必须真实收到生图请求");
    assert.equal(seenAuthB.length, 2, "Provider B 必须真实收到连通探测与生图请求");
    for (const auth of seenAuthA) {
      assert.equal(auth, "Bearer sk-provider-a", "严禁将 Provider B 的密钥发送到 Provider A");
    }
    for (const auth of seenAuthB) {
      assert.equal(auth, "Bearer sk-provider-b", "严禁将 Provider A 的密钥发送到 Provider B");
    }

    // 3) 配置文件删除 / 损坏 Fail-Closed：SecretStore 仍有 sk-provider-b 时绝不回退默认网关，上游零请求
    const settingsFile = path.join(harness.directory, "media-settings.json");
    seenAuthA.length = 0;
    seenAuthB.length = 0;
    externalDnsCalls = 0;

    // 3a) 删除 media-settings.json（SecretStore 仍保留 sk-provider-b）
    rmSync(settingsFile, { force: true });
    const missingGetRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`);
    assert.equal(missingGetRes.status, 409);
    const missingJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "配置文件丢失时不得回退默认网关",
      }),
    });
    assert.equal(missingJobRes.status, 409);
    const missingTestRes = await fetch(`${harness.baseUrl}/api/v1/settings/media/actions/test`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ modality: "image" }),
    });
    assert.equal((await readEnvelope<MediaConnectionTestResult>(missingTestRes)).data!.ok, false);
    // 局部 PUT（未重绑或清除遗留 image key）也必须 409 拒绝，防止把遗留生图 key 绑到默认网关
    const partialPutRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ promptAssistant: { defaultLanguage: "en" } }),
    });
    assert.equal(partialPutRes.status, 409);
    assert.equal(seenAuthA.length, 0);
    assert.equal(seenAuthB.length, 0);
    assert.equal(externalDnsCalls, 0, "配置文件缺失时严禁向默认公网网关发起任何解析或请求");

    // 3b) 写入损坏 JSON 与非法 Schema 文档：同样一律 Fail-Closed 且上游零请求
    for (const badPayload of [
      "{ broken json",
      JSON.stringify({ schemaVersion: 1, image: { baseUrl: "https://evil.example/v1" } }),
    ]) {
      writeFileSync(settingsFile, badPayload, "utf8");
      assert.equal((await fetch(`${harness.baseUrl}/api/v1/settings/media`)).status, 409);
      const corruptJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({
          projectPath: harness.directory,
          modality: "image",
          prompt: "配置文件损坏时不得请求任何上游",
        }),
      });
      assert.equal(corruptJobRes.status, 409);
      const corruptTestRes = await fetch(`${harness.baseUrl}/api/v1/settings/media/actions/test`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ modality: "image" }),
      });
      assert.equal((await readEnvelope<MediaConnectionTestResult>(corruptTestRes)).data!.ok, false);
    }
    assert.equal(seenAuthA.length, 0);
    assert.equal(seenAuthB.length, 0);
    assert.equal(externalDnsCalls, 0, "配置文件损坏时严禁向任何上游发起解析或请求");

    // 显式重填完整目标地址与新密钥后可安全恢复正常
    const recoverRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlB,
          model: "model-b-recovered",
          apiKey: "sk-provider-b",
        },
      }),
    });
    assert.equal(recoverRes.status, 200);

    // 4) 连续两次无项目调用提示词润色：每次分配不同空目录，且返回后均已被物理删除
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${harness.baseUrl}/api/v1/media/prompts/enhance`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ modality: "image", rawPrompt: `第 ${String(i + 1)} 次无项目润色` }),
      });
      assert.equal(res.status, 200);
      assert.equal((await readEnvelope<EnhancedMediaPrompt>(res)).data!.source, "agent");
    }
    assert.equal(observedWorkspaces.length, 2);
    assert.notEqual(observedWorkspaces[0], observedWorkspaces[1], "每次无项目润色应使用独立 mkdtemp 目录");
    for (const dir of observedWorkspaces) {
      assert.equal(existsSync(dir), false, "润色结束后临时空目录必须已在 finally 中清理");
    }
  } finally {
    await harness.close();
    await Promise.all([
      new Promise<void>((r) => serverA.close(() => r())),
      new Promise<void>((r) => serverB.close(() => r())),
    ]);
  }
});

test("密钥删除失败与写盘/回滚双失败均严格 Fail-Closed（含跨重启）且上游零请求", async () => {
  const seenAuthA: string[] = [];
  const seenAuthB: string[] = [];
  const serverA = createServer((req, res) => {
    seenAuthA.push(String(req.headers.authorization ?? ""));
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ b64_json: TINY_PNG_BASE64 }] }));
  });
  const serverB = createServer((req, res) => {
    seenAuthB.push(String(req.headers.authorization ?? ""));
    res.writeHead(200, JSON_HEADERS).end(JSON.stringify({ data: [{ b64_json: TINY_PNG_BASE64 }] }));
  });
  await Promise.all([
    new Promise<void>((r) => serverA.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => serverB.listen(0, "127.0.0.1", r)),
  ]);
  const urlA = `http://127.0.0.1:${String((serverA.address() as { port: number }).port)}/v1`;
  const urlB = `http://127.0.0.1:${String((serverB.address() as { port: number }).port)}/v1`;

  let deleteMode: "normal" | "return-false" | "throw" = "normal";
  let onAfterSecretSet: (() => void) | undefined;
  let armedRollbackFail = false;
  const backing = new Map<string, string>();
  const faultSecrets: SecretStore = {
    async has(k) { return backing.has(k); },
    async get(k) { return backing.get(k); },
    async set(k, v) {
      if (armedRollbackFail) {
        throw new Error("模拟回滚旧密钥时系统 Keychain 拒绝写入");
      }
      backing.set(k, v);
      if (onAfterSecretSet) {
        const hook = onAfterSecretSet;
        onAfterSecretSet = undefined;
        hook();
      }
    },
    async delete(k) {
      if (deleteMode === "return-false") {
        // 故障模拟：返回 false 且未删除旧密钥
        return false;
      }
      if (deleteMode === "throw") {
        throw new Error("模拟系统 Keychain delete 命令非 44 退出码报错");
      }
      return backing.delete(k);
    },
  };

  const harness = await startHttpHarness({ mediaSecretStore: faultSecrets });
  const settingsFile = path.join(harness.directory, "media-settings.json");

  try {
    // 初始保存 Provider A + sk-provider-a
    const initRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlA,
          model: "model-a",
          apiKey: "sk-provider-a",
        },
      }),
    });
    assert.equal(initRes.status, 200);

    // 1a) delete 返回 false 且未删除旧密钥：以 clearApiKey 切换到 Provider B 必须 409 失败，Provider B 绝不落盘，且不向 B 发起请求
    deleteMode = "return-false";
    const clearFalseRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlB,
          model: "model-b",
          clearApiKey: true,
        },
      }),
    });
    assert.equal(clearFalseRes.status, 409);

    // 1b) delete 抛出命令故障：切换到 codex-cli 同样 409 失败关闭，不改写配置
    deleteMode = "throw";
    const clearThrowRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: { enabled: true, templateId: "codex-cli" },
      }),
    });
    assert.equal(clearThrowRes.status, 409);
    deleteMode = "normal";

    // 当前配置仍安全停留在 Provider A，Server B 从未收到任何请求
    const stillA = (await readEnvelope<MediaSettingsSnapshot>(
      await fetch(`${harness.baseUrl}/api/v1/settings/media`),
    )).data!;
    assert.equal(stillA.image.baseUrl, urlA);
    assert.equal(seenAuthB.length, 0);

    // 2) 新密钥写入成功后，在 #writeDocument 前精确注入写盘失败（目标路径占为目录触发 rename EISDIR）且令回滚也失败：
    //    必须返回 409（绝不吞掉回滚失败），且无论当前进程还是跨重启新实例一律靠 credentialId 失步 Fail-Closed，零上游请求！
    const backupDoc = readFileSync(settingsFile, "utf8");
    onAfterSecretSet = () => {
      rmSync(settingsFile, { force: true });
      mkdirSync(settingsFile);
      armedRollbackFail = true;
    };
    const doubleFailRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlB,
          model: "model-b",
          apiKey: "sk-provider-b",
        },
      }),
    });
    armedRollbackFail = false;
    assert.equal(doubleFailRes.status, 409, "写盘与回滚双失败必须显式报错，不得静默成功");

    // 还原磁盘上的旧 Provider A 配置文件（模拟最危险场景：磁盘仍是 Provider A / credIdA，而 SecretStore 已变成 Provider B / credIdB）
    rmSync(settingsFile, { recursive: true, force: true });
    writeFileSync(settingsFile, backupDoc, { mode: 0o600 });

    seenAuthA.length = 0;
    seenAuthB.length = 0;

    // 2a) 当前进程内访问设置 / 生图 / 连接测试：因 credentialId 双射失步全部 Fail-Closed，零上游请求
    assert.equal((await fetch(`${harness.baseUrl}/api/v1/settings/media`)).status, 409);
    const mismatchJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "回滚失败失步期间严禁把 B 密钥发给 A",
      }),
    });
    assert.equal(mismatchJobRes.status, 409);
    const mismatchTestRes = await fetch(`${harness.baseUrl}/api/v1/settings/media/actions/test`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ modality: "image" }),
    });
    assert.equal((await readEnvelope<MediaConnectionTestResult>(mismatchTestRes)).data!.ok, false);
    assert.equal(seenAuthA.length, 0, "严禁将未回滚的新密钥发送到旧 Provider A");
    assert.equal(seenAuthB.length, 0);

    // 2b) 模拟跨进程重启：在同一 dataDir 与同一 SecretStore 上新建全新 MediaSettingsStore 实例，依然 100% Fail-Closed
    const restartedStore = new MediaSettingsStore({
      dataDir: harness.directory,
      secrets: faultSecrets,
    });
    await assert.rejects(restartedStore.snapshot(), /版本不一致|Fail-Closed/u);
    await assert.rejects(restartedStore.executionSnapshot("image"), /版本不一致|Fail-Closed/u);
    const restartedTest = await restartedStore.testConnection("image");
    assert.equal(restartedTest.ok, false);
    assert.equal(seenAuthA.length, 0);
    assert.equal(seenAuthB.length, 0);

    // 2c) 显式重填完整目标地址与密钥后重新建立双射，系统恢复可用
    chmodSync(harness.directory, 0o700);
    const recoverRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlA,
          model: "model-a-clean",
          apiKey: "sk-provider-a",
        },
      }),
    });
    assert.equal(recoverRes.status, 200);

    // 3) Keychain 项暂时缺失时（磁盘仍有 Provider A 非空 credentialId）：
    //    仅提交 Provider B baseUrl（无 apiKey / clearApiKey）必须 409 拒绝且磁盘字节原封不动；
    //    随后恢复旧 Keychain 信封，仍只能向 Provider A 发起请求，绝不向 Provider B 泄露 A 密钥！
    const bytesBeforeMissingKeyPut = readFileSync(settingsFile, "utf8");
    const savedEnvelopeA = backing.get("media:image");
    assert(savedEnvelopeA, "应已写入 Provider A 凭据信封");
    backing.delete("media:image");

    seenAuthA.length = 0;
    seenAuthB.length = 0;
    const hijackAttemptRes = await fetch(`${harness.baseUrl}/api/v1/settings/media`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        image: {
          enabled: true,
          templateId: "openai-compatible",
          baseUrl: urlB,
          model: "model-b-hijack",
        },
      }),
    });
    assert.equal(hijackAttemptRes.status, 409, "失步状态下严禁仅凭 baseUrl 改写旧 credentialId 绑定");
    assert.equal(
      readFileSync(settingsFile, "utf8"),
      bytesBeforeMissingKeyPut,
      "被 409 拒绝的失步恢复请求不得改动磁盘配置文件的任何字节",
    );

    // 恢复旧 Keychain 信封后，双射仍只属于 Provider A，生图请求只命中 A 且 Server B 零请求
    backing.set("media:image", savedEnvelopeA);
    const restoredSnap = (await readEnvelope<MediaSettingsSnapshot>(
      await fetch(`${harness.baseUrl}/api/v1/settings/media`),
    )).data!;
    assert.equal(restoredSnap.image.baseUrl, urlA);
    const restoredJobRes = await fetch(`${harness.baseUrl}/api/v1/media/jobs`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({
        projectPath: harness.directory,
        modality: "image",
        prompt: "旧信封同步恢复后仍只能请求 Provider A",
      }),
    });
    assert.equal(restoredJobRes.status, 201);
    assert.equal((await readEnvelope<MediaGenerationJob>(restoredJobRes)).data!.status, "succeeded");
    assert.deepEqual(seenAuthA, ["Bearer sk-provider-a"]);
    assert.equal(seenAuthB.length, 0, "严禁将恢复后的 Provider A 密钥发送到 Provider B");
  } finally {
    await harness.close();
    await Promise.all([
      new Promise<void>((r) => serverA.close(() => r())),
      new Promise<void>((r) => serverB.close(() => r())),
    ]);
  }
});
