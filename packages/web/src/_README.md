# src - Council Web 客户端源码

> ⚠️ 一旦本文件夹有所变化，请更新本文件

| 文件名 | 地位 | 功能 |
|---|---|---|
| `main.tsx` | 入口 | 按稳定层级加载字体、主题、界面语言和拆分样式，并挂载 React 应用 |
| `vite-env.d.ts` | 类型 | 声明 Vite 客户端和环境变量类型 |
| `app/` | 核心 | App 壳与 hash 路由（`#/discussion|tasks|assets|pipelines|decisions|architecture|attention`），以及内容/编排/桌面设置/议题写操作控制器，见 `app/_README.md` |
| `features/` | 功能 | 按业务领域组织的独立视图，包含讨论、决策、架构、任务、资产、流水线、产品工作流与多模态视觉创作台，见 `features/_README.md` |
| `components/` | 展示 | 跨功能域共用的基础组件（含多模态设置与提示词专业润色栏） |
| `data/` | 数据 | 隔离内容/编排/多模态及其 mock、HTTP/SSE 与 Tauri IPC 实现 |
| `hooks/` | 逻辑 | 保存跨组件复用的数据加载 hook |
| `i18n/` | 国际化 | 保存中英界面词典、系统语言探测、手动偏好持久化与 React 翻译上下文 |
| `styles/` | 视觉 | 保存语义主题变量、任务视图、流体讨论列、媒体浏览、多模态视觉创作台、布局和响应式样式 |
| `types/` | 类型 | 保存 WebUI 内容、编排与 Agent 设置领域模型 |
