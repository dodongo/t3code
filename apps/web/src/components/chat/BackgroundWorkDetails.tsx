import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";

import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  codemodeExecutionId,
  codemodeScript,
  codemodeScriptPreview,
  codemodeTaskId,
  codemodeTaskLabel,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react";

import { useId, useState, type ComponentProps, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { useChildThreadInputs, useQuietThreadShell } from "../../state/entities";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";
import { BackgroundWorkStatus } from "./AgentElapsed";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";

import { ShellCommandBlock } from "./ShellCommandBlock";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { useThreadNowDisclosure } from "./ThreadNow";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { SubagentTurnItemLink } from "./V2LifecycleRow";
import { WatchedPullRequests } from "./WatchedPullRequests";
import { turnItemDetailRevision } from "@t3tools/client-runtime/work-log/item-detail";
import { useTurnItemDetail } from "../../state/queries";

interface BackgroundWorkCommonProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  /** The single task's text as the line shows it; without it, Details is always offered. */
  readonly lineLabel: string | undefined;
}

export interface BackgroundWorkDetailsProps extends BackgroundWorkCommonProps {
  readonly renderTaskAction?:
    | ((task: OrchestrationV2PendingBackgroundTask) => ReactNode)
    | undefined;
  readonly onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}

export function backgroundWorkTurnItem(
  task: OrchestrationV2PendingBackgroundTask,
  items: ThreadStructure["turnItems"],
) {
  const key = task.nativeItemId ?? task.taskId;
  return items.findLast(
    (item) =>
      (task.runId === undefined || item.runId === task.runId) &&
      (task.itemId !== undefined
        ? item.id === task.itemId
        : item.id === key ||
          item.nativeItemRef?.nativeId === key ||
          (task.kind === "background_task" &&
            !task.nativeItemId &&
            task.taskId.startsWith("codemode-") &&
            codemodeTaskId(item) === task.taskId) ||
          (task.kind === "subagent" &&
            item.type === "subagent" &&
            item.subagentId === task.taskId)),
  );
}

function buildBackgroundSections(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  turnItems: ThreadStructure["turnItems"],
  streamsOutput: boolean,
  lineLabel: string | undefined,
  gt: ReturnType<typeof useGT>,
) {
  const kindLabel = (kind: string) => {
    switch (kind) {
      case "subagent":
        return gt({ context: "kind of background work" })`subagent`;
      case "command":
        return gt({ context: "kind of background work" })`command`;
      case "monitor":
        return gt({ context: "kind of background work" })`monitor`;
      case "background_task":
        return gt({ context: "kind of background work" })`background task`;
      default:
        return kind.replaceAll("_", " ");
    }
  };
  return tasks
    .filter((task) => !isPullRequestWatchTask(task))
    .map((task) => {
      const item = backgroundWorkTurnItem(task, turnItems);
      const command = task.command ?? (item?.type === "command_execution" ? item.input : undefined);
      const description = task.description?.trim();
      const describedApart = !!description && description !== command?.trim();
      const executionId =
        task.kind === "background_task"
          ? codemodeExecutionId(task.taskId, task.itemId ?? item?.id)
          : undefined;
      const script =
        item?.type === "dynamic_tool" && (codemodeScript(item) || codemodeScriptPreview(item))
          ? { itemId: item.id, item }
          : !item && task.itemId && executionId
            ? { itemId: task.itemId, item: undefined }
            : undefined;
      const title =
        executionId &&
        (script || (!task.nativeItemId && !item && !command && description === "Codemode script"))
          ? codemodeTaskLabel(executionId)
          : script
            ? script.item?.title?.trim() || "Codemode"
            : describedApart
              ? description
              : command
                ? gt({ context: "title of a background shell command" })`Command`
                : kindLabel(task.kind);
      const outputItemId =
        streamsOutput && item?.type === "command_execution" && item.status === "running"
          ? item.id
          : undefined;
      const agent = task.kind === "subagent" && item?.type === "subagent" ? item : undefined;
      const childThreadId =
        task.kind === "subagent" ? (task.childThreadId ?? agent?.childThreadId) : undefined;
      const addsToLine =
        (describedApart && description !== lineLabel) ||
        (!!command && command.trim() !== lineLabel) ||
        !!childThreadId ||
        !!agent ||
        !!script;
      return {
        task,
        item,
        command,
        script,
        commandAsTitle: !!command && !describedApart && !script,
        title,
        outputItemId,
        childThreadId,
        agent,
        addsToLine,
      };
    });
}

