import { OrchestratorMcpFailure, ThreadId, type RunId } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { parseReviewHeader } from "./hooks.ts";

export const layerReadModel = ForkReadModel.layer;

export const toolkit = Toolkit.make(
  Tool.make("t3_review_approvals", {
    description:
      "Read approved Git heads from completed reviewer runs for a T3 thread without acknowledging child results.",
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
      const { parentThreadId } = yield* store.thread(threadId);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      const profiles = Object.entries(delegation.profiles).flatMap(([name, profile]) =>
        profile.reviewLoop === undefined ? [] : [name],
      );
      const runs = yield* store.completedChildReviewRuns(threadId, profiles);
      const byThread = new Map<ThreadId, RunId[]>();
      for (const run of runs) {
        const ids = byThread.get(run.threadId);
        if (ids === undefined) byThread.set(run.threadId, [run.runId]);
        else ids.push(run.runId);
      }
      const approvals = new Map<RunId, string>();
      for (const [child, ids] of byThread) {
        const replies = yield* store.finalReplies(child, ids);
        for (const [index, id] of ids.entries()) {
          const { approved, head } = parseReviewHeader(replies[index] ?? "");
          if (approved && head !== undefined) approvals.set(id, head);
        }
      }
      const approvedHeads = runs.flatMap(({ runId }) => approvals.get(runId) ?? []);
      return { isChild: parentThreadId !== null, approvedHeads };
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: cause.message }),
      ),
    ),
  ),
});
