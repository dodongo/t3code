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

it("DelegationSettings: decodes optional time limit policy fields", () => {
  const base = { providerByVendor: {}, profiles: {} };
  const reminders = [
    { percent: 1, text: "Start wrapping up." },
    { percent: 99, text: "Finish now." },
  ];
  const firstMessageText = "Finish in {minutes} minutes.";
  expect(decode(base).timeLimit).toBeUndefined();
  for (const timeLimit of [
    { reminders },
    { reminders: [] },
    { firstMessageText },
    { reminders, firstMessageText },
  ]) {
    expect(decode({ ...base, timeLimit }).timeLimit).toEqual(timeLimit);
  }
});

it("DelegationSettings: rejects invalid reminder percentages, order, and time limit texts", () => {
  const base = { providerByVendor: {}, profiles: {} };
  const reminder = (percent: number, text = "Wrap up.") => ({ percent, text });
  for (const reminders of [
    ...[0, 1.5, 100].map((percent) => [reminder(percent)]),
    [reminder(40), reminder(40)],
    [reminder(80), reminder(20)],
    ...["", " \n", "x".repeat(3501)].map((text) => [reminder(50, text)]),
  ]) {
    expect(() => decode({ ...base, timeLimit: { reminders } })).toThrow(Schema.SchemaError);
  }
  for (const firstMessageText of ["", " \n", "x".repeat(3501)]) {
    expect(() => decode({ ...base, timeLimit: { firstMessageText } })).toThrow(Schema.SchemaError);
  }
});
