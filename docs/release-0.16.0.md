# Council 0.16.0

## 变更范围

- **多模态生图与生视频创作闭环**：模型与 Provider 设置新增多模态面板，内置 5 套生图模板（OpenAI 兼容网关、火山豆包 Seedream、OpenAI 官方、硅基流动、本机 Codex CLI）与 6 套异步生视频模板（火山豆包 Seedance、OpenAI 兼容视频、OpenAI Sora、硅基流动 Wan2.1、可灵 Kling、MiniMax 海螺）。支持从产品工作流轮次、议题已接受决策卡、流水线新建和资产库直接拉起创作，产物入库后自动回写工作流轮次交付物或绑定关联决策。
- **AI 提示词专业润色工坊**：内置 8 类视觉/视频预设，结合关联议题、决策和产品工作流背景，将简短描述扩写为主体、构图、光影、镜头/运镜、风格五维结构化中英双语提示词与负面排除词；无在线 Agent 时自动回退内置视觉导演模板。
- **讨论召唤模式与全协议 Bot 直调**：编辑器新增 `@ 点名`、`全部 Bots`、`仅发帖` 三种模式与快捷 `@Bot` 胶囊，支持中文行内 `@` 边界及 `@all` / `@bots` / `@全体`，按议题代次隔离草稿状态；解锁 CLI、ACP 与 OpenAI 兼容协议空模型默认就绪直调。

## 数据与安全边界

- 数据库升级至 **Schema v27**（v26 放行 `review_finding` 结项触发器并解耦高频审计修订号；v27 扩展 `assets` 与 `asset_links` 支持 `kind = 'video'`，入库嗅探 MP4/WebM 文件头并支持 HTTP `206 Partial Content` 流式拖动播放，桌面 WebView CSP 同步放行本地回环 `media-src`）。旧二进制不读取 v27 日志库，首次启动前自动生成迁移前备份。
- 多模态出站连接执行 IPv4/IPv6 二进制网段全私网与链路本地拦截、每跳重定向 DNS 重解析与连接 IP 固定、流式响应字节上限截断及 Codex `.council/out` `O_NOFOLLOW` 沙箱读取；配置文件通过版本化 `credentialId + origin` 与系统 Keychain 凭据建立一一双射，持久化损坏、缺失或删除/回滚异常一律失败关闭且零上游请求。

## 验收范围

`npm run check`、`npm run audit`（零高危）、`npm test`（Node、Web Vitest、Rust 全量测试）与 `npm run test:e2e`（真实 HTTP/SSE、流水线、Worker 团队、客户端接入、产品工作流与 Mock 浏览器冒烟）均通过，并经独立 Codex 交叉复核 `APPROVED`。
