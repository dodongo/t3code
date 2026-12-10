import { assert, describe, it } from "@effect/vitest";
import { t3AcpPromptWithInstructions } from "./orchestrationInstructions.ts";

describe("t3AcpPromptWithInstructions", () => {
  it("keeps browser guidance out of preloaded ACP prompts even with browser access", () => {
    const prompt = "Check the login screen.";
    const state = { hasT3Mcp: true, hasBrowserTools: true };
    assert.equal(t3AcpPromptWithInstructions({ prompt, state, omitFallback: true }), prompt);
  });

  it("leaves slash commands first even when the MCP tools appear", () => {
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "/clear", state: { hasT3Mcp: true } }),
      "/clear",
    );
  });
  it("adds the MCP fallback once, when the T3 tools are present", () => {
    const state = { hasT3Mcp: true } as const;
    const first = t3AcpPromptWithInstructions({ prompt: "Check the login screen.", state });
    assert.include(first, "ACP fallback:");
    assert.include(first, "<user_request>\nCheck the login screen.\n</user_request>");
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
  });

  it("leaves the prompt alone without the T3 tools", () => {
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Check it.", state: { hasT3Mcp: false } }),
      "Check it.",
    );
  });

  it("adds proxy guidance when tool exposure changes without adding the fallback", () => {
    const previousState = { hasT3Mcp: true };
    const state = { hasT3Mcp: true, toolExposure: "deferred-proxy" } as const;
    const first = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state,
      previousState,
      omitFallback: true,
    });
    assert.include(first, "tool_call({ name, arguments })");
    assert.notInclude(first, "ACP fallback:");
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state,
        previousState: state,
        omitFallback: true,
      }),
      "Again.",
    );
  });
});
