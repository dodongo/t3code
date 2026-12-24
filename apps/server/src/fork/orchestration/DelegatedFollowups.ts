import type { NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
  subagentStopNotice,
} from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecords,
  ProjectionStoreV2Shape,
} from "../../orchestration-v2/ProjectionStore.ts";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "../../orchestration-v2/RestartBackgroundNote.ts";

export const DELEGATED_CHILD_RUN_WINDOW = 20;

export type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

export function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

export const inheritedFollowupRuns = (
  child: DelegatedChildControls,
  ids: ReadonlyArray<NodeId>,
) => [
  ...new Map(
    ids.flatMap((id) => delegatedTaskRuns(child, id)).map((run) => [run.id, run]),
  ).values(),
];

export const followupAwaitsWork = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  child: DelegatedChildControls,
) =>
  delegatedTaskAwaitsWork(runs, child) ||
  runs.some(
    (run) =>
      delegatedTaskTerminalStatus(run.status) === null &&
      !(run.status === "queued" && run.queueHeld === true),
  );

export const makeDelegatedTaskHoldsCompletion = <E>(
  awaitsRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<boolean, E>,
  childAwaitsFollowUp: (
    child: Pick<DelegatedChildControls, "turnItems">,
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) => Effect.Effect<boolean, E>,
) =>
  Effect.fnUntraced(function* (
    childControls: DelegatedChildControls,
    taskRuns: ReadonlyArray<OrchestrationV2Run>,
    childRun: OrchestrationV2Run,
    inheritedRuns: ReadonlyArray<OrchestrationV2Run>,
    cancelled: boolean,
    settledContinuationOf?: RunId,
  ) {
    if (
      delegatedTaskAwaitsWork(
        taskRuns,
        cancelled ? { subagents: childControls.subagents, providerThreads: [] } : childControls,
      )
    )
      return true;
    if (followupAwaitsWork(inheritedRuns, childControls)) return true;
    const inheritedRestart = yield* Effect.forEach(
      inheritedRuns.filter((run) => run.id !== settledContinuationOf),
      awaitsRestartContinuation,
    );
    return (
      inheritedRestart.includes(true) ||
      (yield* childAwaitsFollowUp(
        childControls,
        taskRuns.length === 0 ? childControls.runs : taskRuns,
        childRun,
        settledContinuationOf,
      ))
    );
  });

