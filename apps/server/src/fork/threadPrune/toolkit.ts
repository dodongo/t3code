import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Random from "effect/Random";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { readPruneBlocker } from "./projection.ts";
import { pruneClientLabel, pruneDays, pruneResult } from "./protocol.ts";

const authorized = (scope: typeof McpInvocationContext.Service | undefined) =>
  scope?.thread === undefined &&
  scope?.client?.label === pruneClientLabel &&
  scope.client.access === "full-access" &&
  scope.client.linked !== true &&
  scope.client.narrowedTo === undefined;

export const enabledForPruneCli = () => {
  const fiber = Fiber.getCurrent();
  return authorized(fiber && Context.getOrUndefined(fiber.context, McpInvocationContext));
};

export const toolkit = Toolkit.make(
  Tool.make("t3_thread_prune", {
    description: "List or delete idle thread families through the guarded T3 delete command.",
    parameters: Schema.Struct({ days: pruneDays, apply: Schema.Boolean }),
    success: pruneResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      ProjectionStoreV2,
      OrchestratorV2,
      McpInvocationContext,
      ThreadManagementService,
    ],
  })
    .annotate(McpSchema.EnabledWhen, enabledForPruneCli)
    .annotate(Tool.Destructive, true),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_thread_prune: McpToolAccess.writesEnvironment(({ days, apply }, check) =>
    Effect.gen(function* () {
      if (!authorized(yield* McpInvocationContext)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only the local thread prune CLI can prune threads.",
        });
      }
      const store = yield* ProjectionStoreV2;
      const orchestrator = yield* OrchestratorV2;
      const cutoff = DateTime.subtract(yield* DateTime.now, { days });
      const cutoffMillis = DateTime.toEpochMillis(cutoff);
      const snapshot = yield* store.getShellSnapshot();
      const threads = [...snapshot.threads, ...snapshot.archivedThreads];
      const cascades = new Map<ThreadId, ReadonlyArray<ThreadId>>();
      const descendants = new Set<ThreadId>();
      for (const thread of threads) {
        const ids = yield* orchestrator.liveDeletionCascadeIds(thread.id);
        if (ids.length > 0) cascades.set(thread.id, ids);
        for (const id of ids) descendants.add(id);
      }
      const entries: Array<(typeof pruneResult.Type.entries)[number]> = [];
      const skipped: Record<string, number> = {};
      for (const thread of threads) {
        if (descendants.has(thread.id)) {
          skipped["cascade-descendant"] = (skipped["cascade-descendant"] ?? 0) + 1;
          continue;
        }
        const cascade = cascades.get(thread.id) ?? [];
        let blocked = false;
        for (const id of [thread.id, ...cascade]) {
          const reason = yield* readPruneBlocker(store, id, cutoffMillis);
          if (reason !== null) {
            const key = id === thread.id ? reason : `descendant-${reason}`;
            skipped[key] = (skipped[key] ?? 0) + 1;
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
        entries.push({
          threadId: thread.id,
          title: thread.title,
          project: thread.projectId ?? "No project",
          lastActivity: DateTime.formatIso(thread.updatedAt),
          count: cascade.length + 1,
          outcome: "candidate",
        });
      }
      if (!apply) return { entries, skipped };
      const nonce = `${yield* Random.next}-${yield* Random.next}`;
      for (const [index, entry] of entries.entries()) {
        yield* check;
        entries[index] = yield* orchestrator
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`thread-prune:${nonce}:${index}`),
            threadId: entry.threadId,
            onlyIfIdleBefore: DateTime.formatIso(cutoff),
          })
          .pipe(
            Effect.map(({ storedEvents, pruneBlocker }): (typeof entries)[number] => {
              const count = storedEvents.filter(
                ({ event }) => event.type === "thread.deleted",
              ).length;
              return count === 0
                ? {
                    ...entry,
                    count,
                    outcome: "kept",
                    reason: pruneBlocker ?? "no deletion committed",
                  }
                : { ...entry, count, outcome: "deleted" };
            }),
            Effect.catch((error) =>
              Effect.succeed({
                ...entry,
                count: 0,
                outcome: "failed" as const,
                reason: error.message,
              }),
            ),
          );
      }
      return { entries, skipped };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure"
          ? error
          : new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    ),
  ),
});
