import { type ThreadId, RunId, type TurnItemId } from "@t3tools/contracts/baseSchemas";

import {
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";

import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Predicate from "effect/Predicate";
import { resolveT3McpToolId } from "./t3McpToolPresentation.ts";

import * as Hash from "effect/Hash";
import {
  CODEMODE_TASK_ID,
  isCodemodeResultNotification,
  type TimelinePrompt,
} from "./orchestrationV2Timeline.ts";

const BACKGROUND_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Plans and text streams can stay open across tool calls without executing work.
const EXECUTION_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  ...BACKGROUND_TURN_ITEM_TYPES,
  "file_change",
  "file_search",
  "web_search",
  "compaction",
]);

// waiting is completed work awaiting checkpoints. rolled_back passes rollbackEndedBackgroundWork first.
const SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "cancelled",
  "completed",
  "failed",
  "interrupted",
  "rolled_back",
  "waiting",
]);

export type PendingBackgroundWorkTask = OrchestrationV2PendingBackgroundTask;

export function turnItemUpdateCanEndBackgroundWork(
  item: Pick<OrchestrationV2TurnItem, "type" | "status">,
): boolean {
  return BACKGROUND_TURN_ITEM_TYPES.has(item.type) && !isOrchestrationV2WorkActive(item.status);
}

export function deriveBlockedOnThreadWait(input: {
  readonly activeRun: Pick<OrchestrationV2Run, "id" | "status"> | null;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): boolean {
  if (input.activeRun?.status !== "running") return false;
  let hasWait = false;
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun.id ||
      !EXECUTION_TURN_ITEM_TYPES.has(item.type) ||
      (item.status !== "running" && item.status !== "waiting") ||
      // App-owned rows track the child, including the child a blocking delegate is waiting for.
      (item.type === "subagent" && item.origin === "app_owned")
    ) {
      continue;
    }
    if (item.type !== "dynamic_tool") return false;
    const tool = resolveT3McpToolId(item.toolName);
    if (
      tool !== "t3_thread_wait" &&
      !(
        tool === "delegate_task" &&
        Predicate.isObject(item.input) &&
        Reflect.get(item.input, "mode") === "wait"
      )
    ) {
      return false;
    }
    hasWait = true;
  }
  return hasWait;
}

/** A provider instance's background subagent or tool call outlives its run and still calls tools. */
export function hasPendingProviderWork(
  tasks: ReadonlyArray<PendingBackgroundWorkTask> | undefined,
  providerInstanceId: OrchestrationV2ProviderThread["providerInstanceId"] | undefined,
): boolean {
  return (
    tasks?.some(
      (task) =>
        (task.kind === "subagent" || task.kind === "background_task") &&
        task.providerInstanceId !== undefined &&
        task.providerInstanceId === providerInstanceId,
    ) ?? false
  );
}

export function backgroundWorkHoldsCompletion(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "kind" | "awaited" | "detached">>,
): boolean {
  return tasks.some(
    (task) =>
      task.awaited === true ||
      (task.detached !== true && backgroundWorkKindHoldsCompletion(task.kind)),
  );
}

/** The agent waits on work only a person can finish, such as a sign-in link, so the thread asks for input. */
export function backgroundWorkNeedsUserAction(
  tasks: ReadonlyArray<Pick<PendingBackgroundWorkTask, "needsUserAction">>,
): boolean {
  return tasks.some((task) => task.needsUserAction === true);
}

// Commands and monitors are as often a dev server or its watchdog as a wait, so they hold
// only when the agent marks them awaited.
function backgroundWorkKindHoldsCompletion(kind: PendingBackgroundWorkTask["kind"]): boolean {
  switch (kind) {
    case "command":
    case "monitor":
      return false;
    case "subagent":
    case "background_task":
      return true;
  }
}

const PULL_REQUEST_WATCH_TASK_ID = "pull-request-watch:";

export const isPullRequestWatchTask = (task: Pick<PendingBackgroundWorkTask, "taskId">) =>
  task.taskId.startsWith(PULL_REQUEST_WATCH_TASK_ID);

/**
 * A monitor wakes the agent once per line, so a progress wake run's completion waits for the
 * monitor to end. A pull request watch wakes only on news and holds while its checks run.
 */
