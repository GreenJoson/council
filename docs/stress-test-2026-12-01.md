# Council 长议题压测与多模型改码验收

2026-12-01，在一台 32 GB 内存的 macOS 主机上，用独立 SQLite 库和临时项目运行。测试分为可重复的本地压力测试，以及使用真实账号的小游戏交付。前者测 Council 读取历史、压缩、启动子进程和写回的成本；后者检验模型能否读文件、改代码、审核和交付。

## 议题并发与历史预算

每个议题写入合成的低重复率文本，在第一条验收约束、普通中段消息和最近证据中分别放置独立标记。CLI 替身仅检查实际收到的内容，固定等待 500 ms 后回复。表内字符数是公开历史部分，可信前缀、本轮请求和模型内部调用另计。P95 从请求启动到轮询到终态。RSS 是按约 150 ms 间隔采样的常驻内存，服务进程树包含其 CLI 子进程；不含测试驱动与桌面 WebView，共享内存页可能重复计入。批量写入只在临时服务放宽 HTTP 限流。

| 每议题输入 | 并发 × 轮数 | 完成 | 历史字符，压缩前 → 后 | 约束 / 最近 / 中段命中 | 服务 / 含子进程峰值 | P95 |
|---|---:|---:|---:|---:|---:|---:|
| 60 条 × 6,000 字符 | 1 × 1 | 1/1 | 362,759 → 14,999 | 1 / 1 / 1 | 151.0 / 179.0 MiB | 0.85 s |
| 同上 | 4 × 1 | 4/4 | 同上 | 4 / 4 / 4 | 193.5 / 303.6 MiB | 0.88 s |
| 同上 | 8 × 1 | 8/8 | 同上 | 8 / 8 / 8 | 190.4 / 411.3 MiB | 1.36 s |
| 同上 | 16 × 1 | 16/16 | 同上 | 16 / 16 / 16 | 287.4 / 720.0 MiB | 1.35 s |
| 100 条 × 22,000 字符 | 8 × 3 | 24/24 | 2,183,134 → 14,999 | 24 / 24 / 0 | 367.3 / 581.7 MiB | 各轮 0.96–1.38 s |
| 同上，总预算调为 6,000 字符 | 4 × 1 | 4/4 | 2,183,134 → 1,499 | 4 / 4 / 0 | 233.9 / 326.9 MiB | 1.12 s |

极长输入在修复前也完成了 24/24 次调用，但早期约束只命中 0/24。旧记录摘录会重复附带来源标识，挤掉有限份额内的约束正文。修复后，加载时优先选取简报和综合结论，来源标识与正文分开处理，复测 24/24 保住两端的标记。普通中段证据在这个负载下会从提示中省略，完整消息仍在本地 SQLite。此测试只核对标记，未评价整段语义还原度。

8 并发极长输入的三轮结束后，静置约两秒，服务 RSS 中位数分别为 351.5、387.1、380.4 MiB，启动基线为 152.9 MiB。观测范围覆盖到 16 个并发议题。测定机器耗尽内存的临界点、长期泄漏和上游模型自身的内存用量需要其他实验。

## 真实模型交付

测试项目位于本机 Game 目录的 `starfall-courier`，浏览器可直接打开 `index.html`。它是一个 20 秒的离线九宫格小游戏，支持鼠标、数字键与触屏。

| 参与方 | 实际观察 |
|---|---|
| DeepSeek | 在 Council 工作树完成基础版。随后提出连击建议，实现加分逻辑，并审核其他模型提交的改动。 |
| Codex | 独立评审，提出提升目标格可读性，在另一棵工作树实现高对比轮廓，并审核计分提交。 |
| Gemini / Antigravity | 官方 CLI 1.5.21 通过 ACP 列出 20 个精确模型 ID。选中的 Gemini 模型参与只读议题，再通过无头 CLI 在工作树增加终局读屏播报，DeepSeek 审核后合并。 |
| Claude | 连接诊断通过。在约 22 秒内读完小游戏并指出提示把连续命中奖励误写成速度奖励。随后在新任务修正提示并添加可见的连击次数和本次得分。DeepSeek 审核通过，合并后在 375 px 触屏视口验证连续命中四次、加分与失误归零。 |
| Kimi | 初次测试的自动审核返回 HTTP 403，基础提交后来经独立浏览器验收并合并。Kimi 已按使用者要求停用，此次失败保留在历史记录。 |

Gemini 的一次真实只读讨论约 10.1 秒，进程树峰值 360.5 MiB。改码初测发现官方 CLI 会在无头权限请求被拒绝后返回成功状态、空正文和 `denied_actions`。运行时现可区分该失败，执行使用任务工作树和官方终端沙箱，仅在沙箱内自动执行所需命令。复验从派发到审核通过约 118 秒，该窗口还运行了独立的 Claude 评审，后台进程树合计峰值 766.0 MiB。各厂商的响应、工具回合和审核时间不能从本地替身延迟推算。

独立浏览器验收覆盖鼠标和数字键交替命中、十次命中得分序列 1/3/5/8/11/15/19/24/29/35、3 px 目标轮廓、暂停冻结时间、继续、终局与重开。375 px 触屏视口点击能得分，页面没有横向溢出。结束时读屏状态区写入实际最终得分，命中和暂停期间为空，重开后清空。读屏验收观察的是浏览器可访问性标记与内容变化，未测试外接读屏软件的语音输出。两项并行任务合并并确认后，通过议题清理入口删去两棵工作树；Gemini 与 Claude 两项任务分别通过单项清理各删一棵，均无保留项。

## 复现

先构建桌面包，在仓库根目录运行。也可用 `--binary` 指定要对比的 Council 后台可执行文件。输出 JSON 包含各轮样本数、峰值、静置内存、P50/P95 与标记命中数。出现调用失败、必保标记丢失或历史超预算时，脚本以非零状态退出。

```sh
python3 scripts/stress-discussion.py --levels 1,4,8,16 --messages 60 --width 6000 --output /tmp/council-pressure.json
python3 scripts/stress-discussion.py --levels 8 --repeat 3 --messages 100 --width 22000 --output /tmp/council-long.json
python3 scripts/stress-discussion.py --levels 4 --messages 100 --width 22000 --budget 6000 --output /tmp/council-small.json
```

## 技术栈与官方接入

Council 的桌面壳与本机核心用 Tauri 和 Rust，前端用 React、TypeScript，后台编排用 Node.js、TypeScript 和 SQLite。Orca 与 T3 Code 的桌面端都用 Electron。Orca 的官方 CLI 支持启动 Antigravity 终端会话，T3 Code 文档描述了官方 ACP Agent 的接入。Council 复用用户本机安装与登录的 Google CLI。来源见 [Orca 构建清单](https://github.com/stablyai/orca/blob/main/package.json)、[Orca CLI](https://github.com/stablyai/orca/blob/main/skill-guides/orca-cli.md)、[T3 Code 桌面构建清单](https://github.com/pingdotgg/t3code/blob/main/apps/desktop/package.json)及 [T3 Code 的 Antigravity 指南](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md)。

Google 明确允许第三方 UI 通过支持的接口运行未经修改的 Antigravity，也允许以工具、子代理或无头 CLI 方式调用。认证、模型访问与配额由官方客户端管理；若独立于 Antigravity 直接调用 Gemini 模型，需要使用 Google 为 API 提供的授权方式。见 [Google 官方 FAQ](https://antigravity.google/docs/faq)、[ACP](https://antigravity.google/docs/cli/acp/)、[无头模式](https://antigravity.google/docs/cli/headless/)和[权限说明](https://antigravity.google/docs/permissions/)。
