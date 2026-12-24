import { assert, it } from "@effect/vitest";
import { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { piCodexLimits } from "./piCodexLimits.ts";

const isLimits = Schema.is(ServerProviderUsageLimits);
const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 };
const secondary = { ...primary, usedPercent: 14, windowDurationMins: 10080 };

it.effect("maps Pi's sanitized status to model-scoped Codex windows", () =>
  Effect.gen(function* () {
    const limits = yield* piCodexLimits((env, key) => {
      assert.deepEqual(env, { T3_PI_CODEX_LIMITS: "1" });
      assert.equal(key, "codex-limits");
      return Effect.succeed(JSON.stringify({ status: "ok", primary, secondary }));
    });
    assert.isTrue(isLimits(limits));
    assert.deepEqual(
      limits.windows.map(({ label, usedPercent, resetsAt, providerIds }) => [
        label,
        usedPercent,
        resetsAt,
        providerIds,
      ]),
      [
        ["Codex Session", 100, "2027-01-15T08:00:00.000Z", ["openai-codex"]],
        ["Codex Weekly", 14, "2027-01-15T08:00:00.000Z", ["openai-codex"]],
      ],
    );
    const monthly = yield* piCodexLimits(() =>
      Effect.succeed(
        JSON.stringify({
          status: "ok",
          primary: null,
          secondary: { ...primary, windowDurationMins: 43200 },
        }),
      ),
    );
    assert.deepEqual(
      monthly.windows.map((window) => window.kind),
      ["monthly"],
    );
  }),
);

it.effect("names the account by the extension's digest so other hosts can share its row", () =>
  Effect.gen(function* () {
    const account = "0123456789abcdef0123456789abcdef";
    const limits = yield* piCodexLimits(() =>
      Effect.succeed(JSON.stringify({ status: "ok", primary, secondary, account })),
    );
    assert.isTrue(isLimits(limits));
    assert.equal(limits.credentialFingerprint, account);
    const unnamed = yield* piCodexLimits(() =>
      Effect.succeed(JSON.stringify({ status: "ok", primary, secondary })),
    );
    assert.notProperty(unnamed, "credentialFingerprint");
  }),
);

it.effect("distinguishes an absent extension or non-OAuth account from a probe failure", () =>
  Effect.gen(function* () {
    for (const status of [undefined, '{"status":"unsupported"}']) {
      const result = yield* piCodexLimits(() => Effect.succeed(status));
      assert.equal(result.unavailable?.reason, "unsupported");
    }
    for (const response of [
      Effect.fail("probeFailed" as const),
      Effect.succeed("private"),
      Effect.succeed('{"status":"error"}'),
      Effect.succeed('{"status":"ok","primary":null,"secondary":null}'),
      Effect.succeed(JSON.stringify({ status: "ok", primary, secondary, account: "private" })),
      Effect.succeed(
        JSON.stringify({ status: "ok", primary: { ...primary, usedPercent: 101 }, secondary }),
      ),
    ]) {
      const result = yield* piCodexLimits(() => response);
      assert.deepEqual(result.windows, []);
      assert.equal(result.unavailable?.reason, "probeFailed");
      assert.notInclude(JSON.stringify(result), "private");
    }
  }),
);
