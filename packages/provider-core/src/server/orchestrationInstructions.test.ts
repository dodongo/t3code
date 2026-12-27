import { assert, describe, it } from "@effect/vitest";
import {
  stripT3PromptInstructions,
  t3AcpPromptWithInstructions,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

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

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: { hasT3Mcp: true },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: { hasT3Mcp: true },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: { hasT3Mcp: true },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});
