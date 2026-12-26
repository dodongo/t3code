import { assert, it } from "@effect/vitest";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  threadId,
  turnItemId,
  withService,
} from "../secrets/SecretRequestDelivery.test-support.ts";

it.effect("display cards reject saves and references and clear immediately on dismissal", () => {
  const request = { threadId, turnItemId: TurnItemId.make("turn-item:secret-show:display") };
  return withService(
    ({ service, dispatched }) =>
      Effect.gen(function* () {
        yield* service.showDisplay(request, {
          value: Redacted.make("042"),
          expiresAt: Number.MAX_SAFE_INTEGER,
        });
        for (const answer of [
          { type: "save", secret: "input" },
          {
            type: "reference",
            reference: {
              provider: SecretProviderId.make("test"),
              reference: "op://example/login/password",
            },
          },
        ] as const) {
          const error = yield* Effect.flip(service.answer({ ...request, answer }));
          assert.equal(error.reason, "fields_mismatch");
        }
        assert.isEmpty(dispatched);
        assert.isNotNull(yield* service.readDisplay(request));
        yield* service.answer({ ...request, answer: { type: "decline" } });
        assert.isNull(yield* service.readDisplay(request));
        assert.notInclude(JSON.stringify(dispatched), "042");
      }).pipe(Effect.scoped),
    request,
  );
});

it.effect(
  "SecretRequests.layer: production delivery clears failed and discarded browser answers",
  () =>
    withService(
      ({ service }) =>
        Effect.gen(function* () {
          const request = { threadId, turnItemId };
          const failed = yield* service
            .answer({ ...request, answer: { type: "save", secret: "failed-value" } })
            .pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.isTrue(Option.isNone(yield* service.takeBrowserValue(request)));
          yield* service.answer({ ...request, answer: { type: "save", secret: "browser-value" } });
          assert.isTrue(Option.isNone(yield* service.savedRef(request)));
          yield* service.discard(request);
          assert.isTrue(Option.isNone(yield* service.takeBrowserValue(request)));
        }),
      { delivery: "browser", failedRecords: 1 },
    ),
);
