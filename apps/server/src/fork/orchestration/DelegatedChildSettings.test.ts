import { describe, expect, it } from "@effect/vitest";
import { delegatedCompletionWakeDetail } from "./DelegatedChildSettings.ts";

describe(delegatedCompletionWakeDetail, () => {
  it("preserves the lookup handle when the task row is not available", () => {
    expect(delegatedCompletionWakeDetail(["first", "second"], [])).toBe(
      "Delegated task first reached a terminal state. Use task_status with taskId first to read the result.\n\n" +
        "Delegated task second reached a terminal state. Use task_status with taskId second to read the result.",
    );
  });
});
