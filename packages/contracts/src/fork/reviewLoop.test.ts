import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { DelegationSettings } from "../settings.ts";

const profile = { model: "openai:review", checkout: "shared", deniedSkills: [] };
const reviewLoop = { maxRounds: 2, lowScore: 3, maxLowScores: 1, escalateTo: "advisor" };
const reviewer = { ...profile, reviewLoop };
const decode = Schema.decodeUnknownSync(DelegationSettings);

it("DelegationSettings: requires every caller able to select the reviewer to also select the advisor", () => {
  const profiles = {
    reviewer,
    advisor: profile,
    caller: { ...profile, allowedProfiles: ["reviewer", "advisor"] },
  };
  expect(
    decode({ providerByVendor: {}, profiles, mainProfiles: ["caller"] }).profiles.reviewer
      ?.reviewLoop,
  ).toEqual(reviewLoop);
  expect(() => decode({ providerByVendor: {}, profiles, mainProfiles: ["reviewer"] })).toThrow(
    /must be in mainProfiles/,
  );
  expect(() =>
    decode({
      providerByVendor: {},
      profiles: { ...profiles, caller: { ...profile, allowedProfiles: ["reviewer"] } },
    }),
  ).toThrow(/must allow advisor/);
});

it("DelegationSettings: rejects self escalation, unknown advisors, and invalid limits", () => {
  const decodeReviewer = (overrides: Partial<typeof reviewLoop>) =>
    decode({
      providerByVendor: {},
      profiles: {
        reviewer: { ...profile, reviewLoop: { ...reviewLoop, ...overrides } },
        advisor: profile,
      },
    });
  expect(() => decodeReviewer({ escalateTo: "reviewer" })).toThrow(
    /different configured delegation profile/,
  );
  expect(() => decodeReviewer({ escalateTo: "unknown" })).toThrow(
    /different configured delegation profile/,
  );
  expect(() => decodeReviewer({ maxRounds: 0 })).toThrow();
  for (const lowScore of [0, 2.5, 6]) expect(() => decodeReviewer({ lowScore })).toThrow();
});
