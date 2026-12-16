import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { makeMcpAppServerAllowed } from "./mcpAppServerPolicy.ts";

export const layerMcpAppServerPolicy = Layer.effect(
  ForkHooks,
  Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const { getSettings } = yield* ServerSettingsService;
    return { ...hooks, mcpAppServerAllowed: makeMcpAppServerAllowed(getSettings) };
  }),
).pipe(Layer.provide(ForkHooks.noop));
