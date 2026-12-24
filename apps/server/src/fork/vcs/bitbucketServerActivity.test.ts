import { PullRequestActivity } from "@t3tools/contracts/pullRequest";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { decodeServerActivity } from "./bitbucketServerActivity.ts";

const prUrl = "https://bitbucket.example.test/context/projects/PRJ/repos/repo/pull-requests/17";
const createdDate = 1_700_000_000_000;
const decodeActivity = Schema.decodeSync(PullRequestActivity);

const comment = (id: number, fields: Record<string, unknown> = {}) => ({
  id,
  text: `Message ${id}`,
  createdDate: createdDate + id,
  ...fields,
});

const commented = (value: unknown, fields: Record<string, unknown> = {}) => ({
  action: "COMMENTED",
  comment: value,
  ...fields,
});

const decode = (values: ReadonlyArray<unknown>, isLastPage = true) =>
  decodeServerActivity({ values, isLastPage }, prUrl);

const emptyActivity = {
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreadsTruncated: false,
  reviewThreads: [],
  overviewThreads: [],
  commits: [],
};

describe("decodeServerActivity", () => {
  it("ignores non-comment activity and flags both sections when the page is incomplete", () => {
    expect(decode([{ action: "OPENED" }, { action: "MERGED", comment: {} }])).toEqual(
      emptyActivity,
    );
    expect(decode([], false)).toEqual({
      ...emptyActivity,
      commentsTruncated: true,
      reviewThreadsTruncated: true,
    });
  });

  it("returns standalone comments with trusted links, timestamps and no write affordance", () => {
    const result = decode([
      commented(
        comment(1, {
          text: "  Markdown\n",
          author: {
            name: " reader ",
            displayName: "Reader",
            links: { self: [{ href: "https://untrusted.example.test/user" }] },
          },
          links: { self: [{ href: "https://untrusted.example.test/comment" }] },
          updatedDate: createdDate + 5,
        }),
        { links: { self: [{ href: "https://untrusted.example.test/activity" }] } },
      ),
    ]);
    expect(decodeActivity(result)).toEqual(result);
    expect(result.comments).toEqual([
      {
        id: "1",
        kind: "issue-comment",
        path: null,
        reviewState: null,
        author: { login: "reader", name: "Reader", avatarUrl: null },
        body: "  Markdown\n",
        createdAt: "2023-11-14T22:13:20.001Z",
        editedAt: "2023-11-14T22:13:20.005Z",
        url: `${prUrl}?commentId=1`,
        canEdit: false,
      },
    ]);
    expect(result.commentCount).toBe(1);
  });

  it("groups inline replies from nested and separate events without duplication or stale edits", () => {
    const result = decode([
      commented(comment(4, { parent: { id: 3 }, text: "Edited", updatedDate: createdDate + 10 })),
      commented(comment(1, { comments: [comment(3, { comments: [comment(4)] }), comment(2)] }), {
        commentAnchor: { path: "dir/file.ts", line: 9, fileType: "FROM", orphaned: true },
      }),
      commented(comment(5), { commentAnchor: { path: "file.ts", lineType: "ADDED" } }),
    ]);
    expect(decodeActivity(result)).toEqual(result);
    expect(result.comments).toEqual([]);
    expect(result.commentCount).toBe(5);
    expect(
      result.reviewThreads.map(({ comments, ...thread }) => ({
        ...thread,
        comments: comments.map(({ id, body }) => [id, body]),
      })),
    ).toEqual([
      {
        id: "1",
        path: "dir/file.ts",
        line: 9,
        side: "left",
        isResolved: false,
        isOutdated: true,
        canResolve: false,
        commentCount: 4,
        comments: [
          ["1", "Message 1"],
          ["2", "Message 2"],
          ["3", "Message 3"],
          ["4", "Edited"],
        ],
      },
      {
        id: "5",
        path: "file.ts",
        line: null,
        side: "right",
        isResolved: false,
        isOutdated: false,
        canResolve: false,
        commentCount: 1,
        comments: [["5", "Message 5"]],
      },
    ]);
  });

  it("preserves root resolution for inline and overview threads despite stale events", () => {
    const result = decode([
      commented(comment(1, { threadResolved: true, updatedDate: createdDate + 10 })),
      commented(comment(1, { threadResolved: false }), { commentAnchor: { path: "file.ts" } }),
      commented(
        comment(2, { threadResolved: true, comments: [comment(3, { threadResolved: false })] }),
      ),
      commented(comment(4, { threadResolved: true })),
      commented(comment(5, { threadResolved: true }), { commentAnchor: { path: "file.ts" } }),
      commented(comment(5, { threadResolved: false, updatedDate: createdDate + 20 })),
    ]);
    expect(decodeActivity(result)).toEqual(result);
    expect(result.reviewThreads).toMatchObject([
      { id: "1", isResolved: true, canResolve: false },
      { id: "5", isResolved: false, canResolve: false },
    ]);
    expect(result.overviewThreads).toMatchObject([
      { id: "2", isResolved: true, canResolve: false },
      { id: "4", isResolved: true, canResolve: false },
    ]);
  });

  it("preserves overview conversations and visible replies to unavailable parents", () => {
    const result = decode([
      commented(comment(1, { comments: [comment(2, { author: { slug: "reader" } })] })),
      commented(comment(3, { parent: { id: 99 } })),
      commented(
        { id: 4, state: "DELETED", comments: [comment(5)] },
        {
          commentAnchor: { path: "file.ts", line: 1, lineType: "REMOVED" },
        },
      ),
      commented(comment(6, { state: "PENDING" })),
      commented({ id: 7 }, { commentAction: "DELETED" }),
      commented(comment(7)),
    ]);
    expect(result.commentCount).toBe(4);
    expect(result.comments.map(({ id }) => id)).toEqual(["3"]);
    expect(result.reviewThreads[0]).toMatchObject({
      id: "4",
      side: "left",
      comments: [{ id: "5" }],
    });
    expect(result.overviewThreads).toMatchObject([
      {
        id: "1",
        path: null,
        comments: [
          { id: "1", author: null },
          { id: "2", author: { login: "reader" } },
        ],
      },
    ]);
  });

  it.each([
    null,
    { values: [] },
    { isLastPage: true, values: [{ action: "COMMENTED" }] },
    { isLastPage: true, values: [commented({ id: 1 })] },
    { isLastPage: true, values: [commented(comment(1, { createdDate: 8.65e15 }))] },
    { isLastPage: true, values: [commented(comment(1, { comments: [null] }))] },
    { isLastPage: true, values: [commented(comment(1), { commentAnchor: { path: "" } })] },
  ])("rejects malformed pages and comment data (%j)", (value) => {
    expect(() => decodeServerActivity(value, prUrl)).toThrow();
  });

  it("rejects overly large pages, excessive nesting or comment counts, and parent cycles", () => {
    expect(() => decode(Array.from({ length: 101 }, () => ({ action: "OPENED" })))).toThrow();
    let nested = comment(34);
    for (let id = 33; id >= 1; id -= 1) nested = comment(id, { comments: [nested] });
    expect(() => decode([commented(nested)])).toThrow(/comment limits/);
    const replies = Array.from({ length: 2_000 }, (_, index) => comment(index + 2));
    expect(() => decode([commented(comment(1, { comments: replies }))])).toThrow(/comment limits/);
    expect(() => decode([commented(comment(1, { parent: { id: 1 } }))])).toThrow(/ancestry/);
  });
});
