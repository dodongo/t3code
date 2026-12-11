import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { DEFAULT_REVIEW_APPROVE_SCORE, reviewTaskHead } from "./hooks.ts";

const recentReviewTaskLimit = 50;

export const layerReadModel = ForkReadModel.layer;

export const toolkit = Toolkit.make(
  Tool.make("t3_review_approvals", {
    description:
      "Read Git heads with a finished review council and at least one approval, without acknowledging child results.",
    parameters: Schema.Struct({ threadId: ThreadId }),
    success: Schema.Struct({ isChild: Schema.Boolean, approvedHeads: Schema.Array(Schema.String) }),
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
  t3_review_approvals: McpToolAccess.reads(({ threadId }) =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const { isDelegatedChild } = yield* store.thread(threadId);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      const profiles = (delegation.mainProfiles ?? Object.keys(delegation.profiles)).filter(
        (name) => delegation.profiles[name]?.reviewLoop !== undefined,
      );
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
          const header =
            /^\s*VERDICT: (APPROVE|CHANGES)\r?\nSCORE: ([1-5])\/5\r?\nHEAD: ([0-9a-fA-F]{40})(?:\r?\n|$)/.exec(
              result?.replace(
                /^Requested model [^\r\n]+; the provider reported running [^\r\n]+\.\n\n/,
                "",
              ) ?? "",
            );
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
      return { isChild: isDelegatedChild, approvedHeads };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message }),
      ),
    ),
  ),
});
