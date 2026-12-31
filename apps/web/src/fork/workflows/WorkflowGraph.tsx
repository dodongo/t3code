import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  CornerDownRightIcon,
  RefreshCcwIcon,
  XIcon,
} from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState, useRef, useLayoutEffect } from "react";
import type { WorkflowThreadTarget } from "~/components/workflows/WorkflowRunFeed";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { type GraphNode, type GraphTarget, workflowGraphNodes } from "./graph";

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

export function WorkflowGraph({
  snapshot,
  workflow,
  detail,
  onOpenThread,
  openRun,
}: {
  readonly snapshot: WorkflowRunsSnapshot;
  readonly workflow: string;
  readonly detail: WorkflowRunDetail | null;
  readonly onOpenThread?: ((thread: WorkflowThreadTarget) => void) | undefined;
  readonly openRun: (step?: WorkflowStep) => void;
}) {
  const inline = !onOpenThread;
  const gt = useGT();
  const run = detail?.run;
  const definition = snapshot.workflows.find(
    (item) => item.name === workflow && (!run || item.version === run.version),
  );
  const graph = definition?.graph;
  const source = graph?.triggeredBy;
  const scheduler = source ? snapshot.workflows.find((item) => item.name === source) : definition;
  const nextAt = snapshot.scheduled
    ?.filter((slot) => slot.workflow === scheduler?.name)
    .map((slot) => slot.nextAt)
    .sort()[0];
  const last = snapshot.runs.find(
    (item) => item.workflow === scheduler?.name && item.version === scheduler.version,
  );
  const nodes = workflowGraphNodes(definition, detail);
  const ids = new Map(graph?.nodes.map(({ id }, index) => [id, index]));
  const [picked, setPicked] = useState<string | null>(null);
  const pickedIndex = nodes.findIndex((item) => item.id === picked);
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const active = nodes.findIndex((node) => node.current);
  const selected =
    pickedIndex >= 0
      ? pickedIndex
      : active < 0
        ? Math.max(
            0,
            nodes.findLastIndex((node) => node.history.length > 0),
          )
        : active;
  const node = nodes[selected];
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the selected step visible in the graph scrollport as execution advances.
  useLayoutEffect(() => {
    const button = buttons.current.get(selected);
    const list = button?.closest("ol");
    if (!list || !button) return;
    const { top, bottom } = button.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (top < bounds.top || bottom > bounds.bottom)
      list.scrollTop += top - bounds.top - list.clientHeight / 3;
  }, [buttons, selected]);
  const jump = (index: number) => {
    setPicked(nodes[index]?.id ?? null);
    const button = buttons.current.get(index);
    button?.focus({ preventScroll: true });
  };
  return (
    <section
      aria-label={gt`Workflow graph`}
      className="@container/graph flex min-w-0 flex-col gap-3 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <strong className="min-w-0 break-all text-sm">{workflow}</strong>
        {run && <span className="rounded-md bg-muted px-2 py-1">{run.status}</span>}
        <span className="text-muted-foreground">
          {graph ? gt`Definition` : gt`Recorded steps only`}
        </span>
        {inline && run && (
          <Button size="sm" variant="outline" className="ms-auto" onClick={() => openRun()}>
            <T>Open run</T>
          </Button>
        )}
      </div>
      {inline && run && (
        <div className="break-words text-muted-foreground">
          {run.title} · {new Date(run.startedAt).toLocaleString()}
        </div>
      )}
      {source || scheduler?.triggers.length ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border px-3 py-2">
          <ClockIcon className="size-3.5" />
          {source && <b className="break-all">{source}</b>}
          <span className="break-words">{scheduler?.triggers.join(" · ")}</span>
          {nextAt && (
            <span>
              <T>
                Next scheduled run <Var>{new Date(nextAt).toLocaleString()}</Var>
              </T>
            </span>
          )}
          {last && (
            <span className="text-muted-foreground">
              <T>
                Last run <Var>{new Date(last.startedAt).toLocaleString()}</Var>
              </T>
            </span>
          )}
        </div>
      ) : null}
      {active >= 0 && (
        <button
          type="button"
          className="flex items-center gap-2 self-start text-info-foreground hover:underline"
          onClick={() => {
            jump(active);
            setPicked(null);
          }}
        >
          <CornerDownRightIcon className="size-4" />
          <T>
            Current:{" "}
            <Var>
              {nodes
                .filter((item) => item.current)
                .map((item) => item.label)
                .join(", ")}
            </Var>
          </T>
        </button>
      )}
      {!node ? (
        <p className="text-muted-foreground">
          <T>No recorded steps yet.</T>
        </p>
      ) : (
        <div className="grid min-w-0 grid-cols-1 items-start gap-3 @xl/graph:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
          <ol className="relative max-h-72 overflow-y-auto overscroll-contain px-1 py-2 @xl/graph:max-h-[32rem]">
            {nodes.map((item, index) => {
              const status = item.history.at(-1)?.status;
              const Icon = item.current
                ? ClockIcon
                : status === "failed"
                  ? XIcon
                  : status === "completed"
                    ? CheckIcon
                    : null;
              return (
                <li key={item.id} className={cn("relative h-20", graph && "mx-7")}>
                  {item.next?.map((edge, position) => {
                    const dest = ids.get(edge.to);
                    const key = JSON.stringify([edge.to, edge.label]);
                    if (dest === undefined) return null;
                    const color =
                      index === selected ? "text-info-foreground z-10" : "text-muted-foreground/50";
                    if (dest === index + 1)
                      return (
                        <ArrowDownIcon
                          key={key}
                          aria-hidden
                          className={cn("absolute left-1/2 top-14 size-6 -translate-x-1/2", color)}
                        />
                      );
                    const back = dest <= index;
                    return (
                      <span
                        key={key}
                        aria-hidden
                        className={cn(
                          "pointer-events-none absolute border-current",
                          color,
                          back
                            ? "right-full rounded-l-lg border-y border-l"
                            : "left-full rounded-r-lg border-y border-r",
                        )}
                        style={{
                          width: `${0.75 + ((index + position) % 3) * 0.35}rem`,
                          top: `${1.75 + Math.min(0, dest - index) * 5}rem`,
                          height: `${Math.abs(dest - index) * 5 + 0.65}rem`,
                        }}
                      >
                        <ArrowRightIcon
                          className={cn(
                            "absolute size-3.5",
                            back ? "-right-1 -top-2" : "-left-1 -bottom-2 rotate-180",
                          )}
                        />
                      </span>
                    );
                  })}
                  <button
                    type="button"
                    ref={(button) => {
                      if (button) buttons.current.set(index, button);
                      else buttons.current.delete(index);
                    }}
                    onClick={() => setPicked(item.id)}
                    aria-pressed={selected === index}
                    aria-current={item.current ? "step" : undefined}
                    className={cn(
                      "flex h-14 w-full items-center gap-2 rounded-xl border border-border px-3 text-left hover:bg-muted",
                      !status && "border-dashed",
                      item.current && "border-info bg-info/10",
                      selected === index &&
                        "ring-2 ring-foreground/60 ring-offset-2 ring-offset-background",
                    )}
                  >
                    <span className="font-mono text-muted-foreground">{index + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.label}</span>
                      <span
                        className={cn(
                          "block truncate text-muted-foreground",
                          item.current && "text-info-foreground",
                          status === "failed" && "text-destructive",
                        )}
                      >
                        {item.current
                          ? gt`Current`
                          : status === "running"
                            ? gt`Ended`
                            : (status ?? (item.step ? gt`Not run` : gt`Route`))}
                        {item.history.length > 1 && (
                          <> · {gt`Visits: ${{ count: item.history.length }}`}</>
                        )}
                        {item.next && item.next.length > 1 && (
                          <> · {gt`Paths: ${{ count: item.next.length }}`}</>
                        )}
                      </span>
                    </span>
                    {Icon && <Icon className="size-4 shrink-0" />}
                  </button>
                </li>
              );
            })}
          </ol>
          <NodeInspector
            key={node.id}
            node={node}
            ids={ids}
            nodes={nodes}
            jump={jump}
            openRun={(step) => {
              if (onOpenThread && step?.threadId) {
                onOpenThread({ threadId: step.threadId, environmentId: step.environmentId });
              } else openRun(step);
            }}
          />
        </div>
      )}
    </section>
  );
}

