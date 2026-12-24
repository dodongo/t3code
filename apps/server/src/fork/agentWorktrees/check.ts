import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ForkHooks } from "../ForkHooks.ts";

export const checkAgentWorkspace = Effect.fn("ForkHooks.checkAgentWorkspace")(function* (
  input: Parameters<ForkHooks["Service"]["agentWorkspace"]>[0],
) {
  const hooks = yield* Effect.serviceOption(ForkHooks);
  if (Option.isNone(hooks)) return "worktree" as const;
  return yield* hooks.value
    .agentWorkspace(input)
    .pipe(
      Effect.mapError(
        ({ message }) => new OrchestratorMcpFailure({ code: "invalid_request", message }),
      ),
    );
});
