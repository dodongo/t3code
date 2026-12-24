import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ForkHooks } from "./ForkHooks.ts";

export const agentRunHooks = Effect.serviceOption(ForkHooks).pipe(
  Effect.map(Option.filter((hooks) => hooks.beforeAgentRun !== ForkHooks.allowAgentRun)),
);

export const beforeAgentRun = Effect.fn("ForkHooks.checkAgentRun")(function* (
  hooks: Option.Option<ForkHooks["Service"]>,
  input: Parameters<ForkHooks["Service"]["beforeAgentRun"]>[0],
  hasReceipt?: Effect.Effect<boolean>,
) {
  if (Option.isNone(hooks) || (hasReceipt !== undefined && (yield* hasReceipt))) return;
  yield* hooks.value
    .beforeAgentRun(input)
    .pipe(
      Effect.mapError(
        ({ message }) => new OrchestratorMcpFailure({ code: "invalid_request", message }),
      ),
    );
});
