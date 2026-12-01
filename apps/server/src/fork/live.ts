import { ServerSettingsService } from "../serverSettings.ts";
import { makeRuntimeInstructions } from "./delegationInstructions/runtimeInstructions.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ForkHooks } from "./ForkHooks.ts";
import { beforeQueuedDelivery } from "./queueBan/queueBan.ts";

export const layer = Layer.effect(
  ForkHooks,
  Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const { getSettings } = yield* ServerSettingsService;
    return {
      ...hooks,
      beforeQueuedDelivery,
      runtimeInstructions: makeRuntimeInstructions(getSettings),
    };
  }),
).pipe(Layer.provide(ForkHooks.noop));