export function monitorHoldsWakeCompletion(
  thread: Pick<OrchestrationV2ThreadShell, "latestRunBackgroundWake" | "pendingBackgroundTasks">,
): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !isPullRequestWatchTask(task),
    )
  );
}

type PendingBackgroundWorkRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status">;

type PendingBackgroundWorkPullRequest = Pick<
  ThreadPullRequestLink,
  "host" | "repository" | "number" | "url" | "source" | "watch"
> & {
  readonly snapshot: Pick<NonNullable<ThreadPullRequestLink["snapshot"]>, "state"> | null;
};

type PendingBackgroundWorkProviderThread = Pick<
  OrchestrationV2ProviderThread,
  "id" | "pendingBackgroundTasks" | "rollbackKeptBackgroundWork"
> & { readonly providerInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"] };

type PendingBackgroundWorkTurnItem = {
  readonly id: OrchestrationV2TurnItem["id"] | string;
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly title: string | null;
  /** Shell readers join the owner, even when its provider thread belongs to a child app thread. */
  readonly owningProviderInstanceId?: OrchestrationV2ProviderThread["providerInstanceId"];
  readonly runId?: OrchestrationV2Run["id"] | string | null;
  readonly nativeItemRef?: {
    readonly nativeId: string | null;
  } | null;
  readonly input?: unknown;
  readonly toolName?: string | null | undefined;
  readonly output?: unknown;
  readonly outputOmitted?: boolean | undefined;
  readonly monitor?: boolean | undefined;
  readonly prompt?: string | undefined;
  readonly childThreadId?: ThreadId | null;
  readonly remoteChild?: { readonly environmentId: string; readonly threadId: string } | undefined;
  readonly origin?: string;
  readonly subagentId?: string;
};

/** Follow-ups sent to one child thread, here or on a linked environment, are one agent. */
function subagentChildKey(item: PendingBackgroundWorkTurnItem): string | null {
  if (item.childThreadId != null) return item.childThreadId;
  const remote = item.remoteChild;
  return remote === undefined ? null : `${remote.environmentId}:${remote.threadId}`;
}

function isPersistentDynamicToolInput(input: unknown): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  return Reflect.get(input, "persistent") === true;
}

function isCodemodeCall(item: PendingBackgroundWorkTurnItem): boolean {
  return (
    item.type === "dynamic_tool" &&
    /^(?:mcp__codemode(?:__|\.)|codemode[./])?codemode$/u.test(item.toolName ?? "")
  );
}

export function codemodeTaskId(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (!isCodemodeCall(item)) return undefined;
  const output = item.output;
  let taskId: unknown;
  if (item.outputOmitted && Predicate.isObject(output)) {
    taskId = output.codemodeTaskId;
  } else {
    const content = Predicate.isObject(output) && "content" in output ? output.content : output;
    const entry: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
    const block = Predicate.isObject(entry) && entry.type === "content" ? entry.content : entry;
    const text = Predicate.isObject(block) && block.type === "text" ? block.text : content;
    if (typeof text !== "string" || !text.startsWith("Background task ")) return undefined;
    taskId = text.slice("Background task ".length);
  }
  return typeof taskId === "string" && CODEMODE_TASK_ID.test(taskId) ? taskId : undefined;
}

/** Display only. Correlate results by the complete task ID and issuing run. */
export function codemodeOriginId(itemId: string): string {
  return `ex${(Hash.string(itemId) >>> 0).toString(16).padStart(8, "0")}`;
}

export function codemodeExecutionId(
  taskId: string | undefined,
  itemId?: string,
): string | undefined {
  const prefix = CODEMODE_TASK_ID.exec(taskId ?? "")?.[1];
  if (!prefix) return undefined;
  return itemId ? codemodeOriginId(itemId) : `ex${prefix}`;
}

export function codemodeTaskLabel(
  executionId: string,
  status?: string,
  operation?: string,
): string {
  return `Codemode ${executionId}${status ? ` ${status}` : ""}${operation ? `: ${operation}` : ""}`;
}

