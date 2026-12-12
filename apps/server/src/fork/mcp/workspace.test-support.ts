import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";

export const rootOnly = Layer.succeed(ForkHooks, {
  agentWorkspace: Effect.fn("ForkHooks.agentWorkspace")(function* ({
    request,
  }: Parameters<ForkHooks["Service"]["agentWorkspace"]>[0]) {
    if (request === "explicit") return yield* new ForkRefusal({ message: "Use git-repo." });
    return "root" as const;
  }),
  beforeAgentRun: ForkHooks.allowAgentRun,
  beforeQueuedDelivery: Effect.fn("ForkHooks.beforeQueuedDelivery")(() => Effect.void),
  runtimeInstructions: Effect.fn("ForkHooks.runtimeInstructions")(() => Effect.undefined),
});
