import { ProviderInstanceId } from "@t3tools/contracts";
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
