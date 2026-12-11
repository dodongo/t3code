import {
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import {
  subagentResultForRun,
  withExecutedModelNote,
} from "@t3tools/provider-core/server/subagentProjection";
import * as Effect from "effect/Effect";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { reviewTaskHead } from "./hooks.ts";

const modelNote = /^Requested model [^\r\n]+; the provider reported running [^\r\n]+\.\n\n/;

export const reviewHeader = (text: string) =>
  /^\s*VERDICT: (APPROVE|CHANGES)\r?\nSCORE: ([1-5])\/5\r?\nHEAD: ([0-9a-fA-F]{40})(?:\r?\n|$)/.exec(
    text.replace(modelNote, ""),
  );

export const delegatedTaskResult = Effect.fnUntraced(function* (
  projection: Parameters<typeof subagentResultForRun>[0] & {
    readonly thread: Pick<OrchestrationV2AppThread, "delegationProfile" | "forkedFrom">;
  },
  run: OrchestrationV2Run,
  task: Pick<OrchestrationV2Subagent, "id" | "prompt">,
  getSettings: ServerSettingsService["Service"]["getSettings"],
) {
  const result = subagentResultForRun(projection, run);
  const { delegationProfile, forkedFrom } = projection.thread;
  if (
    run.status !== "completed" ||
    delegationProfile === undefined ||
    forkedFrom?.type !== "node" ||
    forkedFrom.nodeId !== task.id ||
    result.turnItemId === null ||
    /^\s*VERDICT:/i.test(result.text.replace(modelNote, ""))
  )
    return result;
  const head = reviewTaskHead(task.prompt);
  if (head === undefined) return result;
  const messages = new Map(
    projection.messages.filter((m) => m.role === "assistant").map((m) => [m.id, m]),
  );
  const byRun = Map.groupBy(projection.turnItems, (item) => item.runId);
  const updates: string[] = [];
  for (const source of [run, ...(projection.runs ?? [])]) {
    const items = byRun.get(source.id) ?? [];
    for (const item of items.toSorted((a, b) => b.ordinal - a.ordinal)) {
      if (item.id === result.turnItemId) {
        updates.push(result.text);
        continue;
      }
      if (
        updates.length === 0 ||
        item.type !== "assistant_message" ||
        item.status !== "completed" ||
        item.streaming
      )
        continue;
      const message = messages.get(item.messageId);
      const text = message?.text ?? item.text;
      if (!/^\s*VERDICT:/i.test(text)) {
        if (text.trim()) updates.push(text);
        continue;
      }
      if (
        message?.streaming ||
        (item.phase !== undefined && item.phase !== "final_answer") ||
        reviewHeader(text)?.[3]?.toLowerCase() !== head ||
        (yield* getSettings).delegation.profiles[delegationProfile]?.reviewLoop === undefined
      )
        return result;
      const model = latestProviderTurnForAttempt(
        projection.providerTurns,
        source.activeAttemptId,
      )?.model;
      if (items.some((entry) => entry.id === result.turnItemId))
        updates[0] = result.text.replace(modelNote, "");
      const report = withExecutedModelNote(text, source.modelSelection.model, model);
      return { ...result, text: [report, ...updates.reverse()].join("\n\n") };
    }
  }
  return result;
});