export function makeFollowupConsolidation<E, WE>(
  projectionStore: ProjectionStoreV2Shape,
  delegatedTaskHoldsCompletion: ReturnType<typeof makeDelegatedTaskHoldsCompletion<E>>,
  writeSystemEvents: (
    events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>,
    effects: [],
    options: { readonly followupOwnerTaskId: NodeId },
  ) => Effect.Effect<unknown, WE>,
) {
  const supersedeFollowupEvents = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    childThreadId: ThreadId,
    previousTasks: ReadonlyArray<OrchestrationV2Subagent>,
    now: DateTime.Utc,
    settledContinuationOf?: RunId,
  ) {
    const closed: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
    const superseded = new Set<NodeId>();
    if (previousTasks.length === 0) return { closed, superseded };
    const ids = previousTasks.map((task) => task.id);
    const inheritedByTask = yield* Effect.forEach(ids, (id) =>
      projectionStore.getInheritedFollowupIds(childThreadId, id),
    );
    const controls = yield* projectionStore.getDelegatedChildControls(childThreadId, {
      taskIds: [...new Set([...ids, ...inheritedByTask.flat()])],
      windowSize: DELEGATED_CHILD_RUN_WINDOW,
    });
    const previous = yield* projectionStore.getThreadRecords(
      parentThreadId,
      ["nodes", "turnItems"],
      {
        nodeIds: ids,
        turnItemNodeIds: ids,
        turnItemTypes: ["subagent"],
      },
    );
    for (const [index, prior] of previousTasks.entries()) {
      if (prior.cancelledRunId !== undefined) continue;
      const runs = delegatedTaskRuns(controls, prior.id);
      const resultRun = delegatedTaskResultRun(runs, controls.messages);
      if (resultRun === undefined || delegatedTaskTerminalStatus(runOutcome(resultRun)) === null)
        continue;
      if (
        !(yield* delegatedTaskHoldsCompletion(
          controls,
          runs,
          resultRun,
          inheritedFollowupRuns(controls, inheritedByTask[index] ?? []),
          false,
          settledContinuationOf,
        ))
      )
        continue;
      superseded.add(prior.id);
      const runIds = runs.map((run) => run.id);
      const reports = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems"],
        {
          messageRoles: ["assistant"],
          messageRunIds: runIds,
          turnItemRunIds: runIds,
          turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        },
      );
      const result =
        runs
          .toSorted((a, b) => b.ordinal - a.ordinal)
          .flatMap((run) => {
            const report = subagentResultForRun({ ...reports, runs, providerTurns: [] }, run);
            return report.messageId === null && report.turnItemId === null ? [] : [report.text];
          })[0] ?? "Replaced by a newer follow-up.";
      const scope = {
        threadId: parentThreadId,
        ...(prior.runId === null ? {} : { runId: prior.runId }),
        nodeId: prior.id,
        occurredAt: now,
      };
      const settled = { status: "completed" as const, completedAt: now };
      closed.push({
        ...scope,
        type: "subagent.updated",
        payload: {
          ...prior,
          ...settled,
          result,
          updatedAt: now,
          completionDelivery: { state: "disposed", observedByRunId: null },
        },
      });
      const node = previous.nodes.find((row) => row.id === prior.id);
      if (node !== undefined) {
        closed.push({ ...scope, type: "node.updated", payload: { ...node, ...settled } });
      }
      const item = previous.turnItems.find(
        (row) => row.type === "subagent" && row.subagentId === prior.id,
      );
      if (item?.type === "subagent") {
        closed.push({
          ...scope,
          type: "turn-item.updated",
          payload: { ...item, ...settled, result, updatedAt: now },
        });
      }
    }
    return { closed, superseded };
  });

  const consolidateFollowups = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    childThreadId: ThreadId,
    open: ReadonlyArray<OrchestrationV2Subagent>,
    settledContinuationOf?: RunId,
  ) {
    if (open.length < 2) return { owner: open[0], superseded: new Set<NodeId>() };
    const ids = new Set(open.map((task) => task.id));
    const { runs } = yield* projectionStore.getDelegatedChildControls(childThreadId, {
      taskIds: [...ids],
      windowSize: DELEGATED_CHILD_RUN_WINDOW,
    });
    const firstOrdinals = new Map<NodeId, number>();
    for (const run of runs) {
      if (
        run.delegatedTaskId !== undefined &&
        ids.has(run.delegatedTaskId) &&
        !firstOrdinals.has(run.delegatedTaskId)
      )
        firstOrdinals.set(run.delegatedTaskId, run.ordinal);
    }
    const [owner, ...previous] = open.toSorted(
      (a, b) =>
        (firstOrdinals.get(b.id) ?? -1) - (firstOrdinals.get(a.id) ?? -1) ||
        DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt) ||
        b.id.localeCompare(a.id),
    );
    if (owner === undefined) return { owner, superseded: new Set<NodeId>() };
    const now = yield* DateTime.now;
    const { closed, superseded } = yield* supersedeFollowupEvents(
      parentThreadId,
      childThreadId,
      previous,
      now,
      settledContinuationOf,
    );
    if (closed.length === 0) return { owner, superseded };
    yield* writeSystemEvents(
      [
        ...closed,
        {
          type: "subagent.updated",
          threadId: parentThreadId,
          nodeId: owner.id,
          occurredAt: now,
          payload: owner,
        },
      ],
      [],
      { followupOwnerTaskId: owner.id },
    );
    return { owner, superseded };
  });
  return { supersedeFollowupEvents, consolidateFollowups };
}

export const inheritedFollowupResultText = Effect.fnUntraced(function* (
  projectionStore: ProjectionStoreV2Shape,
  childThreadId: ThreadId,
  taskId: NodeId,
  childProjection: Parameters<typeof subagentStopNotice>[0],
  childRun: OrchestrationV2Run,
  terminalStatus: OrchestrationV2Subagent["status"],
  result: ReturnType<typeof subagentResultForRun>,
  inheritedRuns: ReadonlyArray<OrchestrationV2Run>,
) {
  if (
    terminalStatus === "completed" &&
    result.messageId === null &&
    result.turnItemId === null &&
    subagentStopNotice(childProjection, childRun) === undefined
  ) {
    const inheritedWakes = inheritedRuns
      .filter((run) => run.delegatedTaskId === undefined)
      .toSorted((a, b) => b.ordinal - a.ordinal);
    if (inheritedWakes.length > 0) {
      const ids = inheritedWakes.map((run) => run.id);
      const reports = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["messages", "turnItems"],
        {
          followupReportAfterHandoff: taskId,
          messageRoles: ["assistant"],
          messageRunIds: ids,
          turnItemRunIds: ids,
          turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
        },
      );
      for (const run of inheritedWakes) {
        const report = subagentResultForRun({ ...reports, providerTurns: [] }, run);
        if (
          report.messageId === null &&
          report.turnItemId === null &&
          subagentStopNotice(reports, run) === undefined
        )
          continue;
        return report.text;
      }
    }
  }
  return result.text;
});
