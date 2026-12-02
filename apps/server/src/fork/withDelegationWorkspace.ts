import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { ForkHooks } from "./ForkHooks.ts";

type Preparation = NonNullable<ForkHooks["Service"]["prepareDelegationWorkspace"]>;

export function withDelegationWorkspace<A extends { readonly replayed?: boolean }, E, R>(
  prepare: Effect.Effect<Effect.Success<ReturnType<Preparation>>, E, R>,
  dispatch: (workspace: Effect.Success<ReturnType<Preparation>>) => Effect.Effect<A, E, R>,
) {
  return Effect.flatMap(prepare, (workspace) =>
    Effect.suspend(() => dispatch(workspace)).pipe(
      Effect.onExit((exit) =>
        workspace !== undefined && (Exit.isFailure(exit) || exit.value.replayed)
          ? workspace.rollback.pipe(Effect.catch((error) => Effect.logError(error.message)))
          : Effect.void,
      ),
    ),
  );
}
