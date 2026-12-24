import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ForkReadModel, ProfileRunOutcome } from "../ReadModel.ts";

export function mockReadModel(input: {
  readonly runs: ReadonlyArray<{ readonly id: RunId; readonly text: string }>;
  readonly profileOutcomes?: ReadonlyArray<ProfileRunOutcome>;
  readonly latestActiveAt?: DateTime.Utc;
  readonly thread?: {
    readonly profile: string;
    readonly parentThreadId: Parameters<ForkReadModel["Service"]["thread"]>[0];
    readonly providerInstanceId?: ProviderInstanceId;
    readonly model?: string;
  };
}): ForkReadModel["Service"] {
  return {
    thread: () =>
      Effect.succeed({
        profile: input.thread?.profile,
        parentThreadId: input.thread?.parentThreadId ?? null,
        isDelegatedChild: input.thread !== undefined,
        model: input.thread?.model ?? "test-model",
        providerInstanceId: input.thread?.providerInstanceId ?? ProviderInstanceId.make("pi"),
      }),
    latestParentAssignment: () => Effect.succeed(null),
    latestHumanMessageAt: () => Effect.succeed(null),
    completedReviewRuns: (_, limit) =>
      Effect.succeed(
        input.runs
          .slice(-limit)
          .reverse()
          .map(({ id }) => id),
      ),
    reviewExecution: () => Effect.undefined,
    childReviewTasks: () => Effect.succeed([]),
    finalReplies: (_, ids) =>
      Effect.succeed(ids.map((id) => input.runs.find((run) => run.id === id)?.text ?? "")),
    recentProfileOutcomes: ({ limit }) =>
      Effect.succeed({
        ended: (input.profileOutcomes ?? []).slice(0, limit),
        latestActiveAt: input.latestActiveAt,
      }),
  };
}
