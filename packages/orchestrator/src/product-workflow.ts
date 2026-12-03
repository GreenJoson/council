/** 产品工作流的跨端契约与纯状态转换。外部引用的归属由服务端在写事务中校验。 */
export const workflowStages = ["plan", "make", "release", "growth", "closed"] as const;
export type WorkflowStage = (typeof workflowStages)[number];
export const entryKinds = [
  "task",
  "pipeline",
  "asset",
  "build",
  "package",
  "video",
  "entitlement",
  "submitted",
  "reviewing",
  "unconfirmed",
  "published",
  "campaign",
  "metrics",
  "feedback",
  "review",
] as const;
export type EntryKind = (typeof entryKinds)[number];
export const metrics = [
  "visits",
  "installs",
  "subscribers",
  "payments",
  "renewals",
  "refunds",
  "revenue",
  "refundAmount",
] as const;
export type Metric = (typeof metrics)[number];
export function monetaryMetric(metric?: Metric) {
  return metric === "revenue" || metric === "refundAmount";
}
export type Verdict = "continue" | "iterate" | "pause";
export interface WorkflowEntry {
  id: string;
  kind: EntryKind;
  title: string;
  evidence: string;
  /** 执行对象、依赖构建、渠道活动或反馈的 id。 */
  reference?: string;
  fingerprint?: string;
  commit?: string;
  assetIds?: string[];
  channel?: string;
  destination?: string;
  reviewDate?: string;
  metric?: Metric;
  amount?: string;
  currency?: string;
  value?: number;
  verdict?: Verdict;
  date: string;
}
export interface WorkflowRound {
  id: string;
  product: string;
  edition: string;
  owner: string;
  question: string;
  criteria: string;
  topicIds: string[];
  decisionId?: string;
  candidateId?: string;
  stage: WorkflowStage;
  entries: WorkflowEntry[];
  version: number;
}
export interface WorkflowCandidate {
  id: string;
  title: string;
  source: string;
  roundId?: string;
  feedbackId?: string;
}
export interface WorkflowBoard {
  rounds: WorkflowRound[];
  candidates: WorkflowCandidate[];
  choices: WorkflowChoice[];
}
export interface WorkflowChoice {
  id: string;
  title: string;
  kind: "asset" | "task" | "pipeline" | "decision" | "topic";
  topicId?: string;
  status?: string;
}
export type WorkflowCommand =
  | { type: "candidate"; id: string; title: string; source: string }
  | { type: "batch"; candidates: Array<{ id: string; title: string }>; source: string }
  | {
      type: "start";
      id: string;
      product: string;
      edition: string;
      owner: string;
      question: string;
      criteria: string;
      topicId: string;
      decisionId?: string;
      candidateId?: string;
    }
  | { type: "topic"; roundId: string; expectedVersion: number; topicId: string }
  | { type: "entry"; roundId: string; expectedVersion: number; entry: WorkflowEntry }
  | { type: "advance"; roundId: string; expectedVersion: number; decisionId?: string }
  | { type: "capture"; roundId: string; feedbackId: string };

export class WorkflowConflict extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new WorkflowConflict(message);
}

export function createWorkflowRound(input: Extract<WorkflowCommand, { type: "start" }>): WorkflowRound {
  return {
    id: input.id,
    product: input.product,
    edition: input.edition,
    owner: input.owner,
    question: input.question,
    criteria: input.criteria,
    topicIds: [input.topicId],
    decisionId: input.decisionId,
    candidateId: input.candidateId,
    entries: [],
    stage: input.decisionId ? "make" : "plan",
    version: 1,
  };
}

function sameEntryValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  return left === right;
}