function NodeInspector({
  node,
  ids,
  nodes,
  jump,
  openRun,
}: {
  readonly node: GraphNode;
  readonly ids: ReadonlyMap<string, number>;
  readonly nodes: readonly GraphNode[];
  readonly jump: (index: number) => void;
  readonly openRun: (step?: WorkflowStep) => void;
}) {
  const gt = useGT();
  const [visit, setVisit] = useState("");
  const step = node.history.find((item) => item.name === visit) ?? node.history.at(-1);
  return (
    <div className="min-w-0 space-y-3 rounded-xl border border-border p-3 [overflow-wrap:anywhere]">
      <h4 className="text-sm font-medium">{node.label}</h4>
      {node.next?.map((edge) => {
        const dest = ids.get(edge.to);
        if (dest === undefined) return null;
        const Icon = dest <= nodes.indexOf(node) ? RefreshCcwIcon : ArrowRightIcon;
        return (
          <button
            key={JSON.stringify([edge.to, edge.label])}
            type="button"
            className="flex w-full items-center gap-2 rounded-md bg-muted p-2 text-left hover:underline"
            onClick={() => jump(dest)}
          >
            <Icon className="size-3 shrink-0" />
            <span>
              {edge.label && <span className="block text-muted-foreground">{edge.label}</span>}
              {dest + 1}. {nodes[dest]?.label}
            </span>
          </button>
        );
      })}
      {node.history.length > 1 && (
        <select
          aria-label={gt`Step visit`}
          className="w-full rounded-md border border-border bg-background p-1"
          value={visit}
          onChange={(event) => setVisit(event.target.value)}
        >
          <option value="">
            <T>Latest visit</T>
          </option>
          {node.history.map((item) => (
            <option key={item.name} value={item.name}>
              {item.name} · {item.status}
            </option>
          ))}
        </select>
      )}
      {step ? (
        <>
          <div>
            <code>{step.name}</code>
            <p className="mt-1 text-muted-foreground">
              {step.kind} · {step.status} ·{" "}
              <T>
                Attempts: <Var>{step.attempts}</Var>
              </T>
            </p>
            <time>{new Date(step.startedAt).toLocaleString()}</time>
          </div>
          {step.threadId && (
            <Button size="sm" variant="outline" onClick={() => openRun(step)}>
              <T>Open agent thread</T>
            </Button>
          )}
          {step.detail && (
            <p className={step.status === "failed" ? "text-destructive" : undefined}>
              {step.detail}
            </p>
          )}
          {step.said && <p>{step.said}</p>}
          {step.result !== null && (
            <details>
              <summary className="cursor-pointer font-medium">
                <T>Output</T>
              </summary>
              <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2">
                {JSON.stringify(step.result, null, 2)}
              </pre>
            </details>
          )}
        </>
      ) : node.step ? (
        <p className="text-muted-foreground">
          <T>
            No execution recorded for{" "}
            <code>
              <Var>{node.step}</Var>
            </code>
            .
          </T>
        </p>
      ) : null}
    </div>
  );
}
