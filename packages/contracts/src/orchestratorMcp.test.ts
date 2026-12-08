import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { OrchestratorMcpDelegateTaskInput } from "./orchestratorMcp.ts";

const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);

describe("orchestrator MCP contracts", () => {
  it.each([
    ["missing without a profile", {}],
    ["missing with a profile", { profile: "worker" }],
    ["empty without a profile", { userWords: [] }],
    ["empty with a profile", { profile: "worker", userWords: [] }],
    ["blank", { userWords: [" \n\t"] }],
    ["too long", { userWords: ["x".repeat(2_001)] }],
    ["too many", { userWords: Array.from({ length: 9 }, () => "word") }],
  ])("rejects delegate_task userWords that are %s", (_reason, input) => {
    expect(() => decodeDelegateTaskInput({ task: "Inspect.", ...input })).toThrow();
  });

  it("accepts the maximum quote length and count without rewriting the quotes", () => {
    const userWords = Array.from({ length: 8 }, () => ` ${"x".repeat(1_998)}\n`);
    expect(decodeDelegateTaskInput({ task: "Inspect.", userWords }).userWords).toEqual(userWords);
  });

  it("preserves the requested working directory", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace.",
      userWords: ["Inspect the workspace."],
      cwd: " /work/child ",
    });
    expect(request.cwd).toBe(" /work/child ");
  });
});
