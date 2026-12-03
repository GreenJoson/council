# media - 多模态生图 / 生视频 / AI 提示词精修领域

> ⚠️ 一旦本文件夹有所变化，请更新本文件

| 文件名 | 地位 | 功能 |
|---|---|---|
| `media-catalog.ts` | 协议与目录正本 | 5 类生图模板（OpenAI 兼容、火山豆包 Seedream、OpenAI 官方、硅基流动、本机 Codex CLI）与 6 类视频模板（火山豆包 Seedance、OpenAI 兼容视频、OpenAI Sora、硅基流动 Wan2.1、可灵 Kling、MiniMax 海螺）及 DTO |
| `media-http-utils.ts` | 安全网络边界 | Base URL 与下载 URL 的 SSRF 校验、重定向拦截、JSON 请求脱敏与流式限长下载 |
| `media-settings-store.ts` | 配置存储 | `<dataDir>/media-settings.json` 0600 原子读写 + `SecretStore` 密钥隔离存取与网关诊断探测 |
| `prompt-enhancer.ts` | 提示词精修 | 结合议题/决策/工作流上下文与 8 大场景预设，调用 Council Agent（或内置导演级专家规则兜底）输出中英双语提示词与五维拆解 |
| `image-generator.ts` | 生图执行器 | 统一适配 4 类远程生图协议与本机 Codex CLI 原生生图，返回经文件头校验的图像字节 |
| `video-generator.ts` | 生视频执行器 | 统一适配 6 类异步视频任务提交、可取消轮询与文件头嗅探下载 |
| `media-job-manager.ts` | 用例与闭环编排 | `MediaStudioService`：管理生成任务生命周期、通过 `AssetService` 入库，并自动挂接关联决策/任务与回写产品工作流轮次 |
