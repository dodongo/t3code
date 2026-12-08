import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import { DelegationSettings } from "../settings.ts";

const profile = { model: "openai:review", checkout: "shared", deniedSkills: [] };
const reviewLoop = { maxRounds: 2, lowScore: 3, maxLowScores: 1 };
const decode = Schema.decodeUnknownSync(DelegationSettings);
const decodeReviewers = (overrides: object) =>
  decode({
    providerByVendor: {},
    profiles: {
      reviewer: { ...profile, reviewLoop: { ...reviewLoop, ...overrides } },
      "reviewer-neon": { ...profile, reviewLoop },
    },
    mainProfiles: ["reviewer", "reviewer-neon"],
  });

it("DelegationSettings: decodes review loop limits on several reviewer profiles", () => {
  const { profiles } = decodeReviewers({});
  expect(profiles.reviewer?.reviewLoop).toEqual(reviewLoop);
  expect(profiles["reviewer-neon"]?.reviewLoop).toEqual(reviewLoop);
});

it("DelegationSettings: ignores the retired escalateTo key in stored settings", () => {
  expect(decodeReviewers({ escalateTo: "advisor" }).profiles.reviewer?.reviewLoop).toEqual(
    reviewLoop,
  );
});

it("DelegationSettings: rejects invalid review loop limits", () => {
  expect(() => decodeReviewers({ maxRounds: 0 })).toThrow();
  expect(() => decodeReviewers({ maxLowScores: 0 })).toThrow();
  for (const lowScore of [0, 2.5, 6]) expect(() => decodeReviewers({ lowScore })).toThrow();
  for (const approveScore of [0, 2.5, 6]) {
    expect(() => decodeReviewers({ approveScore })).toThrow(Schema.SchemaError);
  }
  for (const stopInstruction of ["", " \n", "x".repeat(3501)]) {
    expect(() => decodeReviewers({ stopInstruction })).toThrow(Schema.SchemaError);
  }
});

it("DelegationSettings: decodes an approval score and stop instruction on one profile", () => {
  for (const approveScore of [1, 5]) {
    const overrides = { approveScore, stopInstruction: "Start a new review." };
    const { profiles } = decodeReviewers(overrides);
    expect(profiles.reviewer?.reviewLoop).toEqual({ ...reviewLoop, ...overrides });
    expect(profiles["reviewer-neon"]?.reviewLoop).toEqual(reviewLoop);
  }
});
