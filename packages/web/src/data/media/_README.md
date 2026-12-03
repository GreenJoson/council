# media - 多模态生图 / 生视频 / AI 提示词精修数据访问层

> ⚠️ 一旦本文件夹有所变化，请更新本文件

| 文件名 | 地位 | 功能 |
|---|---|---|
| `media-repository.ts` | 抽象契约 | 定义设置读写、连接测试、提示词专业润色、生图/生视频异步任务发起/轮询/取消的 `MediaRepository` |
| `http-media-repository.ts` | HTTP 实现 | 对接 `/api/v1/settings/media*` 与 `/api/v1/media/*` |
| `desktop-media-repository.ts` | 桌面适配 | 从 Tauri Rust 设置读取本地 Agent 服务地址与当前项目路径并委托 `HttpMediaRepository` |
| `mock-media-repository.ts` | Mock 实现 | 提供完整模板目录、结构化提示词润色与模拟生图/生视频任务，供离线预览与组件测试使用 |
| `create-media-repository.ts` | 工厂入口 | 按 `VITE_COUNCIL_DATA_MODE` 选择 `mock` / `http` / `desktop` 实现 |
