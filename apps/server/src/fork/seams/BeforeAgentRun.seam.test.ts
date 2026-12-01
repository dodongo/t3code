import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import { beforeAgentRun } from "../beforeAgentRun.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";

const parentThreadId = ThreadId.make("thread:parent");
const targetThreadId = ThreadId.make("thread:child");
const input = { kind: "send", targetThreadId, parentThreadId, profile: "reviewer" } as const;
const message = "The fork refused this run.";
const refusal = Option.some(
  ForkHooks.of({
    beforeAgentRun: () => Effect.fail(new ForkRefusal({ message })),
    beforeQueuedDelivery: () => Effect.void,
    runtimeInstructions: () => Effect.undefined,
  }),
);

it.effect("beforeAgentRun preserves the refusal and skips following work", () =>
  Effect.gen(function* () {
    const dispatches = yield* Ref.make(0);
    const failure = yield* beforeAgentRun(refusal, input).pipe(
      Effect.andThen(Ref.update(dispatches, (count) => count + 1)),
      Effect.flip,
    );
    assert.strictEqual(failure.message, message);
    assert.strictEqual(yield* Ref.get(dispatches), 0);
  }),
);

it.effect("beforeAgentRun skips a refusal when the command already has a receipt", () =>
  beforeAgentRun(refusal, input, Effect.succeed(true)),
);

it.effect("beforeAgentRun permits a new send with the no-op hook", () =>
  Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    yield* beforeAgentRun(Option.some(hooks), input, Effect.succeed(false));
  }).pipe(Effect.provide(ForkHooks.noop)),
);
