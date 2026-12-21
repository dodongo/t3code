import { assert, describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import { decodePromptSuggestion, repeatsAttachmentPrompt } from "./promptSuggestion.ts";

describe("decodePromptSuggestion", () => {
  it("unwraps one line or an explicit abstention", () => {
    assert.equal(decodePromptSuggestion('{"suggestion":"  Can we ship?  "}'), "Can we ship?");
    assert.isNull(decodePromptSuggestion('{"suggestion":null}'));
    const limit = "🚢".repeat(240);
    assert.equal(decodePromptSuggestion(JSON.stringify({ suggestion: limit })), limit);
    assert.isUndefined(decodePromptSuggestion(JSON.stringify({ suggestion: limit + "a" })));
  });

  it("rejects malformed, decorated, empty and multiline responses", () => {
    for (const raw of [
      null,
      "null",
      "Add tests",
      "{}",
      '{"suggestion":42}',
      '{"suggestion":"Run the tests","explanation":"The build passed"}',
      '{"suggestion":"  "}',
      '{"suggestion":"One\\nTwo"}',
      '{"suggestion":"\\u001b[31mYes"}',
      '{"suggestion":"a\\u2028b"}',
    ]) {
      assert.isUndefined(decodePromptSuggestion(raw));
    }
  });
});

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });
});
