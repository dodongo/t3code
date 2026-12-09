import * as Effect from "effect/Effect";
import type { RunId } from "@t3tools/contracts";
import type { ForkReadModel, ProfileRunOutcome } from "../ReadModel.ts";

export function mockReadModel(input: {
  readonly runs: ReadonlyArray<{ readonly id: RunId; readonly text: string }>;
  readonly profileOutcomes?: ReadonlyArray<ProfileRunOutcome>;
  readonly thread?: {
    readonly profile: string;
    readonly parentThreadId: Parameters<ForkReadModel["Service"]["thread"]>[0];
  };
}): ForkReadModel["Service"] {
  return {
    thread: () =>
      Effect.succeed({
        profile: input.thread?.profile,
        parentThreadId: input.thread?.parentThreadId ?? null,
        isDelegatedChild: input.thread !== undefined,
      }),
    latestParentThreadSendAt: () => Effect.succeed(null),
    latestHumanMessageAt: () => Effect.succeed(null),
    completedReviewRuns: (_, limit) =>
      Effect.succeed(
        input.runs
          .slice(-limit)
          .reverse()
          .map(({ id }) => id),
      ),
    completedChildReviewRuns: () => Effect.succeed([]),
    finalReplies: (_, ids) =>
      Effect.succeed(ids.map((id) => input.runs.find((run) => run.id === id)?.text ?? "")),
    recentProfileOutcomes: (_, limit) =>
      Effect.succeed((input.profileOutcomes ?? []).slice(0, limit)),
  };
}