type RoundChange = Extract<WorkflowCommand, { expectedVersion: number }>;
export function changeWorkflowRound(round: WorkflowRound, command: RoundChange): WorkflowRound {
  if (command.type === "topic" && round.topicIds.includes(command.topicId)) return round;
  if (command.type === "entry") {
    const previous = round.entries.find((item) => item.id === command.entry.id);
    if (previous) {
      const keys = new Set([
        ...Object.keys(previous),
        ...Object.keys(command.entry),
      ]) as Set<keyof WorkflowEntry>;
      check(
        [...keys].every((key) =>
          (key === "assetIds" && command.entry.assetIds === undefined)
            || sameEntryValue(previous[key], command.entry[key]),
        ),
        "记录标识已被使用，请重新打开表单。",
      );
      return round;
    }
  }
  check(round.version === command.expectedVersion, "此版本已有更新，请刷新后重试。");
  check(round.stage !== "closed", "本轮已结案。");
  const next = { ...round, version: round.version + 1 };
  if (command.type === "topic") return { ...next, topicIds: [...round.topicIds, command.topicId] };
  if (command.type === "advance") {
    if (round.stage === "plan") {
      check(command.decisionId, "请先选择已接受的决策。");
      return { ...next, decisionId: command.decisionId, stage: "make" };
    }
    if (round.stage === "make") {
      check(
        round.entries.some((e) => e.kind === "build"),
        "请先登记已验收的可玩构建。",
      );
      return { ...next, stage: "release" };
    }
    check(
      round.stage === "release" && round.entries.some((e) => e.kind === "published"),
      "请先登记公开发布回执。",
    );
    return { ...next, stage: "growth" };
  }
  const entry = { ...command.entry };
  if (entry.kind === "build") {
    entry.assetIds = Array.from(
      new Set(round.entries.filter((e) => e.kind === "asset" && e.reference).map((e) => e.reference!)),
    );
  }
  if (entry.kind === "build")
    check(/^[0-9a-f]{64}$/i.test(entry.fingerprint ?? ""), "请填写构建文件的 SHA-256。");
  if (entry.kind === "metrics" && monetaryMetric(entry.metric)) {
    check(
      /^\d{1,15}(?:\.\d{1,4})?$/.test(entry.amount ?? "") && /^[A-Z]{3}$/.test(entry.currency ?? ""),
      "请填写金额及三位币种代码。",
    );
  } else if (entry.kind === "metrics")
    check(
      entry.metric && Number.isSafeInteger(entry.value) && (entry.value ?? -1) >= 0,
      "请填写指标及有效数量。",
    );
  if (entry.kind === "published" || entry.kind === "campaign") {
    let valid = false;
    try {
      valid = ["https:", "http:"].includes(new URL(entry.evidence).protocol);
    } catch {
      /* 格式无效 */
    }
    check(valid, "请填写可回查的 HTTP 或 HTTPS 链接。");
  }
  const parent = round.entries.find((e) => e.id === entry.reference);
  const generatedVideo = entry.kind === "video" && Boolean(entry.assetIds?.length);
  if (
    ["package", "submitted", "reviewing", "unconfirmed", "published"].includes(entry.kind) ||
    (entry.kind === "video" && (!generatedVideo || Boolean(entry.reference)))
  ) {
    check(parent?.kind === "build", "请关联本轮已验收的构建。");
  }
  if (entry.kind === "campaign") {
    check(
      entry.channel && entry.reviewDate && entry.reviewDate >= entry.date,
      "请填写渠道，并选择活动开始当天或之后的复盘日期。",
    );
    let valid = false;
    try {
      valid = ["https:", "http:"].includes(new URL(entry.destination ?? "").protocol);
    } catch {
      /* 缺少下载入口 */
    }
    check(valid, "请填写可回查的下载入口。");
  }
  if (entry.kind === "campaign") check(parent?.kind === "published", "请关联本轮公开发布回执。");
  if (entry.kind === "feedback") check(parent?.kind === "campaign", "请关联反馈来源活动。");
  if (["published", "submitted", "reviewing", "unconfirmed"].includes(entry.kind)) {
    check(round.stage === "release" || round.stage === "growth", "进入发布阶段后可登记发布回执。");
  }
  if (entry.kind === "review") {
    check(entry.verdict, "请选择本轮结论。");
    return { ...next, entries: [...round.entries, entry], stage: "closed" };
  }
  return { ...next, entries: [...round.entries, entry] };
}
