# test - Council Web 自动化验证

> ⚠️ 一旦本文件夹有所变化，请更新本文件

| 文件名 | 地位 | 功能 |
|---|---|---|
| `delegation-progress.test.tsx` | 执行进度 | 阶段/预算暂停、中英呈现、未知指标隐藏和协议隐私边界 |
| `mock-repository.test.ts` | 数据测试 | 验证议题创建、公开发帖、订阅、决策状态转换和只读议题详情加载 |
| `api-mapping.test.ts` | 协议测试 | 验证未知 JSON 解析、动态 Actor/冻结快照映射和不伪造证据 |
| `http-repository.test.ts` | 集成测试 | 验证惰性详情、写后校准、revision 重置/恢复、旧请求竞态、timer 生命周期和只读议题详情加载 |
| `orchestration-repository.test.ts` | 编排测试 | 验证 policy、公开 RuntimeBinding 解析/动作、revision 分流、草稿隔离、选题竞态和审批重放 |
| `agent-reply-activity.test.ts` | UI 逻辑 | 验证活动 Agent 只从当前议题最新 Run 派生，并读取匹配 run/adapter 的草稿 |
| `frozen-actor-rendering.test.tsx` | UI 回归 | 验证 Actor 改名后，旧议题所有者、决策提出者和备选作者仍显示写入时冻结快照 |
| `configuration.test.ts` | 配置测试 | 验证 http 模式拒绝空值、相对路径和残缺 UNC 项目路径，以及 desktop 模式编排工厂的完整配置要求 |
| `desktop-orchestration.test.ts` | 桌面编排 | 验证服务地址解析、离线降级与诚实文案、autostart 只拉起一次、服务恢复后自动转 LIVE 和健康轮询生命周期 |
| `model-router.test.ts` | UI 逻辑 | 验证 Kimi API/Kimi Code ACP/DeepSeek 名称与品牌、同 Provider 多 Agent、Claude/Codex 身份锁定、按需 catalog 及 API Key 不回显 |
| `auto-rounds.test.ts` | UI 逻辑 | 验证创建互斥、已决议题统一阻断、当前/历史调用、每 Agent 最新逻辑绑定分区和恢复预算 |
| `selectors.test.ts` | 查询测试 | 验证议题搜索的空值、中文和大小写行为，以及 groupTopicsByStatus 的固定分组顺序、组内保序与空数组场景 |
| `desktop-bridge.test.ts` | 桌面边界 | 验证原生目录取消、设置解析和 invoke payload |
| `native-repository.test.ts` | 桌面仓储 | 验证 Rust 同形响应映射、最近项目切换、旧加载世代隔离与只读议题详情加载 |
| `mention-parser.test.ts` | 查询测试 | 验证动态 mentionAlias、@all/@bots/@全体 全员召唤、中文边界、同 Provider 多 Agent、未知名/代码围栏边界、自动补全光标定位和前导芯片提取 |
| `composer-call-modes.test.tsx` | UI 回归 | 验证 Composer「@ 点名 / 全部 Bots / 仅发帖」模式切换、可用计数徽标与快捷 @Bot 芯片渲染 |
| `commit-association.test.tsx` | 协议/UI 回归 | 验证批量 SHA 多分隔符展开、同仓库多轮 commit、多仓库校验与协议编解码，并确保消息卡隐藏协议 JSON、展示可读关联提交 |
| `delegation-recovery.test.tsx` | 恢复回归 | 验证中英草稿接续/提交恢复入口、缺少基线提示与活动状态限制 |
| `implementation-progress.test.tsx` | 进度回归 | 验证中英界面下右栏摘要从叶子任务派生完成度，父任务缩进渲染且状态按钮只读，审核发现标出严重度与轮次，已认领叶子显示执行者与修复提交 |
| `discussion-task-tab.test.tsx` | 布局回归 | 验证长任务清单进入主区任务 tab，tab 以完成数/总数展示紧凑进度 |
| `i18n.test.tsx` | 国际化回归 | 验证保存偏好与系统语言回退、中英词典插值、用户内容不翻译，以及会话列表命令区与偏好对话框里的语言切换入口 |
| `architecture-section.test.tsx` | 折叠回归 | 验证展开渲染正文并标 `aria-expanded`、折叠时正文不进 DOM、中英开关提示，以及存量折叠值损坏时回落全展开 |
| `i18n-coverage.test.ts` | 国际化守卫 | 扫描 src 下所有 `t("中文")` 字面量，缺英文条目即失败；防止新文案只有中文 |
| `media-studio.test.tsx` | 多模态闭环 | 验证设置模板/保存/连接、提示词五维润色与写回、生图/生视频闭环参数、1200ms 轮询收敛/卸载清理，以及资产详情原生视频播放器 |
| `work-item-tree.test.ts` | 树结构单测 | 验证父状态派生优先级（受阻 > 进行中 > 全完成）、按 sortOrder 父前子后排序、父级缺失条目回落顶层，以及完成度只数叶子与阻断发现单独计数 |
| `conversation-list-progress.test.tsx` | 会话列表回归 | 验证完成度渲染在时间右侧并按受阻/完成切换色调，未拆分实施项的议题不渲染徽标（`0/0` 与「还没拆」不是一回事）|
| `webui-smoke.py` | 浏览器测试 | 验证人工决策零 Agent Run、圆桌三段审查范围、Composer `@Agent` 单一当前调用、编辑器引用图片（mock 上传 → `council-asset:` 引用 → 发布后内嵌渲染）、Model Router 身份只读、客户端接入写入/还原徽标、实时草稿、议题隔离、大屏讨论列、移动端抽屉与控制台错误 |
| `client_config_smoke.py` | 端到端分段 | 由 `webui-http-smoke.py` 调用：在 e2e.mjs 注入的隔离目标路径上预置用户 Claude/Codex 配置，走写入 → 漂移 409 → 还原，校验 Codex 保留用户追加行、Claude 逐字节回放、applied.json 与 stash |
| `webui-http-smoke.py` | 端到端测试 | 验证项目隔离、消息图片（项目内相对路径出站、API 上传去重与自动挂到消息、编辑器文件选择发布、403/404/415 失败）、远程 Provider 双 Agent 在圆桌名册热加载、同题盲答（互不可见作答并排成组、一键互评可读到对方）、HTTP 安全失败原因展示、别名/停用/删除恢复边界、Provider 滚动、外部 API 回帖经 SSE 自动出现、Claude 子进程编排、人工门与 Web 回写 |
| `error-message.test.ts` | 单元测试 | 验证启动失败路径的文案归一化：Tauri 字符串 reject 与对象 message 必须保留，只有空白值才回落到通用文案 |

HTTP/SSE 浏览器验收覆盖运行审计展开、待处理导航及确认后的自动消退；HTTP 和 Mock 浏览器显式设置 zh-CN，嵌套审计折叠区使用精确父级定位。

接续权限覆盖界面默认值、Agent 上限选项和 HTTP 显式权限传递。

委派回归覆盖修正阶段标签、已有提交、审核意见、中英文展示与提交后草稿恢复入口。

`product_workflow_smoke.py` 由 HTTP 浏览器冒烟调用，覆盖候选立项、议题定案、版本交付、推广和反馈回流。
