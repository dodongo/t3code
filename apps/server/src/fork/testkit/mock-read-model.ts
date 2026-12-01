import * as Effect from "effect/Effect";
import type { CompletedRun, ForkReadModel } from "../ReadModel.ts";

export function mockReadModel(input: {
  readonly runs: ReadonlyArray<CompletedRun & { readonly text: string }>;
  readonly advisor?: {
    readonly status: "pending" | "started" | "failed-to-start";
    readonly startedAt: number;
  };
  readonly thread?: {
    readonly profile: string;
    readonly parentThreadId: Parameters<ForkReadModel["Service"]["thread"]>[0];
  };
}): ForkReadModel["Service"] {
  return {
    thread: () => Effect.succeed(input.thread ?? { profile: undefined, parentThreadId: null }),
    completedRuns: (_, limit) =>
      Effect.succeed(
        [...input.runs]
          .sort((a, b) => b.completedAt - a.completedAt || b.ordinal - a.ordinal)
          .slice(0, limit),
      ),
    latestChildRunStart: (_, __, after) =>
      Effect.succeed(
        input.advisor?.status === "started" && input.advisor.startedAt > after
          ? input.advisor.startedAt
          : 0,
      ),
    finalReplies: (_, ids) =>
      Effect.succeed(ids.map((id) => input.runs.find((run) => run.id === id)?.text ?? "")),
  };
}
