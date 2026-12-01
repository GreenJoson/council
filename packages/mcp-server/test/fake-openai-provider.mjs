/**
 * @input  依赖：COUNCIL_FAKE_PROVIDER_PORT 与 OpenAI Chat Completions 流式请求
 * @output 导出：按模型返回公开文本、只读 Tool Call 或故障的 loopback 测试 Provider；带 COUNCIL_BLIND_E2E 时按上下文里
 *         是否出现对方盲答原文回答（证明盲答互不可见、互评可见）
 * @pos    动态远程 Provider/双 Agent/同题盲答/只读文件与受控 Git ToolLoop 的跨进程 E2E 替身
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { createServer } from "node:http";

const port = Number(process.env.COUNCIL_FAKE_PROVIDER_PORT);
if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) {
  throw new Error("COUNCIL_FAKE_PROVIDER_PORT 必须是有效端口。");
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function messageText(message) {
  if (typeof message?.content === "string") {
    return message.content;
  }
  return Array.isArray(message?.content)
    ? message.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
    : "";
}

/**
 * 同题盲答 E2E：请求里带 COUNCIL_BLIND_E2E 时，按上下文里有没有对方的盲答原文作答，
 * 由此证明答题时互相看不到、互评时能读到。
 */
function blindReply(model, messages) {
  const text = messages.map(messageText).join("\n");
  if (!text.includes("COUNCIL_BLIND_E2E")) {
    return undefined;
  }
  const name = model === "router-model-beta" ? "Beta" : "Alpha";
  if (text.includes("E2E_PERSONA_ALPHA") !== (name === "Alpha")) return "Agent 档案未隔离";
  const other = name === "Beta" ? "Alpha" : "Beta";
  const seesOther = text.includes(`远程 ${other} 盲答方案`);
  return text.includes("互评：")
    ? `远程 ${name} 互评：${seesOther ? "已读到" : "没读到"} ${other} 的盲答方案。`
    : `远程 ${name} 盲答方案：${seesOther ? "看到了" : "没看到"} ${other} 的回答。`
      + (name === "Alpha" && text.includes("<!-- council-kind: 类型 -->") ? "\n<!-- council-kind: proposal -->" : "");
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    if (request.headers.authorization !== "Bearer e2e-example-key") { response.writeHead(401).end("sensitive-body-must-not-escape"); return; }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [
      { id: "router-model-alpha" }, { id: "router-model-beta" }, { id: "unavailable-model" }, { id: "router-model-alpha" },
    ] }));
    return;
  }
  if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.authorization !== "Bearer e2e-example-key") {
    response.writeHead(401).end();
    return;
  }
  let payload;
  try {
    payload = await readJson(request);
  } catch {
    response.writeHead(400).end();
    return;
  }
  const model = typeof payload?.model === "string" ? payload.model : "";
  if (model === "denied-model") { response.writeHead(403).end("sensitive-body-must-not-escape"); return; }
  if (model === "unavailable-model") { response.writeHead(404).end("sensitive-body-must-not-escape"); return; }
  if (model === "failure-model") {
    response.writeHead(503).end();
    return;
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  if (model === "fixture-editor" || model === "fixture-reviewer") {
    const prompt = messageText(messages[0]);
    const transcript = messages.slice(1).map(messageText).join("\n");
    const edit = payload.tools?.some(tool => tool.function.name === "council_edit_text");
    const toolCall = (id, name, args) => ({ id, index: 0, type: "function", function: { name, arguments: JSON.stringify(args) } });
    let delta;
    if (model === "fixture-reviewer") {
      if (edit) { response.writeHead(400).end(); return; }
      delta = { content: prompt.includes("审核 executor 的提交")
        ? JSON.stringify({ verdict: prompt.includes("+export const answer = 42;") ? "approved" : "blocked",
          summary: "独立核对真实提交中的代码。", findings: [] })
        : "在 lib/answer.mjs 新建并验证 answer。" };
    } else if (prompt.includes("上次实际写入的最近文件") && prompt.includes("lib/answer.mjs") && edit) {
      delta = transcript.includes('"operation":"edited"')
        ? { content: "已更新文件，未运行命令。" }
        : { tool_calls: [toolCall("fix-answer", "council_edit_text", { path: "lib/answer.mjs",
          oldText: "export const answer = 0;", newText: "export const answer = 42;" })] };
    } else if (!transcript && edit) {
      delta = { tool_calls: [
        toolCall("refused", "council_edit_text", { path: "../outside.mjs", oldText: "", newText: "outside" }),
        { ...toolCall("write", "council_edit_text", { path: "lib/answer.mjs", oldText: "",
          newText: "// " + "payload".repeat(400) + "\nexport const answer = 0;\n" }), index: 1 },
      ] };
    } else if (transcript.includes('"operation":"created"') && transcript.includes("edit_rejected")
      && !JSON.stringify(messages).includes("payload".repeat(400))) {
      delta = { content: 'COUNCIL_CHECKPOINT\n{"completed":["准备了文件"],"validation":["尚未运行"],"remaining":["替换占位值"],"canContinue":true}' };
    } else { response.writeHead(400).end(); return; }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n\n");
    return;
  }
  if (model === "router-model-tool" || model === "router-model-git") {
    const toolMessage = messages.find((message) => message?.role === "tool");
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    if (!toolMessage) {
      const toolChunks = model === "router-model-git"
        ? [
          {
            index: 0,
            id: "call-read-committed-diff",
            type: "function",
            function: {
              name: "council_git_diff",
              arguments: "{\"commit\":\"HE",
            },
          },
          {
            index: 0,
            function: {
              arguments: "AD\"}",
            },
          },
        ]
        : [
        {
          index: 0,
          id: "call-read-package",
          type: "function",
          function: {
            name: "council_read_text_file",
            arguments: "{\"path\":\"package",
          },
        },
        {
          index: 0,
          function: {
            arguments: ".json\"}",
          },
        },
        ];
      for (const toolCall of toolChunks) {
        response.write(`data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [toolCall] } }],
        })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      return;
    }
    const toolContent = typeof toolMessage.content === "string"
      ? toolMessage.content
      : "";
    const reply = model === "router-model-git"
      ? (
        toolContent.includes("diff --git")
        || toolContent.includes("[Council：完整 patch 超过输出预算")
      )
        && !toolContent.includes("COUNCIL_FAKE_KEYCHAIN_FILE")
        ? "远程 ToolLoop 已通过 Council 受控 Git 工具读取已提交 diff。"
        : "远程 ToolLoop 没有收到预期的安全 Git diff。"
      : toolContent.includes("\"name\": \"council\"")
        ? "远程 ToolLoop 已通过 Council 只读工具读取项目 package.json。"
        : "远程 ToolLoop 没有收到预期的项目文件内容。";
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    response.end("data: [DONE]\n\n");
    return;
  }
  const reply = blindReply(model, messages) ?? (model === "router-model-beta"
    ? "远程 Beta Agent 已完成即时调用。"
    : "远程 Alpha Agent 已完成即时调用。");
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
  });
  const midpoint = Math.ceil(reply.length / 2);
  for (const content of [reply.slice(0, midpoint), reply.slice(midpoint)]) {
    response.write(`data: ${JSON.stringify({ model: "reported-provider-model", choices: [{ delta: { content } }] })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
});

server.listen(port, "localhost");

function shutdown() {
  server.close(() => process.exit(0));
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
