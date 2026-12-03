/** 项目产品工作流的查询与人工记录命令。外部渠道均由人提交回执。 */
import type { Express } from "express";
import { entryKinds, metrics } from "council-orchestrator/product-workflow";
import { z } from "zod/v4";
import { normalizeProjectPath } from "../../project-path.js";
import { sendSuccess } from "../responses.js";
import { parse, type HttpRouteContext } from "./context.js";

const id = z.string().trim().min(1).max(256);
const title = z.string().trim().min(1).max(240);
const body = z.string().trim().min(1).max(8000);
const project = z.string().trim().min(1);
const change = { roundId: id, expectedVersion: z.int().positive() };
const entry = z.strictObject({
  id,
  kind: z.enum(entryKinds),
  title,
  evidence: body,
  reference: id.optional(),
  fingerprint: z
    .string()
    .regex(/^[a-f\d]{64}$/i)
    .optional(),
  commit: z
    .string()
    .regex(/^[a-f0-9]{7,64}$/i)
    .optional(),
  assetIds: z.array(id).max(16).optional(),
  channel: title.optional(),
  destination: z.url({ protocol: /^https?$/ }).optional(),
  reviewDate: z.iso.date().optional(),
  date: z.iso.date(),
  verdict: z.enum(["continue", "iterate", "pause"]).optional(),
  metric: z.enum(metrics).optional(),
  amount: z.string().max(20).optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  value: z.int().nonnegative().optional(),
});
const command = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("candidate"), id, title, source: body }),
  z.strictObject({
    type: z.literal("batch"),
    candidates: z.array(z.strictObject({ id, title })).min(1).max(100),
    source: body,
  }),
  z.strictObject({
    type: z.literal("start"),
    id,
    product: title,
    edition: title,
    owner: title,
    question: body,
    criteria: body,
    topicId: z.union([id, z.literal("")]),
    decisionId: id.optional(),
    candidateId: id.optional(),
  }),
  z.strictObject({ type: z.literal("topic"), ...change, topicId: id }),
  z.strictObject({ type: z.literal("entry"), ...change, entry }),
  z.strictObject({ type: z.literal("advance"), ...change, decisionId: id.optional() }),
  z.strictObject({ type: z.literal("capture"), roundId: id, feedbackId: id }),
]);

export function registerWorkflowRoutes(app: Express, { database }: HttpRouteContext): void {
  app.get("/api/v1/workflows", (req, res) => {
    const input = parse(z.strictObject({ project }), req.query);
    sendSuccess(res, database.workflows.read(normalizeProjectPath(input.project)!));
  });
  app.post("/api/v1/workflows", (req, res) => {
    const input = parse(z.strictObject({ project, command }), req.body);
    sendSuccess(res, database.workflows.apply(normalizeProjectPath(input.project)!, input.command));
  });
}
