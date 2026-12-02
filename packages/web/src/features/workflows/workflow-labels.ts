import type { EntryKind, WorkflowEntry, WorkflowStage } from "council-orchestrator/product-workflow";

export const stageLabels: Record<WorkflowStage, string> = {
  plan: "讨论定案",
  make: "制作与试玩",
  release: "构建与发布",
  growth: "推广复盘",
  closed: "已结案",
};
export const nextLabels: Record<WorkflowStage, string> = {
  plan: "确认执行方案",
  make: "验收可玩构建",
  release: "核对发布回执",
  growth: "复盘本轮结果",
  closed: "查看结论",
};
export const entryLabels: Record<EntryKind, string> = {
  task: "执行任务",
  pipeline: "素材流水线",
  asset: "选用素材",
  build: "验收构建",
  package: "安装包",
  video: "宣传视频",
  submitted: "已提交审核",
  published: "公开发布",
  campaign: "推广活动",
  metrics: "指标快照",
  entitlement: "订阅权益验收",
  reviewing: "审核中",
  unconfirmed: "发布结果待核实",
  feedback: "用户反馈",
  review: "本轮结论",
};
export const metricLabels: Record<NonNullable<WorkflowEntry["metric"]>, string> = {
  revenue: "实收金额",
  refundAmount: "退款金额",
  visits: "访问次数",
  installs: "安装数",
  subscribers: "产品有效订阅数",
  payments: "实际支付笔数",
  renewals: "续订笔数",
  refunds: "退款笔数",
};
export const verdictLabels = { continue: "继续投入", iterate: "改动再测", pause: "暂存" };