export function codemodeResultLabel(item: Extract<TimelinePrompt, { type: "notification" }>) {
  if (!isCodemodeResultNotification(item)) return undefined;
  const taskId = item.id.slice(item.id.lastIndexOf("%3A") + 3);
  const fallback = codemodeExecutionId(taskId);
  if (!fallback) return undefined;
  const summary =
    item.summary === `Codemode ${taskId} ${item.outcome}`
      ? codemodeTaskLabel(fallback, item.outcome)
      : item.summary.replace(/^Codemode task /u, "Codemode ");
  const executionId = /^Codemode (ex[0-9a-f]{8}) /u.exec(summary)?.[1];
  if (!executionId) return undefined;
  const label = codemodeTaskLabel(executionId, item.outcome);
  const hasOperation = summary.startsWith(`${label}: `);
  if (summary !== label && !hasOperation) return undefined;
  return { taskId, executionId, hasOperation, summary };
}

export function codemodeOperation(item: PendingBackgroundWorkTurnItem): string | undefined {
  const input = item.input;
  if (!Predicate.isObject(input)) return undefined;
  if (typeof input.toolSummary === "string" && input.toolSummary.trim()) {
    return input.toolSummary.trim().replace(/\s+/gu, " ").slice(0, 80);
  }
  const code = codemodeScript(item);
  const tool = code && /\btools\.(\w+)\s*\(/u.exec(code.slice(0, 2048))?.[1];
  switch (tool) {
    case "bash":
      return "Run command";
    case "read":
      return "Read file";
    case "write":
      return "Write file";
    case "edit":
      return "Edit file";
    case "session_notes":
      return "Update session notes";
    default:
      return tool?.startsWith("mcp__")
        ? tool.split("__").at(-1)?.replaceAll("_", " ").slice(0, 80)
        : undefined;
  }
}

export function codemodeCallLabel(
  item: PendingBackgroundWorkTurnItem,
  outcome?: string,
): string | undefined {
  const nativeId = item.nativeItemRef?.nativeId;
  if (nativeId?.startsWith("dotfiles-background:")) {
    const executionId = codemodeExecutionId(nativeId.slice("dotfiles-background:".length));
    return executionId ? codemodeTaskLabel(executionId) : undefined;
  }
  if (!isCodemodeCall(item)) return undefined;
  const status =
    outcome ??
    (item.status === "completed" && codemodeTaskId(item)
      ? "running in background"
      : isOrchestrationV2WorkActive(item.status) || item.status === "idle"
        ? "started"
        : item.status);
  return codemodeTaskLabel(codemodeOriginId(item.id), status, codemodeOperation(item));
}

type CodemodeLink = { readonly originId: TurnItemId; readonly label: string };

/** Pair only loaded calls and results, independent of page or event arrival order. */
export function codemodeTaskLinks(
  items: Iterable<OrchestrationV2TurnItem>,
): ReadonlyMap<string, readonly CodemodeLink[]> {
  const origins = new Map<string, OrchestrationV2TurnItem>();
  const results: Array<Extract<OrchestrationV2TurnItem, { type: "notification" }>> = [];
  for (const item of items) {
    if (item.type === "dynamic_tool" && item.status === "completed") {
      const taskId = codemodeTaskId(item);
      if (taskId) origins.set(taskId, item);
    } else if (item.type === "notification" && isCodemodeResultNotification(item)) {
      results.push(item);
    }
  }
  const links = new Map<string, readonly CodemodeLink[]>();
  for (const result of results) {
    const task = codemodeResultLabel(result);
    const outcomes =
      result.codemodeResults ?? (task ? [{ taskId: task.taskId, outcome: result.outcome }] : []);
    const targets: CodemodeLink[] = [];
    for (const { taskId, outcome } of outcomes) {
      const origin = origins.get(taskId);
      if (!origin || origin.runId !== result.sourceRunId || origin.threadId !== result.threadId)
        continue;
      const label = codemodeCallLabel(origin, outcome);
      if (!label) continue;
      const link = { originId: origin.id, label };
      links.set(origin.id, [link]);
      targets.push(link);
    }
    if (targets.length > 0) links.set(result.id, targets);
  }
  return links;
}

const CODE_PREVIEW_LENGTH = 100;

/** The script of a codemode call, which every harness passes as the tool's `code` input. */
export function codemodeScript(item: {
  readonly type: string;
  readonly input?: unknown;
}): string | undefined {
  if (item.type !== "dynamic_tool" || item.input === null || typeof item.input !== "object") {
    return undefined;
  }
  const code = Reflect.get(item.input, "code");
  return typeof code === "string" && code.trim().length > 0 ? code : undefined;
}

export function codemodeScriptPreview(item: PendingBackgroundWorkTurnItem): string | undefined {
  const code = codemodeScript(item);
  if (code === undefined) {
    const input = item.input;
    return item.type === "dynamic_tool" &&
      Predicate.isObject(input) &&
      input.truncated === true &&
      typeof input.summary === "string" &&
      (isCodemodeCall(item) ||
        item.nativeItemRef?.nativeId?.startsWith("dotfiles-background:codemode-"))
      ? input.summary
      : undefined;
  }
  let preview = "";
  for (const [, word] of code.matchAll(/^[^\S\n]*\/\/ @options[^\n]*|(\S+)/gmu)) {
    if (!word) continue;
    if (preview) preview += " ";
    preview += word.slice(0, CODE_PREVIEW_LENGTH + 1);
    if (preview.length > CODE_PREVIEW_LENGTH) {
      return `${preview.slice(0, CODE_PREVIEW_LENGTH - 1).trimEnd()}…`;
    }
  }
  return preview || undefined;
}

function codemodeDescription(item: PendingBackgroundWorkTurnItem): string | undefined {
  if (item.type === "dynamic_tool" && item.input !== null && typeof item.input === "object") {
    const summary = Reflect.get(item.input, "toolSummary");
    if (typeof summary === "string" && summary.trim().length > 0) return summary.trim();
  }
  return codemodeScriptPreview(item);
}

function descriptionFromTurnItem(item: PendingBackgroundWorkTurnItem): string | undefined {
  const preview = codemodeDescription(item);
  if (preview !== undefined) return preview;
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    return item.title.trim();
  }
  if (item.type === "command_execution" && typeof item.input === "string") {
    const command = item.input.trim();
    return command.length > 0 ? command : undefined;
  }
  if (item.type === "dynamic_tool") {
    const toolName = Reflect.get(item, "toolName");
    if (typeof toolName === "string" && toolName.trim().length > 0) {
      return toolName.trim();
    }
  }
  if (item.type === "subagent" && typeof item.prompt === "string") {
    const prompt = item.prompt.trim();
    return prompt.length > 0 ? prompt : undefined;
  }
  return undefined;
}

