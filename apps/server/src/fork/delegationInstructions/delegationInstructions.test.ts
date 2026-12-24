import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";
import { DelegationSettings } from "@t3tools/contracts/settings";

const isDelegationSettings = Schema.is(DelegationSettings);
const main = { providerByVendor: {}, profiles: {} };
const reviewer = { model: "openai:gpt-5.5", checkout: "shared", deniedSkills: [] };

it.each([undefined, "é".repeat(1_750), "é".repeat(1_750) + "a"])(
  "DelegationSettings: validates optional instructions by UTF-8 byte count",
  (instructions) => {
    const optional = instructions === undefined ? {} : { instructions };
    const valid = instructions === undefined || instructions.length === 1_750;
    expect(isDelegationSettings({ ...main, ...optional })).toBe(valid);
    expect(
      isDelegationSettings({ ...main, mainOrchestratorInstructions: instructions ?? "" }),
    ).toBe(valid);
    expect(
      isDelegationSettings({
        ...main,
        profiles: { reviewer: { ...reviewer, ...optional } },
      }),
    ).toBe(valid);
  },
);
