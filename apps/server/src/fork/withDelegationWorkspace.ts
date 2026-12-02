import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { ForkHooks } from "./ForkHooks.ts";

type Preparation = NonNullable<ForkHooks["Service"]["prepareDelegationWorkspace"]>;

export const prepareDelegationWorkspace = Effect.fn("fork.prepareScopedDelegationWorkspace")(
  function* (hooks: Option.Option<ForkHooks["Service"]>, input: Parameters<Preparation>[0]) {
    const prepare = Option.getOrUndefined(hooks)?.prepareDelegationWorkspace;
    if (prepare === undefined) return;
    return yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const workspace = yield* prepare(input);
        if (workspace === undefined) return;
        const pending = yield* Ref.make(true);
        return {
          cwd: workspace.cwd,
          recordDispatch: ({ replayed }: { readonly replayed?: boolean }) =>
            replayed ? Effect.void : Ref.set(pending, false),
          release: Ref.getAndSet(pending, false).pipe(
            Effect.flatMap((shouldRelease) =>
              shouldRelease
                ? workspace.rollback.pipe(Effect.catch((error) => Effect.logError(error.message)))
                : Effect.void,
            ),
          ),
        };
      }),
      (workspace) => workspace?.release ?? Effect.void,
    );
  },
);
