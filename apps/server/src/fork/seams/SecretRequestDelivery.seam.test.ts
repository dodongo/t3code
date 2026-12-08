import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  threadId,
  turnItemId,
  withService,
} from "../secrets/SecretRequestDelivery.test-support.ts";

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
