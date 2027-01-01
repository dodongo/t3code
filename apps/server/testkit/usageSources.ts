import {
  type UsageLimitSourceSnapshot,
  UsageLimitSourceError,
} from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { UsageLimitSources } from "../src/usage/UsageLimitSources.ts";

export const layerUsageSources = (sources: readonly UsageLimitSourceSnapshot[] = []) =>
  Layer.succeed(UsageLimitSources, {
    current: Effect.succeed(sources),
    streamChanges: Stream.empty,
    refresh: Effect.void,
    consumeResetCredit: () =>
      Effect.fail(
        new UsageLimitSourceError({ detail: "The usage limit source is missing or disabled." }),
      ),
  });
