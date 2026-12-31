import type {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import {
  ArrowRightIcon,
  CheckIcon,
  ClockIcon,
  CornerDownRightIcon,
  Maximize2Icon,
  RefreshCcwIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState, useRef, useId } from "react";
import { flushSync } from "react-dom";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { graphLayout } from "./graphLayout";
import { observeResize } from "~/lib/observeResize";
import type { WorkflowThreadTarget } from "~/components/workflows/WorkflowRunFeed";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/cn";
import { type GraphNode, workflowGraphNodes } from "./graph";

const colors = { taken: "#299e9b", unused: "#808690" };
function revealSelection(item: HTMLLIElement | null) {
  const list = item?.parentElement;
  if (!item || !list) return;
  return observeResize(list, () => {
    if (list.scrollHeight <= list.clientHeight) return;
    const { top, bottom } = item.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (top < bounds.top || bottom > bounds.bottom)
      list.scrollTop += top - bounds.top - list.clientHeight / 3;
  });
}

function centerDetails(dialog: HTMLDialogElement | null) {
  const graph = dialog?.parentElement;
  if (!dialog || !graph) return;
  const position = () => {
    const bounds = graph.getBoundingClientRect();
    const header = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
    let top = Math.max(header, bounds.top);
    let bottom = Math.min(window.innerHeight, bounds.bottom);
    for (let parent = graph.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowY !== "visible") {
        const rect = parent.getBoundingClientRect();
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
      if (style.position === "fixed") break;
    }
    if (bottom <= top) return;
    dialog.style.top = `${top - bounds.top}px`;
    dialog.style.bottom = `${bounds.bottom - bottom}px`;
    dialog.style.maxHeight = `${Math.max(0, bottom - top - 24)}px`;
  };
  position();
  const containers = [graph];
  for (let parent = graph.parentElement; parent; parent = parent.parentElement) {
    if (parent === graph.parentElement || getComputedStyle(parent).overflowY !== "visible")
      containers.push(parent);
  }
  const stop = observeResize(containers, position);
  const scroll = (event: Event) => {
    if (
      event.target === document ||
      (event.target instanceof Element && event.target.contains(graph))
    )
      position();
  };
  window.addEventListener("resize", position);
  window.addEventListener("scroll", scroll, true);
  return () => {
    stop();
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", scroll, true);
  };
}

function focusClose(button: HTMLButtonElement | null) {
  button?.focus({ preventScroll: true });
}

export function WorkflowGraph({
  snapshot,
  workflow,
  detail,
  onOpenThread,
  openRun,
  onExpand,
  standalone,
}: {
  readonly standalone?: boolean;
  readonly snapshot: WorkflowRunsSnapshot;
  readonly workflow: string;
  readonly detail: WorkflowRunDetail | null;
  readonly onOpenThread?: ((thread: WorkflowThreadTarget) => void) | undefined;
  readonly onExpand?: (() => void) | undefined;
  readonly openRun?: ((step?: WorkflowStep) => void) | undefined;
}) {
  const inline = standalone || !onOpenThread;
  const gt = useGT();
  const ai = gt`AI model`;
  const deterministic = gt`Deterministic`;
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
  const [picked, setPicked] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(0);
  const marker = useId();
  const pickedIndex = nodes.findIndex((item) => item.id === picked);
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const active = nodes.findIndex((node) => node.current);
  const lastStep = detail?.steps.at(-1);
  const selected =
    pickedIndex >= 0
      ? pickedIndex
      : active >= 0
        ? active
        : Math.max(0, lastStep ? nodes.findIndex((item) => item.history.includes(lastStep)) : 0);
  const node = nodes[selected];
  const wide = width >= 720;
  const canvasWidth = Math.max(1, width);
  const { boxes, card, height, links, canvasHeight } = graphLayout(nodes, canvasWidth);
  const measure = (section: HTMLElement | null) => {
    if (!section) return;
    setWidth(section.clientWidth);
    let frame = 0;
    const stop = observeResize(section, () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setWidth(section.clientWidth));
    });
    return () => {
      cancelAnimationFrame(frame);
      stop();
    };
  };
  const jump = (index: number) => {
    setPicked(nodes[index]?.id ?? null);
    setOpen(true);
  };
  const inspect = open && pickedIndex >= 0;
  const close = () => {
    flushSync(() => setOpen(false));
    buttons.current.get(selected)?.focus({ preventScroll: true });
  };

  return (
    <section
      ref={measure}
      aria-label={gt`Workflow graph`}
      className={cn(
        "relative isolate flex min-w-0 flex-col gap-3 text-xs",
        inspect && "min-h-[min(28rem,70dvh)]",
      )}
    >
      <div inert={inspect} className="flex items-center gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <strong className="min-w-0 break-all text-sm">{workflow}</strong>
          {run && <span className="rounded-md bg-muted px-2 py-1">{run.status}</span>}
          <span className="text-muted-foreground">
            {graph ? gt`Definition` : gt`Recorded steps only`}
          </span>
        </div>
        {onExpand && (
          <button
            type="button"
            aria-label={gt`Expand diagram`}
            className="-my-1.5 -me-1.5 ms-auto grid size-11 shrink-0 place-items-center self-start rounded-lg text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-info"
            onClick={onExpand}
          >
            <Maximize2Icon className="size-8 rounded-lg bg-muted p-2" />
          </button>
        )}
        {inline && run && openRun && (
          <Button size="sm" variant="outline" className="ms-auto" onClick={() => openRun()}>
            <T>Open run</T>
          </Button>
        )}
      </div>
      {inline && run && (
        <div inert={inspect} className="break-words text-muted-foreground">
          {run.title} · {new Date(run.startedAt).toLocaleString()}
        </div>
      )}
      {source || scheduler?.triggers.length ? (
        <div
          inert={inspect}
          className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border px-3 py-2"
        >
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
      <div
        inert={inspect}
        className="flex flex-wrap items-center gap-x-4 gap-y-2 text-muted-foreground"
      >
        <span className="flex items-center gap-1.5">
          <SparklesIcon className="size-3.5 text-purple-500" />
          {ai}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-3 rounded-sm border border-slate-500/60 bg-slate-500/25" />
          {deterministic}
        </span>
        {graph && run && (
          <>
            <span className="flex items-center gap-1.5">
              <span className="w-5 border-t-2" style={{ borderColor: colors.taken }} />
              <T>Paths taken</T>
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-5 border-t border-dashed border-current" />
              <T>Not recorded</T>
            </span>
          </>
        )}
        {active >= 0 && (
          <button
            type="button"
            className="ms-auto flex items-center gap-2 rounded-md border border-border px-2 py-1.5 text-info-foreground hover:bg-muted"
            onClick={() => {
              setPicked(null);
              setOpen(false);
              const button = buttons.current.get(active);
              button?.focus({ preventScroll: true });
              button?.scrollIntoView({ block: "nearest" });
            }}
          >
            <CornerDownRightIcon className="size-4 shrink-0" />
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
      </div>
      {!node ? (
        <p className="text-muted-foreground">
          <T>No recorded steps yet.</T>
        </p>
      ) : (
        <>
          <ol
            inert={inspect}
            className={cn(
              "relative min-w-0 shrink-0 rounded-xl [background-image:radial-gradient(color-mix(in_srgb,currentColor_10%,transparent)_1px,transparent_1px)] [background-size:18px_18px]",
              (wide || !standalone) &&
                "max-h-[32rem] overflow-y-auto overscroll-contain [scrollbar-width:none]",
            )}
            style={{ height: canvasHeight }}
          >
            {nodes.map((item, index) => {
              const box = boxes.get(index)!;
              const status = item.history.at(-1)?.status;
              const Icon = item.current
                ? ClockIcon
                : status === "failed"
                  ? XIcon
                  : status === "completed"
                    ? CheckIcon
                    : null;
              return (
                <li
                  key={item.id}
                  ref={index === selected ? revealSelection : undefined}
                  style={{ position: "absolute", left: box.x, top: box.y, width: card, height }}
                >
                  {index === 0 && (
                    <>
                      <svg
                        aria-hidden="true"
                        className="pointer-events-none absolute overflow-visible"
                        style={{
                          left: -box.x,
                          top: -box.y,
                          width: canvasWidth,
                          height: canvasHeight,
                        }}
                      >
                        <defs>
                          {Object.entries(colors).map(([key, color]) => (
                            <marker
                              key={key}
                              id={`${marker}-${key}`}
                              viewBox="0 0 10 10"
                              markerWidth="9"
                              markerHeight="9"
                              refX="9"
                              refY="5"
                              markerUnits="userSpaceOnUse"
                              orient="auto"
                            >
                              <path d="M0 0L10 5L0 10L2.5 5Z" fill={color} />
                            </marker>
                          ))}
                        </defs>
                        {links.map(({ from, to, d, route }) => (
                          <path
                            key={`${from}-${to}`}
                            d={d}
                            fill="none"
                            stroke={colors[route]}
                            strokeWidth={1.7}
                            strokeDasharray={route === "unused" ? "4 4" : undefined}
                            markerEnd={`url(#${marker}-${route})`}
                          />
                        ))}
                      </svg>
                      {links.map(({ from, to, label, x, y, maxWidth }) => {
                        const text = label || (from === to ? gt`Repeat` : gt`Continue`);
                        return (
                          <span
                            key={`${from}-${to}`}
                            data-edge={`${from}-${to}`}
                            aria-hidden="true"
                            title={text}
                            className="absolute -translate-x-1/2 -translate-y-1/2 rounded bg-background px-0.5 text-center text-[11px] font-medium leading-[13px] text-muted-foreground"
                            style={{
                              left: x - box.x,
                              top: y - box.y,
                              width: "max-content",
                              maxWidth,
                            }}
                          >
                            <span className="line-clamp-2 [overflow-wrap:anywhere]">{text}</span>
                          </span>
                        );
                      })}
                    </>
                  )}
                  <button
                    type="button"
                    ref={(button) => {
                      if (button) buttons.current.set(index, button);
                      else buttons.current.delete(index);
                    }}
                    onClick={() => jump(index)}
                    aria-pressed={selected === index}
                    aria-current={item.current ? "step" : undefined}
                    className={cn(
                      "flex h-full w-full flex-col justify-between gap-1 rounded-xl border p-2 text-left hover:border-foreground/70",
                      item.agent
                        ? "border-purple-500/60 bg-[color-mix(in_srgb,#a855f7_23%,var(--color-background))]"
                        : "border-slate-500/50 bg-[color-mix(in_srgb,#64748b_16%,var(--color-background))]",
                      card >= 180 && "p-3",
                      !status && "border-dashed",
                      item.current && "border-2 border-info hover:border-info",
                      selected === index &&
                        !item.current &&
                        "inset-ring-2 inset-ring-foreground/65",
                    )}
                  >
                    <span
                      className={cn(
                        "flex w-full items-start gap-1.5 font-semibold leading-tight",
                        card < 145 && "flex-col gap-1",
                      )}
                    >
                      <span
                        className={cn(
                          "grid size-5 shrink-0 place-items-center rounded-md bg-foreground/10",
                          item.current && "bg-info/30",
                        )}
                      >
                        {index + 1}
                      </span>
                      <span
                        className={cn(
                          "line-clamp-3 [overflow-wrap:anywhere]",
                          card < 145 && "line-clamp-4 text-[11px]",
                        )}
                      >
                        {item.label}
                      </span>
                    </span>
                    <span className="flex w-full items-center gap-1 text-2xs text-muted-foreground">
                      <span className="sr-only">{item.agent ? ai : deterministic}</span>
                      {item.agent && (
                        <SparklesIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-purple-500"
                        />
                      )}
                      {Icon && (
                        <Icon
                          className={cn(
                            "size-3.5 shrink-0",
                            item.current
                              ? "text-info-foreground"
                              : status === "failed"
                                ? "text-destructive"
                                : "text-success",
                          )}
                        />
                      )}
                      <span
                        className={cn(
                          "truncate",
                          item.current && "font-semibold text-info-foreground",
                          status === "failed" && "text-destructive",
                        )}
                      >
                        {item.current
                          ? gt`Current`
                          : status === "running"
                            ? gt`Ended`
                            : status === "failed"
                              ? gt`Failed`
                              : item.history.length > 1
                                ? gt`${{ count: item.history.length }} visits`
                                : item.history.length === 1
                                  ? gt`1 visit`
                                  : item.step
                                    ? gt`Not run`
                                    : gt`Route`}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
          {inspect && (
            <>
              <button
                type="button"
                aria-hidden="true"
                tabIndex={-1}
                onClick={close}
                className="absolute inset-0 rounded-xl bg-black/50"
              />
              <dialog
                key={node.id}
                open
                ref={centerDetails}
                aria-label={gt`Selected step`}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.preventDefault();
                  event.stopPropagation();
                  close();
                }}
                className="absolute inset-x-0 m-auto h-fit w-[calc(100%-1.5rem)] max-w-md overflow-y-auto scroll-pt-11 overscroll-contain rounded-2xl border border-border bg-background px-4 pb-4 text-foreground shadow-lg"
              >
                <NodeInspector
                  node={node}
                  nodes={nodes}
                  jump={jump}
                  close={close}
                  openThread={
                    onOpenThread || openRun
                      ? (step) => {
                          setOpen(false);
                          if (onOpenThread && step.threadId)
                            onOpenThread({
                              threadId: step.threadId,
                              environmentId: step.environmentId,
                            });
                          else openRun?.(step);
                        }
                      : undefined
                  }
                />
              </dialog>
            </>
          )}
        </>
      )}
    </section>
  );
}
function NodeInspector({
  node,
  nodes,
  jump,
  close,
  openThread,
}: {
  readonly node: GraphNode;
  readonly nodes: readonly GraphNode[];
  readonly jump: (index: number) => void;
  readonly close: () => void;
  readonly openThread: ((step: WorkflowStep) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [visit, setVisit] = useState<string | null>(null);
  const step = node.history.find((item) => item.name === visit) ?? node.history.at(-1);
  const index = nodes.indexOf(node);
  return (
    <div className="space-y-3 text-xs [overflow-wrap:anywhere]">
      <div className="sticky top-0 z-10 flex min-h-11 items-center justify-between bg-background text-muted-foreground">
        <T>Selected step</T>
        <button
          type="button"
          ref={focusClose}
          aria-label={gt`Close details`}
          onClick={close}
          className="-m-3 grid size-11 place-items-center rounded-md hover:text-foreground"
        >
          <XIcon className="size-4" />
        </button>
      </div>
      <div className="flex items-start gap-2">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-foreground text-background">
          {index + 1}
        </span>
        <h4 className="text-sm font-semibold">{node.label}</h4>
      </div>
      {step ? (
        <>
          <h5 className="border-t border-border pt-3 font-medium">
            <T>Visits</T>
          </h5>
          <div className="max-h-40 overflow-auto">
            {node.history
              .map((item, i) => {
                const current = item.status === "running";
                const Icon = current ? ClockIcon : item.status === "failed" ? XIcon : CheckIcon;
                return (
                  <button
                    key={item.name}
                    type="button"
                    aria-pressed={item === step}
                    onClick={() => setVisit(item.name)}
                    className="flex w-full items-center gap-2 rounded-md p-2 hover:bg-muted aria-pressed:bg-muted"
                  >
                    <Icon
                      className={cn(
                        "size-3.5 shrink-0",
                        current
                          ? "text-info-foreground"
                          : item.status === "failed"
                            ? "text-destructive"
                            : "text-success",
                      )}
                    />
                    <span>
                      {gt`Pass ${{ pass: node.visits[i] }}`} ·{" "}
                      {current && !node.current ? gt`Ended` : item.status}
                    </span>
                    {item.endedAt && (
                      <span className="ms-auto text-muted-foreground">
                        {formatDuration(Date.parse(item.endedAt) - Date.parse(item.startedAt), m)}
                      </span>
                    )}
                  </button>
                );
              })
              .reverse()}
          </div>
          <div key={step.name} className="space-y-2">
            <code>{step.name}</code>
            <p className="text-muted-foreground">
              {step.kind} ·{" "}
              <T>
                Attempts: <Var>{step.attempts}</Var>
              </T>
            </p>
            <time className="block text-muted-foreground">
              {new Date(step.startedAt).toLocaleString()}
            </time>
            {step.threadId && openThread && (
              <button
                type="button"
                className="py-1 text-info-foreground hover:underline"
                onClick={() => openThread(step)}
              >
                <T>Open agent thread</T>
              </button>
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
          </div>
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
      {node.paths.length > 0 && (
        <>
          <h5 className="border-t border-border pt-3 font-medium">
            <T>Outgoing paths</T>
          </h5>
          {node.paths.map(({ to, label, passes }) => {
            const Icon = to <= index ? RefreshCcwIcon : ArrowRightIcon;
            return (
              <button
                key={JSON.stringify([to, label])}
                type="button"
                className="flex w-full items-center gap-2 rounded-md py-1 text-left hover:bg-muted"
                onClick={() => jump(to)}
              >
                <span className="grid size-6 shrink-0 place-items-center rounded-md bg-muted">
                  {to + 1}
                </span>
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="block font-medium">{nodes[to]?.label}</span>
                  {label && <span className="block text-muted-foreground">{label}</span>}
                  {passes.length > 0 && (
                    <span className="block" style={{ color: colors.taken }}>
                      {passes.length <= 3
                        ? passes.map((pass) => gt`Pass ${{ pass }}`).join(", ")
                        : gt`${{ count: passes.length }} passes · Last: ${{ pass: passes.at(-1) }}`}
                    </span>
                  )}
                </span>
                <Icon className="size-4 shrink-0" />
              </button>
            );
          })}
        </>
      )}
    </div>
  );
}
