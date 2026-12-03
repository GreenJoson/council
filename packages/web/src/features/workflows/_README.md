# workflows - 产品工作流

> ⚠️ 一旦本文件夹有所变化，请更新本文件

`ProductWorkflowView` 读取全局或议题内看板，并把同一 `reload` 透传给 `WorkflowRoundView`。轮次视图保留所有既有 E2E 文案与阶段操作，新增「AI 生图 / 生视频」时以 `workflowRound.roundId` 为主绑定，并在存在来源决策时同时追加 decision output 资产链接；成功后重读看板。

旧 `WorkflowImageAction` 仍是流水线式「发起生图」入口，不与统一多模态创作台互相替代。