function pendingTaskFromTurnItem(
  taskId: string,
  item: PendingBackgroundWorkTurnItem,
): PendingBackgroundWorkTask {
  const description = descriptionFromTurnItem(item);
  const named = {
    taskId,
    ...(item.runId == null ? {} : { runId: RunId.make(item.runId) }),
    ...(description === undefined ? {} : { description }),
    // Clients find the turn item by this key when the task id is not the item's.
    ...(taskId === (item.nativeItemRef?.nativeId || String(item.id))
      ? {}
      : { nativeItemId: String(item.id) }),
  };
  switch (item.type) {
    case "subagent":
      return {
        ...named,
        kind: "subagent",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
        ...(item.childThreadId == null ? {} : { childThreadId: item.childThreadId }),
        ...(item.origin === "app_owned" ? { detached: true } : {}),
      };
    case "command_execution":
      return { ...named, kind: item.monitor === true ? "monitor" : "command" };
    default:
      return {
        ...named,
        kind: "background_task",
        ...(item.owningProviderInstanceId === undefined
          ? {}
          : { providerInstanceId: item.owningProviderInstanceId }),
      };
  }
}

function nativeTaskIdFromTurnItem(item: PendingBackgroundWorkTurnItem): string {
  // A delegated task is addressed by its task id, the one task_status and task_cancel take.
  if (item.type === "subagent" && item.origin === "app_owned" && item.subagentId) {
    return item.subagentId;
  }
  const nativeId = item.nativeItemRef?.nativeId;
  if (typeof nativeId === "string" && nativeId.length > 0) {
    return nativeId;
  }
  return String(item.id);
}

