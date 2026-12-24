import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import { taskTimeLimitSeconds } from "./delegatedTaskTime.ts";

it("uses the same provider-qualified deadline for Stack and Pi ChatGPT models", () => {
  const profile = {
    checkout: "shared",
    deniedSkills: [],
    model: "openai:openai-codex/gpt-6.1-sol",
    timeLimitMinutes: 1.5,
    timeLimitMinutesByModel: { "openai-codex/gpt-6.1-sol": 2.5, "gpt-6.1-sol": 3 },
  } as const;
  const stack = ProviderInstanceId.make("codex-stack");
  const pi = ProviderInstanceId.make("pi");
  expect(taskTimeLimitSeconds(profile, { instanceId: stack, model: "gpt-6.1-sol" })).toBe(150);
  expect(taskTimeLimitSeconds(profile, { instanceId: pi, model: "openai-codex/gpt-6.1-sol" })).toBe(
    150,
  );
  expect(taskTimeLimitSeconds(profile, { instanceId: pi, model: "gpt-6.1-sol" })).toBe(180);
  expect(taskTimeLimitSeconds(profile, { instanceId: stack, model: "gpt-5.4" })).toBe(90);
});

it("fixes only the selected model's deadline, leaving fallback deadlines adjustable", () => {
  const profile = {
    checkout: "shared",
    deniedSkills: [],
    model: "google:gemini-4-neon",
    fixedTimeLimitMinutesByModel: { "gemini-4-neon": 15 },
    timeLimitMinutesByModel: { "claude-opus-5-6": 2 },
  } as const;
  const primary = { instanceId: ProviderInstanceId.make("antigravity"), model: "gemini-4-neon" };
  const fallback = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-6" };
  expect(taskTimeLimitSeconds(profile, primary, 30)).toBe(900);
  expect(taskTimeLimitSeconds(profile, primary)).toBe(900);
  expect(taskTimeLimitSeconds(profile, fallback, 30)).toBe(30);
  expect(taskTimeLimitSeconds(profile, fallback)).toBe(120);
  expect(taskTimeLimitSeconds(undefined, primary, 30)).toBe(30);
});
