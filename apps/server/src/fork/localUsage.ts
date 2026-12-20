import * as Layer from "effect/Layer";
import type { ModelRate } from "../usage/usagePricing.ts";
import { UsageDefaultRate } from "./ForkHooks.ts";

const free: ModelRate = {
  inputCostPerToken: 0,
  outputCostPerToken: 0,
  cacheReadCostPerToken: 0,
  cacheCreationCostPerToken: 0,
  cacheCreation1hCostPerToken: 0,
  fast: null,
  ultrafast: null,
  contextTiers: [],
};

export const layer = Layer.succeed(UsageDefaultRate, (provider, model) => {
  if (provider !== "pi") return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return undefined;
  const source = model.slice(0, slash);
  return source === "local-model" || source === "mtplx" || source.endsWith("-local")
    ? free
    : undefined;
});