/** Items Stop ends, without the pending list's settled-run gate. */
export function pendingBackgroundTurnItems<Item extends PendingBackgroundWorkTurnItem>(input: {
  readonly turnItems: ReadonlyArray<Item>;
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): ReadonlyArray<Item> {
  const rolledBackRunIds = new Set(
    (input.runs ?? []).filter((run) => run.status === "rolled_back").map((run) => String(run.id)),
  );
  return input.turnItems.filter(
    (item) =>
      BACKGROUND_TURN_ITEM_TYPES.has(item.type) &&
      isOrchestrationV2WorkActive(item.status) &&
      !(item.type === "dynamic_tool" && isPersistentDynamicToolInput(item.input)) &&
      (item.runId === undefined ||
        item.runId === null ||
        !rolledBackRunIds.has(String(item.runId))),
  );
}

/** Rosters are not run-tied, so after a rollback only the provider can say its work still runs. */
function rollbackEndedBackgroundWork(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly activeProviderThreadId?: string | null;
}): boolean {
  return (
    input.latestRun?.status === "rolled_back" &&
    input.providerThreads.find((thread) => thread.id === input.activeProviderThreadId)
      ?.rollbackKeptBackgroundWork !== true
  );
}

export function derivePendingBackgroundWork(input: {
  readonly latestRun: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  readonly hasActiveRun?: boolean;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
  readonly pullRequests?: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined;
}): ReadonlyArray<PendingBackgroundWorkTask> {
  const hasActiveRun =
    input.hasActiveRun ??
    input.runs?.some(
      (run) => run.status === "preparing" || run.status === "starting" || run.status === "running",
    ) ??
    false;
  if (hasActiveRun) {
    return [];
  }
  // A rewind leaves the thread's pull request watches in place.
  if (input.latestRun == null || rollbackEndedBackgroundWork(input)) {
    return pullRequestWatchTasks(input.pullRequests);
  }
  if (!SETTLED_FOR_BACKGROUND_WAIT_RUN_STATUSES.has(input.latestRun.status)) {
    return [];
  }

  const byTaskId = new Map<string, PendingBackgroundWorkTask>();

  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing !== undefined) {
        if (
          existing.kind === "subagent" &&
          task.kind === "subagent" &&
          existing.childThreadId === undefined &&
          task.childThreadId != null
        ) {
          byTaskId.set(task.taskId, { ...existing, childThreadId: task.childThreadId });
        }
        continue;
      }
      const { description: rawDescription, ...named } = task;
      if (
        named.kind === "background_task" &&
        input.activeProviderThreadId === null &&
        named.runId === undefined
      ) {
        delete named.providerInstanceId;
      } else if (named.kind === "subagent" || named.kind === "background_task") {
        named.providerInstanceId = providerThread.providerInstanceId;
      }
      const nativeId = task.nativeItemId ?? task.taskId;
      const item = input.turnItems.findLast(
        (candidate) => nativeTaskIdFromTurnItem(candidate) === nativeId,
      );
      const description = (item && codemodeDescription(item)) ?? rawDescription?.trim();
      byTaskId.set(task.taskId, {
        ...named,
        ...(description === undefined || description.length === 0 ? {} : { description }),
      });
    }
  }

  return addPendingTurnItemTasks(byTaskId, input, pullRequestWatchTasks(input.pullRequests));
}

export function appendPendingBackgroundTurnItemTasks(
  tasks: ReadonlyArray<PendingBackgroundWorkTask>,
  input: Parameters<typeof pendingBackgroundTurnItems>[0],
): ReadonlyArray<PendingBackgroundWorkTask> {
  if (input.turnItems.length === 0) return tasks;
  return addPendingTurnItemTasks(new Map(tasks.map((task) => [task.taskId, task])), input);
}

