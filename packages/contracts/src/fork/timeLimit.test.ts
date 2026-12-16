import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpThreadSendInput,
} from "../orchestratorMcp.ts";
import { DelegationSettings } from "../settings.ts";

const decode = Schema.decodeUnknownSync(DelegationSettings);
const profile = { model: "openai:review", checkout: "shared", deniedSkills: [] };

it("DelegationProfile: accepts positive half-minute increments", () => {
  const limit = (reviewer: typeof profile & { timeLimitMinutes?: number }) =>
    decode({ providerByVendor: {}, profiles: { reviewer } }).profiles.reviewer?.timeLimitMinutes;
  expect(limit(profile)).toBeUndefined();
  expect(limit({ ...profile, timeLimitMinutes: 1 })).toBe(1);
  expect(limit({ ...profile, timeLimitMinutes: 1.5 })).toBe(1.5);
  for (const timeLimitMinutes of [0, -1, 1.51]) {
    expect(() => limit({ ...profile, timeLimitMinutes })).toThrow();
  }
});

it("MCP deadlines: accept only positive whole seconds up to 15 minutes", () => {
  for (const [schema, input] of [
    [OrchestratorMcpDelegateTaskInput, { task: "Work", userWords: ["Work"] }],
    [OrchestratorMcpThreadSendInput, { threadId: "thread", message: "Work" }],
  ] as const) {
    const parse = Schema.decodeUnknownSync(schema);
    for (const timeLimitSeconds of [1, 90, 900]) {
      expect(parse({ ...input, timeLimitSeconds })).toMatchObject({ timeLimitSeconds });
    }
    for (const timeLimitSeconds of [0, -1, 1.5, 901]) {
      expect(() => parse({ ...input, timeLimitSeconds })).toThrow();
    }
  }
});

it("DelegationSettings: ignores the removed time limit key in existing settings", () => {
  const firstMessageText = "Finish in {minutes} minutes.";
  const addedTimeText = "Added {addedMinutes} minutes.";
  expect(
    decode({
      providerByVendor: {},
      profiles: {},
      timeLimit: {
        reminders: [{ percent: 75, text: "Wrap up." }],
        firstMessageText,
        addedTimeText,
      },
    }).timeLimit,
  ).toEqual({ firstMessageText });
  expect(
    decode({ providerByVendor: {}, profiles: {}, timeLimit: { firstMessageText } }).timeLimit,
  ).toEqual({ firstMessageText });
});

it("DelegationSettings: rejects invalid time limit text", () => {
  const base = { providerByVendor: {}, profiles: {} };
  expect(decode(base).timeLimit).toBeUndefined();
  for (const text of ["", " \n", "x".repeat(3501)]) {
    expect(() => decode({ ...base, timeLimit: { firstMessageText: text } })).toThrow(
      Schema.SchemaError,
    );
  }
});
