import { type PullRequestReaction, type PullRequestReactionContent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

<<<<<<< HEAD
import {
  applyPendingPullRequestReactions,
  retainPendingPullRequestReactions,
} from "./pullRequestReactions.ts";
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import {
  applyPendingPullRequestReactions,
  canReactPullRequestComment,
} from "./pullRequestReactions.ts";
=======
import { applyPendingPullRequestReactions } from "./pullRequestReactions.ts";
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)

function reaction(overrides: Partial<PullRequestReaction> = {}): PullRequestReaction {
  return {
    content: "heart",
    count: 1,
    actors: ["octocat"],
    viewerHasReacted: false,
    ...overrides,
  };
}

describe("pending reactions", () => {
  const pending = (entries: ReadonlyArray<readonly [PullRequestReactionContent, boolean]>) =>
    new Map(entries.map(([content, reacted]) => [content, { reacted }] as const));

  it("adds a reaction nobody had yet, in picker order", () => {
    const applied = applyPendingPullRequestReactions(
      [reaction({ content: "rocket", count: 2, actors: ["a", "b"] })],
      pending([["thumbs-up", true]]),
    );
    expect(applied).toEqual([
      { content: "thumbs-up", count: 1, actors: [], viewerHasReacted: true },
      { content: "rocket", count: 2, actors: ["a", "b"], viewerHasReacted: false },
    ]);
  });

  it("joins and leaves an existing reaction, and drops the pill nobody is left on", () => {
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"] })],
        pending([["heart", true]]),
      ),
    ).toEqual([{ content: "heart", count: 3, actors: ["a", "b"], viewerHasReacted: true }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 2, actors: ["a", "b"], viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([{ content: "heart", count: 1, actors: ["a", "b"], viewerHasReacted: false }]);
    expect(
      applyPendingPullRequestReactions(
        [reaction({ count: 1, viewerHasReacted: true })],
        pending([["heart", false]]),
      ),
    ).toEqual([]);
  });
<<<<<<< HEAD

  it("keeps only unsaved toggles the host has not reported yet", () => {
    const retained = retainPendingPullRequestReactions(
      [reaction({ viewerHasReacted: true }), reaction({ content: "rocket" })],
      new Map([
        ["heart", { reacted: true }],
        ["rocket", { reacted: true }],
        ["eyes", { reacted: true, saved: true }],
        ["laugh", { reacted: false }],
      ]),
    );
    expect([...retained]).toEqual([["rocket", { reacted: true }]]);
  });
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)

  it("ignores a pending state the host has already caught up with", () => {
    const reactions = [reaction({ count: 3, viewerHasReacted: true })];
    expect(applyPendingPullRequestReactions(reactions, pending([["heart", true]]))).toEqual(
      reactions,
    );
    expect(applyPendingPullRequestReactions([], pending([["heart", false]]))).toEqual([]);
  });
=======
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});
