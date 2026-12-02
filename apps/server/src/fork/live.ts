import * as ProcessRunner from "../processRunner.ts";
import { makePrepareDelegationWorkspace } from "./gitRepoWorktree.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../serverSettings.ts";
import { ForkHooks } from "./ForkHooks.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { makeRuntimeInstructions } from "./delegationInstructions/runtimeInstructions.ts";
import { beforeQueuedDelivery } from "./queueBan/queueBan.ts";
import { makeReviewLoopHooks } from "./reviewLoop/hooks.ts";

export const layerWithReadModel = Layer.effect(
  ForkHooks,
  Effect.gen(function* () {
    const review = yield* makeReviewLoopHooks.pipe(Effect.orDie);
    const { getSettings } = yield* ServerSettingsService;
    const prepareDelegationWorkspace = yield* makePrepareDelegationWorkspace;
    return {
      prepareDelegationWorkspace,
      beforeAgentRun: review.beforeAgentRun,
      beforeQueuedDelivery: (input) =>
        review.beforeQueuedDelivery(input).pipe(Effect.andThen(beforeQueuedDelivery(input))),
      runtimeInstructions: makeRuntimeInstructions(getSettings),
    } satisfies ForkHooks["Service"];
  }),
).pipe(Layer.provide(ProcessRunner.layer));

export const layer = layerWithReadModel.pipe(Layer.provide(ForkReadModel.layer));
