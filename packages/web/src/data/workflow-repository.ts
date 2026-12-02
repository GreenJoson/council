/** HTTP、桌面服务及 mock 的产品工作流入口。项目路径在创建仓储时固定，切换项目会重建。 */
import {
  changeWorkflowRound,
  createWorkflowRound,
  type WorkflowBoard,
  type WorkflowCommand,
} from "council-orchestrator/product-workflow";
import { resolveApiBaseUrl } from "./project-files";
import { createAssetRepository } from "./assets/create-asset-repository";
import { createPipelineRepository } from "./pipelines/create-pipeline-repository";
import { createTaskRepository } from "./tasks/create-task-repository";
import { createApiUrl, jsonRequest, requestApiData } from "./http-client";
import { readProjectPathConfig } from "./project-path";
import type { WorkspaceSnapshot } from "../types/council";

const previews = new Map<string, WorkflowBoard>();
export function createWorkflowRepository(path: string | undefined, projectId: string) {
  const mode = import.meta.env.VITE_COUNCIL_DATA_MODE ?? "mock";

  const project = mode === "http" ? readProjectPathConfig(import.meta.env.VITE_COUNCIL_PROJECT_PATH) : path;
  async function request(command?: WorkflowCommand): Promise<WorkflowBoard> {
    if (!project) throw new Error("请先选择项目目录。");
    const base = await resolveApiBaseUrl();
    if (!base) throw new Error("工作流服务地址未配置。");
    const url = createApiUrl(base, "/api/v1/workflows", command ? {} : { project });
    return requestApiData(
      fetch,
      url,
      (value) => {
        const board = value as WorkflowBoard;
        if (
          !board ||
          !Array.isArray(board.rounds) ||
          !Array.isArray(board.candidates) ||
          !Array.isArray(board.choices)
        ) {
          throw new Error("工作流数据结构无效。");
        }
        return board;
      },
      command ? jsonRequest({ project, command }) : undefined,
    );
  }
  const getMock = async (workspace: WorkspaceSnapshot): Promise<WorkflowBoard> => {
    const board = previews.get(projectId) ?? { rounds: [], candidates: [], choices: [] };
    const [tasks, pipelines, assets] = await Promise.all([
      createTaskRepository().listTasks(),
      createPipelineRepository().listPipelines(),
      createAssetRepository().listAssets(),
    ]);
    return {
      ...board,
      choices: [
        ...tasks
          .filter((row) => !row.topicId && row.kind !== "pipeline")
          .map((row) => ({
            id: row.id,
            title: row.title,
            kind: "task" as const,
            status: row.status,
          })),
        ...pipelines.items.map((row) => ({
          id: row.id,
          title: row.title,
          kind: "pipeline" as const,
          status: row.taskStatus,
        })),
        ...assets.items.map((row) => ({
          id: row.id,
          title: row.kind + " · " + row.sha256.slice(0, 16),
          kind: "asset" as const,
        })),
        ...workspace.topics.flatMap((topic) => [
          { id: topic.id, title: topic.title, kind: "topic" as const, topicId: topic.id },
          ...topic.decisions
            .filter((d) => d.status === "accepted")
            .map((d) => ({
              id: d.id,
              title: d.title,
              kind: "decision" as const,
              topicId: topic.id,
            })),
          ...topic.workItems.map((w) => ({
            id: w.id,
            title: w.title,
            kind: "task" as const,
            topicId: topic.id,
            status: w.status,
          })),
        ]),
      ],
    };
  };
  return {
    read: async (workspace: WorkspaceSnapshot) => (mode === "mock" ? getMock(workspace) : request()),
    async apply(command: WorkflowCommand, workspace: WorkspaceSnapshot) {
      if (mode !== "mock") return request(command);
      let board = await getMock(workspace);
      if (command.type === "batch") {
        const added = command.candidates.filter((item) => !board.candidates.some((c) => c.id === item.id));
        board = {
          ...board,
          candidates: [...added.map((item) => ({ ...item, source: command.source })), ...board.candidates],
        };
      } else if (command.type === "candidate") {
        board = {
          ...board,
          candidates: [{ id: command.id, title: command.title, source: command.source }, ...board.candidates],
        };
      } else if (command.type === "start") {
        if (
          board.rounds.some(
            (r) =>
              (r.product === command.product && r.edition === command.edition) ||
              (command.candidateId && r.candidateId === command.candidateId),
          )
        )
          throw new Error("该版本或候选已有工作流。");
        board = { ...board, rounds: [createWorkflowRound(command), ...board.rounds] };
      } else if (command.type === "capture") {
        const round = board.rounds.find((r) => r.id === command.roundId);
        const entry = round?.entries.find((e) => e.id === command.feedbackId && e.kind === "feedback");
        if (
          round &&
          entry &&
          !board.candidates.some((c) => c.feedbackId === entry.id && c.roundId === round.id)
        ) {
          board = {
            ...board,
            candidates: [
              {
                id: crypto.randomUUID(),
                title: entry.title,
                source: entry.evidence,
                roundId: round.id,
                feedbackId: entry.id,
              },
              ...board.candidates,
            ],
          };
        }
      } else {
        board = {
          ...board,
          rounds: board.rounds.map((r) => (r.id === command.roundId ? changeWorkflowRound(r, command) : r)),
        };
      }
      previews.set(projectId, board);
      return board;
    },
  };
}
