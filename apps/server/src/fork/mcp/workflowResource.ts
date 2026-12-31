import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { WorkflowRunDetail, WorkflowRunsSnapshot } from "@t3tools/contracts/workflow";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type { McpAppReference } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { Workflows } from "../../workflows/Workflows.ts";

export function workflowResourceTarget(item: OrchestrationV2TurnItem, app: McpAppReference) {
  if (
    item.type !== "dynamic_tool" ||
    item.toolName !== "t3-workflow.visualize" ||
    item.status !== "completed" ||
    item.nativeItemRef !== null ||
    item.providerTurnId !== null ||
    item.runId === null ||
    !item.id.startsWith(derive.runSignalTurnItem({ runId: item.runId, signal: "inline:" })) ||
    app.server !== "t3-workflow" ||
    app.tool !== "visualize" ||
    app.attachmentId !== "builtin:workflow-graph"
  ) return undefined;
  const match = /^ui:\/\/t3-workflow\/(run|definition)\/([^/]+)$/u.exec(app.resourceUri);
  if (!match?.[2]) return undefined;
  try {
    const target = decodeURIComponent(match[2]);
    if (encodeURIComponent(target) !== match[2]) return undefined;
    return { run: match[1] === "run", target };
  } catch {
    return undefined;
  }
}

export const readWorkflowResource = Effect.fn("readWorkflowResource")(function* (
  workflows: Pick<Workflows["Service"], "watch" | "get" | "list">,
  selection: NonNullable<ReturnType<typeof workflowResourceTarget>>,
) {
  const initial = Option.getOrUndefined(yield* Stream.runHead(workflows.watch));
  if (initial === undefined || !("workflows" in initial)) return null;
  const selected = selection.run ? yield* workflows.get(selection.target) : null;
  const workflow = selected?.run.workflow ?? selection.target;
  const definition = initial.workflows.find(
    (item) => item.name === workflow && (selected === null || item.version === selected.run.version),
  );
  if (definition === undefined && selected === null) return null;
  const scheduler = initial.workflows.find((item) => item.name === definition?.graph?.triggeredBy);
  const definitions = [...(definition ? [definition] : []), ...(scheduler ? [scheduler] : [])];
  const runs = yield* workflows.list();
  const latest = (name: string, version: number) =>
    runs.find((run) => run.workflow === name && run.version === version);
  const definitionRun = definition && latest(definition.name, definition.version);
  const detail: WorkflowRunDetail | null = selected ?? (definitionRun ? yield* workflows.get(definitionRun.runId) : null);
  const snapshot: WorkflowRunsSnapshot = {
    workflows: definitions,
    scheduled: (initial.scheduled ?? []).filter((slot) => slot.workflow === (scheduler ?? definition)?.name),
    runs: definitions.flatMap(({ name, version }) => {
      const run = latest(name, version);
      if (!run) return [];
      const { runId, workflow, version: runVersion, title, status, pauses, retired, startedAt, updatedAt, endedAt } = run;
      return [{ runId, workflow, version: runVersion, title, status, pauses, retired, startedAt, updatedAt, endedAt, detail: null, result: null, resumesAt: null, parentRunId: null, parentStep: null }];
    }),
    questions: [],
  };
  return { workflow, snapshot, detail: detail && { run: detail.run, steps: detail.steps, references: detail.references } };
});
