import type { PiUsageLimits } from "@t3tools/provider-pi/server";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";

const Window = Schema.NullOr(
  Schema.Struct({
    usedPercent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    windowDurationMins: Schema.Int.check(Schema.isGreaterThan(0)),
    resetsAt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 253402300799 })),
  }),
);
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        status: Schema.Literal("ok"),
        primary: Window,
        secondary: Window,
        account: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\da-f]{32}$/u))),
      }),
      Schema.Struct({ status: Schema.Literal("unsupported") }),
    ]),
  ),
);

export const piCodexLimits: PiUsageLimits["Service"] = Effect.fn("PiCodexLimits.check")(
  function* (readStatus) {
    const response = yield* readStatus({ T3_PI_CODEX_LIMITS: "1" }, "codex-limits").pipe(
      Effect.result,
    );
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (response._tag === "Success") {
      const status = decode(response.success);
      if (
        response.success === undefined ||
        (status._tag === "Some" && status.value.status === "unsupported")
      ) {
        return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
      }
      if (
        status._tag === "Some" &&
        status.value.status === "ok" &&
        (status.value.primary || status.value.secondary)
      ) {
        const limits = codexRateLimitsToLimits({ snapshot: status.value, checkedAt });
        return {
          ...limits,
          ...(status.value.account ? { credentialFingerprint: status.value.account } : {}),
          windows: limits.windows.map((window) => ({
            ...window,
            label: `Codex ${window.label}`,
            providerIds: ["openai-codex"],
          })),
        };
      }
    }
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Pi could not read Codex limits.",
    });
  },
);