function addPendingTurnItemTasks(
  byTaskId: Map<string, PendingBackgroundWorkTask>,
  input: Parameters<typeof pendingBackgroundTurnItems>[0],
  watches: ReadonlyArray<PendingBackgroundWorkTask> = [],
) {
  const remoteChildKeyByTaskId = new Map<string, string>();
  for (const item of pendingBackgroundTurnItems(input)) {
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    if (existing !== undefined) {
      if (
        existing.kind === "subagent" &&
        item.type === "subagent" &&
        existing.childThreadId === undefined &&
        !remoteChildKeyByTaskId.has(taskId)
      ) {
        if (item.childThreadId != null) {
          byTaskId.set(taskId, { ...existing, childThreadId: item.childThreadId });
        } else {
          const childKey = subagentChildKey(item);
          if (childKey !== null) {
            remoteChildKeyByTaskId.set(taskId, childKey);
          }
        }
      }
      continue;
    }

    byTaskId.set(taskId, pendingTaskFromTurnItem(taskId, item));
    const childKey = item.type === "subagent" ? subagentChildKey(item) : null;
    if (childKey !== null && item.childThreadId == null) {
      remoteChildKeyByTaskId.set(taskId, childKey);
    }
  }
  for (const task of watches) byTaskId.set(task.taskId, task);
  const childKeys = new Set<string>();
  return Array.from(byTaskId.values()).filter((task) => {
    if (task.kind !== "subagent") return true;
    const childKey = task.childThreadId ?? remoteChildKeyByTaskId.get(task.taskId);
    if (childKey === undefined) return true;
    if (childKeys.has(childKey)) return false;
    childKeys.add(childKey);
    return true;
  });
}

/** Active subagents currently running on a thread, whether or not the parent run is still active. */
export function deriveRunningSubagentCount(input: {
  readonly latestRun?: PendingBackgroundWorkRun | null | undefined;
  readonly providerThreads: ReadonlyArray<PendingBackgroundWorkProviderThread>;
  readonly turnItems: ReadonlyArray<PendingBackgroundWorkTurnItem>;
  readonly activeProviderThreadId?: string | null;
  /** Excludes rolled-back runs; optional only when the caller already filtered them, as SQL shell reads do. */
  readonly runs?: ReadonlyArray<PendingBackgroundWorkRun>;
}): number {
  if (rollbackEndedBackgroundWork(input)) {
    return 0;
  }

  const byTaskId = new Map<string, string | null>();
  const providerThreads =
    input.activeProviderThreadId === undefined || input.activeProviderThreadId === null
      ? input.providerThreads
      : input.providerThreads.filter((thread) => thread.id === input.activeProviderThreadId);

  for (const providerThread of providerThreads) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "subagent" || task.taskId.length === 0) {
        continue;
      }
      const existing = byTaskId.get(task.taskId);
      if (existing === undefined) {
        byTaskId.set(task.taskId, task.childThreadId ?? null);
      } else if (existing === null && task.childThreadId != null) {
        byTaskId.set(task.taskId, task.childThreadId);
      }
    }
  }

  for (const item of pendingBackgroundTurnItems(input)) {
    if (item.type !== "subagent") {
      continue;
    }
    const taskId = nativeTaskIdFromTurnItem(item);
    const existing = byTaskId.get(taskId);
    const childKey = subagentChildKey(item);
    if (existing === undefined || (existing === null && childKey !== null)) {
      byTaskId.set(taskId, childKey);
    }
  }

  const childKeys = new Set<string>();
  let count = 0;
  for (const childKey of byTaskId.values()) {
    if (childKey !== null) {
      if (childKeys.has(childKey)) continue;
      childKeys.add(childKey);
    }
    count += 1;
  }
  return count;
}

export function pullRequestWatchTaskId(
  link: Pick<ThreadPullRequestLink, "host" | "repository" | "number">,
) {
  return `${PULL_REQUEST_WATCH_TASK_ID}${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}`;
}

function pullRequestWatchTasks(
  pullRequests: ReadonlyArray<PendingBackgroundWorkPullRequest> | undefined,
): Array<PendingBackgroundWorkTask> {
  return (pullRequests ?? []).flatMap((link) =>
    link.watch === undefined || link.source === "stack-dismissed"
      ? []
      : [
          {
            // Links store their normalized identity, and this id only has to be unique within the
            // thread, so it reads those fields instead of parsing the URL.
            taskId: pullRequestWatchTaskId(link),
            description: `Watching pull request #${link.number}`,
            kind: "monitor" as const,
            // Once every check finished, a person moves the PR next: the watch stays on but holds
            // nothing, unless the agent said it acts on the PR itself. A merged PR's watch holds
            // until its read wakes the agent, so settling on merge waits.
            ...(link.watch.checksPending === false &&
            link.watch.until !== "merged" &&
            link.snapshot?.state !== "merged"
              ? {}
              : { awaited: true as const }),
          },
        ],
  );
}
