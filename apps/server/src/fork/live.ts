import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../serverSettings.ts";
import { ForkHooks } from "./ForkHooks.ts";
import * as IdleBackgroundNudge from "./IdleBackgroundNudge.ts";
import * as DeviceThreadActivity from "./DeviceThreadActivity.ts";
import { DeviceClient } from "../device/DeviceClient.ts";
import { forkParked } from "../serverActivation.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { makeAgentWorkspace } from "./agentWorktrees/policy.ts";
import { makeRuntimeInstructions } from "./delegationInstructions/runtimeInstructions.ts";
import { beforeQueuedDelivery } from "./queueBan/queueBan.ts";
import { isTimeLimitMessage } from "./DelegatedTaskTimeLimitReactor.ts";
import { makeReviewLoopHooks } from "./reviewLoop/hooks.ts";

export { makeSecretRequestDelivery } from "./secrets/SecretRequestDelivery.ts";
export { layer as layerCheckpointDiffs } from "./vcs/checkpointDiffs.ts";

export const layerWithReadModel = Layer.effect(
  ForkHooks,
  Effect.gen(function* () {
    const review = yield* makeReviewLoopHooks.pipe(Effect.orDie);
    const { getSettings } = yield* ServerSettingsService;
    return {
      startReactors: (engine, projections) =>
        forkParked(IdleBackgroundNudge.run(engine, projections, getSettings)).pipe(
          Effect.andThen(
            DeviceClient.pipe(
              Effect.flatMap((devices) =>
                forkParked(DeviceThreadActivity.run(engine, projections, devices)),
              ),
            ),
          ),
        ),
      agentWorkspace: makeAgentWorkspace(getSettings),
      beforeAgentRun: review.beforeAgentRun,
      steerOnly: isTimeLimitMessage,
      beforeQueuedDelivery: (input) =>
        IdleBackgroundNudge.beforeQueuedDelivery(input).pipe(
          Effect.andThen(review.beforeQueuedDelivery(input)),
          Effect.andThen(beforeQueuedDelivery(input)),
        ),
      runtimeInstructions: makeRuntimeInstructions(getSettings),
    } satisfies ForkHooks["Service"];
  }),
);

export const layer = layerWithReadModel.pipe(Layer.provide(ForkReadModel.layer));
