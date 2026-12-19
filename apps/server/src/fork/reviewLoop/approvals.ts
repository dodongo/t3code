import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { normalizeEvidenceReport, reviewHeader } from "./report.ts";
import {
  DEFAULT_REVIEW_APPROVE_SCORE,
  reviewTaskHead,
  evidenceProfile,
  isEvidenceModel,
} from "./hooks.ts";

const recentReviewTaskLimit = 50;

export const layerReadModel = ForkReadModel.layer;

export const toolkit = Toolkit.make(
  Tool.make("t3_review_approvals", {
    description:
      "Read code council approvals and, for evidenceHead, the independently approved recording SHA-256. Does not acknowledge child results.",
    parameters: Schema.Struct({
      threadId: ThreadId,
      evidenceHead: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/))),
    }),
    success: Schema.Struct({
      isChild: Schema.Boolean,
      approvedHeads: Schema.Array(Schema.String),
      approvedRecording: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [ForkReadModel, ServerSettingsService],
  })
    .annotate(Tool.Title, "Read review approvals")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_review_approvals: McpToolAccess.reads(({ threadId, evidenceHead }) =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const { isDelegatedChild } = yield* store.thread(threadId);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      const reviewers = (delegation.mainProfiles ?? Object.keys(delegation.profiles)).filter(
        (name) => delegation.profiles[name]?.reviewLoop !== undefined,
      );
      const profiles = reviewers.filter((name) => name !== evidenceProfile);
      const tasks = yield* store.childReviewTasks(threadId, profiles, recentReviewTaskLimit);
      const approvedHeads: string[] = [];
      for (const [head, reviews] of Map.groupBy(tasks, (task) => reviewTaskHead(task.prompt))) {
        if (head === undefined) continue;
        const votes = new Map<string, "pending" | "finished" | "approved">();
        for (const { profile, status, result } of reviews) {
          if (votes.has(profile)) continue;
          if (status === "failed" || status === "interrupted" || status === "cancelled") {
            votes.set(profile, "finished");
            continue;
          }
          const header = reviewHeader(result ?? "");
          if (status !== "completed" || header?.[3]?.toLowerCase() !== head) {
            votes.set(profile, "pending");
            continue;
          }
          const threshold =
            delegation.profiles[profile]?.reviewLoop?.approveScore ?? DEFAULT_REVIEW_APPROVE_SCORE;
          votes.set(
            profile,
            header[1] === "APPROVE" && Number(header[2]) >= threshold ? "approved" : "finished",
          );
        }
        const outcomes = new Set(votes.values());
        if (votes.size === profiles.length && !outcomes.has("pending") && outcomes.has("approved"))
          approvedHeads.push(head);
      }
      const council = { isChild: isDelegatedChild, approvedHeads };
      if (evidenceHead === undefined) return council;
      const blocked = { ...council, approvedRecording: null };
      if (isDelegatedChild || !reviewers.includes(evidenceProfile)) return blocked;
      const attempts = yield* store.childReviewTasks(
        threadId,
        [evidenceProfile],
        recentReviewTaskLimit,
      );
      const latest = attempts.find(({ prompt }) => reviewTaskHead(prompt) === evidenceHead);
      if (latest?.status !== "completed" || !latest.result) return blocked;
      const [, , recordingLine, replayLine] = latest.prompt.split(/\r?\n/, 4);
      const recording = /^RECORDING: ([a-f0-9]{64})$/.exec(recordingLine ?? "")?.[1];
      const replay = replayLine === "REPLAY: COMMANDS" ? "COMMANDS" : "AGENT-DEVICE";
      const report = normalizeEvidenceReport(latest.result);
      const header = reviewHeader(report);
      const score =
        delegation.profiles[evidenceProfile]?.reviewLoop?.approveScore ??
        DEFAULT_REVIEW_APPROVE_SCORE;
      const execution = yield* store.reviewExecution(latest.id);
      if (
        !recording ||
        header?.[1] !== "APPROVE" ||
        Number(header[2]) < score ||
        header[3]?.toLowerCase() !== evidenceHead ||
        header.input !== report ||
        !report.startsWith(
          `RECORDING: ${recording}\nVIEWED: PASS\n${replay}: PASS\n`,
          header[0].length,
        ) ||
        !isEvidenceModel(execution?.selection, execution?.preference)
      )
        return blocked;
      return { ...council, approvedRecording: recording };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message }),
      ),
    ),
  ),
});
