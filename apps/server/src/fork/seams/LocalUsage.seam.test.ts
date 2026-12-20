import { expect, it } from "@effect/vitest";
import { piUsageFormat } from "@t3tools/provider-pi/server/usage";
import * as Effect from "effect/Effect";
import { preAggregateFileRecords, UsageAggregator } from "../../usage/usageAggregation.ts";
import { createOverrideRateTable } from "../../usage/usagePricing.ts";
import { UsageDefaultRate } from "../ForkHooks.ts";
import { layer } from "../localUsage.ts";

it.effect("prices local Pi requests without masking remote usage or explicit charges", () =>
  Effect.gen(function* () {
    const defaultRate = yield* UsageDefaultRate;
    const options = {
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-01",
      rates: createOverrideRateTable({
        known: { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
      }),
      priceOverrides: createOverrideRateTable({
        "local-model/custom": { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 4 },
      }),
      modelAliases: new Map([
        ["hosted/mapped", "local-model/new"],
        ["local-model/mapped", "hosted/known"],
        ["local-model/manual", "local-model/custom"],
      ]),
      rateModel: (_provider: string, model: string) => model.slice(model.indexOf("/") + 1),
      defaultRate,
    };
    const timestamp = "2026-08-01T10:00:00Z";
    const sinceTimeMs = Date.parse(timestamp);
    for (const [provider, model, total, expected, unpriced] of [
      ["local-model", "new/model", 0, 0, 0],
      ["engine-local", "known", 0, 0, 0],
      ["mtplx", "new", 0, 0, 0],
      ["local-model", "custom", 0, 7, 0],
      ["local-model", "known", 8, 8, 0],
      ["hosted", "known", 0, 3, 0],
      ["hosted", "mapped", 0, 0, 1],
      ["local-model", "mapped", 0, 0, 0],
      ["local-model", "manual", 0, 7, 0],
      ["hosted", "engine-local/new", 0, 0, 1],
      ["local-model-cloud", "unknown", 0, 0, 1],
    ] as const) {
      const records = piUsageFormat.parseProjected(
        {
          type: "usage",
          id: "sample",
          provider,
          model,
          timestamp,
          usage: { input: 1_000_000, output: 1_000_000, cost: { total } },
        },
        { sessionId: "session" },
      );
      const hourly = new UsageAggregator({
        ...options,
        resolution: "hour",
        sinceTimeMs,
        untilTimeMs: sinceTimeMs + 3_600_000,
      });
      for (const record of records) hourly.add(record);
      const original = `${provider}/${model}`;
      for (const result of [hourly.finish(), preAggregateFileRecords(records, options)]) {
        expect(result.buckets).toMatchObject([
          {
            model: options.modelAliases.get(original) ?? original,
            records: 1,
            totals: { outputTokens: 1_000_000 },
            costUsd: expected,
            unpricedRecords: unpriced,
            unpricedTokens: unpriced * 2_000_000,
          },
        ]);
      }
    }
    expect(defaultRate?.("codex", "local-model/new")).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);
