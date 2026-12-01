import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ForkHooks } from "./ForkHooks.ts";
import { beforeQueuedDelivery } from "./queueBan/queueBan.ts";

export const layer = Layer.effect(
  ForkHooks,
  Effect.map(ForkHooks, (hooks) => ({ ...hooks, beforeQueuedDelivery })),
).pipe(Layer.provide(ForkHooks.noop));
