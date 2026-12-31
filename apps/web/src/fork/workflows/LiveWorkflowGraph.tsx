import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import type { WorkflowThreadTarget } from "~/components/workflows/WorkflowRunFeed";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { T } from "gt-react";
import type { GraphTarget } from "@t3tools/shared/workflowRunLinks";
import { WorkflowGraph } from "./WorkflowGraph";

export function LiveWorkflowGraph({
  environmentId,
  target,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: GraphTarget;
  readonly onOpenThread?: (thread: WorkflowThreadTarget) => void;
}) {
  const navigate = useNavigate();
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const requested = "runId" in target ? target.runId : undefined;
  const name = "workflow" in target ? target.workflow : undefined;
  const definition = live.data?.workflows.find((item) => item.name === name);
  const latest =
    definition &&
    live.data?.runs.find((item) => item.workflow === name && item.version === definition.version);
  const runId = requested ?? latest?.runId;
  const detail = useEnvironmentQuery(
    runId === undefined ? null : serverEnvironment.workflowRun({ environmentId, input: { runId } }),
  );
  if (live.error || (runId && detail.error))
    return <p role="alert">{live.error ?? detail.error}</p>;
  if (!live.data || (runId && detail.data?.run.runId !== runId))
    return (
      <p role="status">
        <T>Loading workflow…</T>
      </p>
    );
  const workflow = name ?? detail.data?.run.workflow;
  if (!workflow || (name && !definition))
    return (
      <p role="alert">
        <T>Workflow definition not found.</T>
      </p>
    );
  return (
    <WorkflowGraph
      key={runId ?? workflow}
      snapshot={live.data}
      workflow={workflow}
      detail={runId ? detail.data : null}
      onOpenThread={onOpenThread}
      openRun={(step) => {
        if (!runId) return;
        void navigate({
          to: "/workflows",
          search: {
            env: environmentId,
            run: runId,
            ...(step?.threadId
              ? {
                  pane: [
                    {
                      thread: step.threadId,
                      ...(step.environmentId ? { env: step.environmentId } : {}),
                    },
                  ],
                }
              : {}),
          },
        });
      }}
    />
  );
}
