import { assert, describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import * as Effect from "effect/Effect";

import {
  decodePromptSuggestion,
  makePromptSuggestionRequests,
  repeatsAttachmentPrompt,
} from "./promptSuggestion.ts";

describe("makePromptSuggestionRequests", () => {
  const run = (index: number, length: number) => [
    { runId: `run-${index}`, role: "user", text: `question ${index}` },
    { runId: `run-${index}`, role: "assistant", text: String(index).padEnd(length, ".") },
  ];

  it.effect("extends the same history blocks until the limit, then restarts at half", () =>
    Effect.gen(function* () {
      const request = makePromptSuggestionRequests();
      const sent: Array<ReadonlyArray<string>> = [];
      for (let count = 1; count <= 40; count++) {
        const messages = Array.from({ length: count }, (_, index) => run(index, 8000)).flat();
        sent.push((yield* request("thread", messages, { mayStartMidRun: false })).history);
      }
      const restarts = sent.flatMap((history, index) => {
        const previous = sent[index - 1] ?? [];
        return previous.every((block, position) => history[position] === block) ? [] : [index];
      });
      assert.deepEqual(restarts, [15, 24, 33]);
      assert.isTrue(sent.every((history) => history.join("").length < 130_000));
      assert.include(sent.at(-1)?.at(-1), "question 39");
    }),
  );

  it.effect("keeps its start while loaded messages slide past a cut-off run", () =>
    Effect.gen(function* () {
      const request = makePromptSuggestionRequests();
      const all = Array.from({ length: 200 }, (_, index) => run(index, 10)).flat();
      const window = (end: number) => all.slice(end - 256, end);
      const first = yield* request("thread", window(301), { mayStartMidRun: true });
      const next = yield* request("thread", window(303), { mayStartMidRun: true });
      assert.deepEqual(next.history.slice(0, first.history.length - 1), first.history.slice(0, -1));
    }),
  );

  it.effect("drops the first loaded run when it may be cut off", () =>
    Effect.gen(function* () {
      const request = makePromptSuggestionRequests();
      const messages = [...run(0, 10).slice(1), ...run(1, 10)];
      const { history } = yield* request("thread", messages, { mayStartMidRun: true });
      assert.deepEqual(history.slice(1), [
        JSON.stringify(run(1, 10).map(({ role, text }) => ({ role, text }))),
      ]);
    }),
  );
});

describe("decodePromptSuggestion", () => {
  it("unwraps one line or an explicit abstention", () => {
    assert.equal(decodePromptSuggestion('{"suggestion":"  Can we ship?  "}'), "Can we ship?");
    assert.isNull(decodePromptSuggestion('{"suggestion":null}'));
    for (const fence of ["```json", "```"]) {
      const fenced = `${fence}\n{"suggestion":"Can we ship?"}\n\`\`\`\n`;
      assert.equal(decodePromptSuggestion(fenced), "Can we ship?");
    }
    const limit = "🚢".repeat(240);
    assert.equal(decodePromptSuggestion(JSON.stringify({ suggestion: limit })), limit);
    assert.isUndefined(decodePromptSuggestion(JSON.stringify({ suggestion: limit + "a" })));
  });

  it("rejects malformed, decorated, empty and multiline responses", () => {
    for (const raw of [
      null,
      "null",
      "Add tests",
      'Sure:\n```json\n{"suggestion":"Run the tests"}\n```',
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
