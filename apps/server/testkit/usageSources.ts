import {
  type UsageLimitSourceSnapshot,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { UsageLimitSources } from "../src/usage/UsageLimitSources.ts";

import { UsageService } from "../src/usage/UsageService.ts";

export const layerUsageSources = (
  sources: readonly UsageLimitSourceSnapshot[] = [],
  readSummary: UsageService["Service"]["readSummary"] = () => Effect.die("Unexpected history scan"),
) =>
  Layer.merge(
    Layer.succeed(UsageService, {
      readSummary,
      readRates: Effect.succeed(null),
      refreshRates: Effect.die("Unexpected refresh"),
    }),
    Layer.succeed(UsageLimitSources, {
      current: Effect.succeed(sources),
      streamChanges: Stream.empty,
      refresh: Effect.void,
      consumeResetCredit: () =>
        Effect.fail(
          new UsageLimitSourceError({ detail: "The usage limit source is missing or disabled." }),
        ),
    }),
  );