function BackgroundScript({
  environmentId,
  threadId,
  itemId,
  item,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  itemId: TurnItemId;
  item: Extract<ThreadStructure["turnItems"][number], { type: "dynamic_tool" }> | undefined;
}) {
  const inline = item && codemodeScript(item);
  const detail = useTurnItemDetail(
    inline
      ? null
      : { environmentId, threadId, itemId, revision: item ? turnItemDetailRevision(item) : itemId },
  );
  const fetched = detail.data?.item;
  const code = inline ?? (fetched?.id === itemId ? codemodeScript(fetched) : undefined);
  return code ? (
    <pre className="max-h-80 overflow-auto rounded-md border border-border bg-muted/20 p-3 font-mono text-xs whitespace-pre-wrap break-words">
      {code}
    </pre>
  ) : detail.isPending ? (
    <T>Loading script…</T>
  ) : (
    <T>Script unavailable.</T>
  );
}

function BackgroundWorkBranchRow({
  isLast,
  children,
}: {
  readonly isLast: boolean;
  readonly children: React.ReactNode;
}) {
  return (
    <div className="relative ps-6">
      {/* One opacity group so the spine and rounded branch never double-darken where they meet. */}
      <span
        aria-hidden
        className="pointer-events-none absolute start-2.5 -top-px bottom-0 w-3 text-muted-foreground opacity-45"
      >
        {isLast ? null : <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span className="absolute start-0 top-0 h-[calc(50%+1px)] w-full rounded-es-md border-s border-b border-current" />
      </span>
      {children}
    </div>
  );
}

function PendingSubagentRow({
  environmentId,
  childThreadId,
  title,
  action,
  onOpenThread,
}: {
  environmentId: EnvironmentId;
  childThreadId: ThreadId | null | undefined;
  title: string;
  action: React.ReactNode;
  onOpenThread: ComponentProps<typeof SubagentTurnItemLink>["onOpenThread"];
}) {
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const child = useQuietThreadShell(
    childThreadId ? scopeThreadRef(environmentId, childThreadId) : null,
  )?.source;
  const status = child?.activityRunStatus ?? child?.status ?? null;
  const displayTitle = formatSubagentDisplayTitle(title);
  return (
    <ThreadDetailsControl
      part="backgroundAgent"
      {...(childThreadId
        ? trigger((intent) => {
            onOpenThread(childThreadId, undefined, intent);
          })
        : { render: <div /> })}
    >
      <span
        dir={textDirection(displayTitle)}
        className="min-w-0 flex-1 truncate text-left text-xs font-normal text-muted-foreground transition-colors group-hover/subagent:text-foreground"
      >
        {displayTitle}
      </span>
      {action ?? (
        <span className="shrink-0 text-xs font-normal text-muted-foreground/70">
          {threadRelationshipStatusLabel(status, m)}
        </span>
      )}
    </ThreadDetailsControl>
  );
}

export function BackgroundWorkDetailsTrigger(props: BackgroundWorkCommonProps) {
  const gt = useGT();
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const [only] = props.tasks.length === 1 ? sections : [];
  const [outputSeenFor, setOutputSeenFor] = useState<TurnItemId | null>(null);
  // Only the output says whether a running command has printed anything, so watch it until the
  // first text arrives, then stop. A silent command sends nothing after the first frame.
  const probedItemId =
    !open && only && !only.addsToLine && only.outputItemId !== outputSeenFor
      ? only.outputItemId
      : undefined;
  const probe = useEnvironmentQuery<CommandOutputView, unknown>(
    only && probedItemId
      ? orchestrationEnvironment.v2.commandOutput({
          environmentId: props.environmentId,
          input: {
            threadId: only.task.sourceThreadId ?? only.item?.threadId ?? props.threadId,
            itemId: probedItemId,
          },
        })
      : null,
  );
  if (probedItemId && probe.data && probe.data.output.text.length > 0) {
    setOutputSeenFor(probedItemId);
  }
  const repeatsLine =
    !!only && !only.addsToLine && (!only.outputItemId || only.outputItemId !== outputSeenFor);
  return (
    <InlineButton
      aria-expanded={open}
      aria-controls={panelId}
      // Expanding details that only repeat the line is noise, unless the line is cut off or already open.
      className={!open && repeatsLine ? "hidden in-data-text-cut-off:inline-flex" : undefined}
      onClick={() => setOpen(!open)}
    >
      {open ? <T>Hide</T> : <T>Details</T>}
    </InlineButton>
  );
}

function BackgroundWorkDetailsContent(
  props: BackgroundWorkDetailsProps & { readonly panelId: string },
) {
  const gt = useGT();
  const subagentsId = useId();
  const streamsOutput = useCommandOutputStreaming(props.environmentId);
  const parentRef = scopeThreadRef(props.environmentId, props.threadId);
  const requests = useChildThreadInputs(parentRef);
  const watches = props.tasks.filter(isPullRequestWatchTask);
  const sections = buildBackgroundSections(
    props.tasks,
    props.turnItems,
    streamsOutput,
    props.lineLabel,
    gt,
  );
  const agents = sections
    .filter((row) => row.task.kind === "subagent")
    .map((row) => {
      const remote = row.agent?.remoteChild;
      const request = requests.find(
        (child) =>
          child.environmentId === (remote?.environmentId ?? props.environmentId) &&
          child.id === (remote?.threadId ?? row.childThreadId),
      );
      const action = request ? (
        <span className="text-info-foreground group-hover/subagent:underline underline-offset-2">
          {request.hasPendingApprovals ? <T>Open approval</T> : <T>Open question</T>}
        </span>
      ) : null;
      return { ...row, action };
    })
    .sort((a, b) => Number(!!b.action) - Number(!!a.action));
  const other = sections.filter((row) => row.task.kind !== "subagent");
  const showSubagentsHeading = other.length > 0 || watches.length > 0;
  return (
    <div
      id={props.panelId}
      role="region"
      aria-label={gt`Background work`}
      className="grid grid-rows-[1fr] opacity-100 transition-[grid-template-rows,opacity] duration-200 ease-out starting:grid-rows-[0fr] starting:opacity-0 motion-reduce:transition-none"
    >
      <div className="min-h-0 overflow-hidden">
        <div className="relative mb-1.5 max-h-96 overflow-y-auto pe-0.5 [&>section:not(:first-child)]:pt-1">
          {agents.length > 0 ? (
            <section aria-labelledby={subagentsId}>
              <h3
                id={subagentsId}
                className={cn(
                  "flex min-h-5 items-center ps-6 text-xs font-medium text-muted-foreground/75",
                  !showSubagentsHeading && "sr-only",
                )}
              >
                {gt`Subagents`}
              </h3>
              {agents.map(({ task, agent, title, childThreadId, action }, index) => {
                const isLast =
                  index === agents.length - 1 && other.length === 0 && watches.length === 0;
                const row = !agent ? (
                  <PendingSubagentRow
                    environmentId={props.environmentId}
                    childThreadId={childThreadId}
                    title={title}
                    action={action}
                    onOpenThread={props.onOpenThread}
                  />
                ) : (
                  <SubagentTurnItemLink
                    parentRef={parentRef}
                    item={agent}
                    onOpenThread={props.onOpenThread}
                    background={{
                      action,
                      fallbackTitle: title,
                      childThreadId,
                    }}
                  />
                );
                const taskAction = props.renderTaskAction?.(task);
                return (
                  <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                    {taskAction == null ? (
                      row
                    ) : (
                      <div className="flex items-center gap-px pe-1.5 text-xs">
                        <div className="min-w-0 flex-1">{row}</div>
                        {taskAction}
                      </div>
                    )}
                  </BackgroundWorkBranchRow>
                );
              })}
            </section>
          ) : null}
          {other.length > 0 ? (
            <section
              aria-label={
                other.every((row) => row.task.kind === "command") ? gt`Commands` : gt`Tasks`
              }
            >
              {other.map(
                ({ task, title, command, script, commandAsTitle, outputItemId, item }, index) => {
                  const isLast = index === other.length - 1 && watches.length === 0;
                  const taskStart = task.kind === "background_task" ? task.startedAt : undefined;
                  const startedAt =
                    taskStart ?? (item?.startedAt ? DateTime.formatIso(item.startedAt) : null);
                  const waiting =
                    task.needsUserAction ||
                    item?.status === "waiting" ||
                    (!taskStart && backgroundWorkHoldsCompletion([task]));
                  const status = (
                    <BackgroundWorkStatus
                      environmentId={props.environmentId}
                      label={
                        waiting
                          ? gt({ context: "status of background work" })`Waiting`
                          : gt({ context: "status of background work" })`Running`
                      }
                      timing={
                        startedAt
                          ? {
                              status: waiting
                                ? "waiting"
                                : taskStart
                                  ? "running"
                                  : (item?.status ?? "running"),
                              startedAt,
                              completedAt: null,
                            }
                          : null
                      }
                    />
                  );
                  const taskAction = props.renderTaskAction?.(task);
                  return (
                    <BackgroundWorkBranchRow key={task.taskId} isLast={isLast}>
                      <div className="space-y-1 px-1.5 text-xs">
                        {!commandAsTitle ? (
                          <div className="flex min-h-5.5 items-center gap-2 pointer-coarse:min-h-8">
                            <span className="text-muted-foreground wrap-anywhere">{title}</span>
                            {status}
                            {taskAction}
                          </div>
                        ) : null}
                        {script ? (
                          <BackgroundScript
                            environmentId={props.environmentId}
                            threadId={
                              task.sourceThreadId ?? script.item?.threadId ?? props.threadId
                            }
                            itemId={script.itemId}
                            item={script.item}
                          />
                        ) : null}
                        {command || outputItemId ? (
                          <ShellCommandBlock
                            command={command && commandDisplayText(command)}
                            status={
                              commandAsTitle ? (
                                <>
                                  {status}
                                  {taskAction}
                                </>
                              ) : null
                            }
                          >
                            {outputItemId ? (
                              <CommandOutputPanel
                                environmentId={props.environmentId}
                                threadId={task.sourceThreadId ?? item?.threadId ?? props.threadId}
                                itemId={outputItemId}
                                resizable={props.tasks.length > 1 ? "compact" : "full"}
                              />
                            ) : null}
                          </ShellCommandBlock>
                        ) : null}
                      </div>
                    </BackgroundWorkBranchRow>
                  );
                },
              )}
            </section>
          ) : null}
          {watches.length > 0 ? (
            <div className="ps-6">
              <WatchedPullRequests threadRef={parentRef} tasks={watches} />
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function BackgroundWorkDetailsPanel(props: BackgroundWorkDetailsProps) {
  const { open, panelId } = useThreadNowDisclosure();
  if (!open) return null;
  return <BackgroundWorkDetailsContent {...props} panelId={panelId} />;
}
