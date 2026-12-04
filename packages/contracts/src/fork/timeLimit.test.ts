import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { DelegationSettings } from "../settings.ts";

const decode = Schema.decodeUnknownSync(DelegationSettings);
const profile = { model: "openai:review", checkout: "shared", deniedSkills: [] };

it("DelegationProfile: accepts an optional positive integer time limit", () => {
  const limit = (reviewer: typeof profile & { timeLimitMinutes?: number }) =>
    decode({ providerByVendor: {}, profiles: { reviewer } }).profiles.reviewer?.timeLimitMinutes;
  expect(limit(profile)).toBeUndefined();
  expect(limit({ ...profile, timeLimitMinutes: 1 })).toBe(1);
  for (const timeLimitMinutes of [0, -1, 1.5]) {
    expect(() => limit({ ...profile, timeLimitMinutes })).toThrow();
  }
});
