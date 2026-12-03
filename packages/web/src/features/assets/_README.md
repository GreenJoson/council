# assets - 资产库视图

> ⚠️ 一旦本文件夹有所变化，请更新本文件

## 文件

| 文件名 | 地位 | 功能 |
|---|---|---|
| `AssetsView.tsx` | 入口 | `#/assets` 与 `#/assets/<assetId>`：创建一次资产仓储，在网格、详情、导入对话框间共享，并向生成入口透传当前可用 Agent |
| `AssetGrid.tsx` | 列表 | kind 筛选、「只看未引用」开关、4:3 缩略图网格与分页；头部保留刷新/清理/导入并新增统一「AI 生图 / 生视频」，生成完成后重读列表 |
| `AssetDetail.tsx` | 详情 | 图片沿用 Lightbox 与键盘翻页；视频使用原生 `video controls playsInline preload="metadata"`；带 prompt 的资产可「以此提示词再创作」；右栏继续负责元数据、挂接、final 与删除 |
| `AssetImportDialog.tsx` | 写入 | 原生 dialog，只收相对项目根目录的路径；项目路径由仓储持有 |
| `AssetThumbnail.tsx` | 展示 | 资产网格、详情、任务产物区与图像委派 reference 候选共用的缩略图；默认读 512px 缩略图，详情大预览传 `source="content"` 读原图；无图时按 kind 显示图标占位 |
| `use-assets.ts` | 状态 | 分页读取（kind / 只看未引用）与单资产读取；revision 前进或手动 reload 时重读，写操作返回的最新资产就地合并；`useUnlinkedCleanup` 先数未引用资产，确认后复用列表 + 单条软删除逐个清理，不依赖服务端批量接口；`useAssetSequence` 在详情态按页读全部资产（与网格「全部」同序，上限 500 个），revision 前进时重读，供详情翻页与大图翻页（大图只取其中的图片） |
| `asset-gallery.ts` | 适配 | `findAssetNeighbors` 给出详情页在序列里的位置与前后资产；`buildAssetLightboxNavigation` 把一组资产与当前 id 转成 Lightbox 的翻页参数；详情页、任务产物区、流水线候选图对比共用，少于 2 张不显示翻页 |
| `asset-labels.ts` | 常量 | kind / role / 挂接目标的中文标签（经 `t()` 翻译）、字节数格式化与 links 查询纯函数 |

## 职责

只负责资产的浏览、生成入口、导入、挂接（final）、软删除与清理未引用的界面与交互；资产数据仍在 `data/assets/`，生成任务统一交给 `features/media/MediaStudioDialog` 与 `data/media/`。

## 入口与依赖方向

`app/WorkspaceMain → AssetsView → AssetGrid / AssetDetail / AssetImportDialog → use-assets → data/assets 仓储`。路由只用 `app/routes.ts` 的类型与 `buildHash`；Lightbox 复用 `components/`。图片地址由仓储给出（`${apiBase}/api/v1/assets/:id/thumbnail|content`），组件不拼 URL、不读 `import.meta.env`。

mock 模式下资产仓储状态是模块级内存单例：资产页与任务页各自创建的仓储实例共享同一份数据，所以在任务产物区设 final 后资产页立即可见；刷新浏览器后重置。

## 验证方式

- `npm run check --prefix packages/web`、`npx vitest run`（i18n 覆盖会检查本目录的 `t("…")` 字面量）。
- mock 模式（`.claude/launch.json` 的 council-web-mock）走查：网格与 kind 筛选、分页、详情页上一个/下一个（按钮、两侧箭头、←/→，首末项置灰/隐藏）、详情预览与 Lightbox（←/→ 与两侧按钮翻页、首末张隐藏箭头、关闭后详情跟随）、设/取消 final、删除确认、导入成功与非法路径报错。
- http 模式需要服务端 `/api/v1/assets*` 已就绪；实现见 `data/assets/http-asset-repository.ts`。
