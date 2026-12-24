import type {
  PullRequestComment,
  PullRequestOverviewThread,
  PullRequestReviewThread,
  PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import type { ProviderChangeRequestActivity } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const maxComments = 2_000;
const maxDepth = 32;
const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const timestamp = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8.64e15 }));
const activityPage = Schema.decodeUnknownSync(
  Schema.Struct({
    isLastPage: Schema.Boolean,
    values: Schema.Array(
      Schema.Struct({
        action: Schema.String,
        commentAction: Schema.optional(Schema.String),
        comment: Schema.optional(Schema.Unknown),
        commentAnchor: Schema.optional(Schema.Unknown),
      }),
    ).check(Schema.isMaxLength(100)),
  }),
);
const anchor = Schema.Struct({
  path: Schema.NonEmptyString,
  line: Schema.optional(positiveInt),
  fileType: Schema.optional(Schema.Literals(["FROM", "TO"])),
  lineType: Schema.optional(Schema.Literals(["ADDED", "REMOVED", "CONTEXT"])),
  orphaned: Schema.optional(Schema.Boolean),
});
const decodeAnchor = Schema.decodeUnknownSync(Schema.NullOr(anchor));
const decodeComment = Schema.decodeUnknownSync(
  Schema.Struct({
    id: positiveInt,
    text: Schema.optional(Schema.String),
    state: Schema.optional(Schema.String),
    threadResolved: Schema.optional(Schema.Boolean),
    createdDate: Schema.optional(timestamp),
    updatedDate: Schema.optional(timestamp),
    author: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          slug: Schema.optional(Schema.String),
          displayName: Schema.optional(Schema.String),
        }),
      ),
    ),
    parent: Schema.optional(Schema.NullOr(Schema.Struct({ id: positiveInt }))),
    comments: Schema.optional(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(maxComments))),
  }),
);

type Anchor = typeof anchor.Type;
interface CommentNode {
  readonly parentId: number | undefined;
  readonly anchor: Anchor | null;
  readonly visible: PullRequestThreadComment | null;
  readonly version: number;
  readonly resolved: boolean;
}

export function decodeServerActivity(
  value: unknown,
  pullRequestUrl: string,
): ProviderChangeRequestActivity {
  const page = activityPage(value);
  const nodes = new Map<number, CommentNode>();
  const url = new URL(pullRequestUrl);
  let visits = 0;
  for (const activity of page.values) {
    if (activity.action !== "COMMENTED") continue;
    const pending: Array<{
      value: unknown;
      parentId?: number;
      depth: number;
    }> = [{ value: activity.comment, depth: 0 }];
    const inline = decodeAnchor(activity.commentAnchor ?? null);
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      visits += 1;
      if (visits > maxComments || next.depth > maxDepth) {
        throw new Error("Bitbucket Server activity exceeds comment limits");
      }
      const comment = decodeComment(next.value);
      const parentId = next.parentId ?? comment.parent?.id;
      const previous = nodes.get(comment.id);
      const deleted = next.depth === 0 && activity.commentAction === "DELETED";
      const hidden = deleted || comment.state === "DELETED" || comment.state === "PENDING";
      let visible: PullRequestThreadComment | null = null;
      if (!hidden) {
        if (comment.text === undefined || comment.createdDate === undefined) {
          throw new Error("Bitbucket Server activity is missing visible comment data");
        }
        const login = comment.author?.name?.trim() || comment.author?.slug?.trim();
        url.searchParams.set("commentId", String(comment.id));
        url.hash = "";
        visible = {
          id: String(comment.id),
          author: login
            ? { login, name: comment.author?.displayName ?? null, avatarUrl: null }
            : null,
          body: comment.text,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(comment.createdDate)),
          ...(comment.updatedDate !== undefined && comment.updatedDate > comment.createdDate
            ? { editedAt: DateTime.formatIso(DateTime.makeUnsafe(comment.updatedDate)) }
            : {}),
          url: url.href,
          canEdit: false,
        };
      }
      const version =
        deleted || comment.state === "DELETED"
          ? Infinity
          : hidden
            ? -1
            : (comment.updatedDate ?? comment.createdDate ?? 0);
      const stale = previous !== undefined && previous.version > version;
      nodes.set(comment.id, {
        parentId: parentId ?? previous?.parentId,
        anchor: (next.depth === 0 ? inline : null) ?? previous?.anchor ?? null,
        visible: stale ? previous.visible : visible,
        resolved: stale
          ? previous.resolved
          : (comment.threadResolved ?? previous?.resolved ?? false),
        version: Math.max(previous?.version ?? -1, version),
      });
      const children = comment.comments ?? [];
      if (visits + pending.length + children.length > maxComments) {
        throw new Error("Bitbucket Server activity exceeds comment limits");
      }
      for (const child of children) {
        pending.push({ value: child, parentId: comment.id, depth: next.depth + 1 });
      }
    }
  }

  const groups = new Map<number, PullRequestThreadComment[]>();
  for (const [id, node] of nodes) {
    if (node.visible === null) continue;
    let root = id;
    let depth = 0;
    for (let parent = node.parentId; parent !== undefined; parent = nodes.get(root)?.parentId) {
      if (!nodes.has(parent)) break;
      depth += 1;
      if (depth > maxDepth)
        throw new Error("Bitbucket Server activity has invalid comment ancestry");
      root = parent;
    }
    const members = groups.get(root);
    if (members === undefined) groups.set(root, [node.visible]);
    else members.push(node.visible);
  }

  const comments: PullRequestComment[] = [];
  const reviewThreads: PullRequestReviewThread[] = [];
  const overviewThreads: PullRequestOverviewThread[] = [];
  let commentCount = 0;
  for (const [id, members] of groups) {
    const root = nodes.get(id);
    const inline = root?.anchor ?? null;
    const rootId = String(id);
    members.sort(
      (a, b) =>
        Number(b.id === rootId) - Number(a.id === rootId) || a.createdAt.localeCompare(b.createdAt),
    );
    commentCount += members.length;
    const thread = {
      id: String(id),
      isResolved: root?.resolved ?? false,
      isOutdated: inline?.orphaned ?? false,
      canResolve: false,
      comments: members,
      commentCount: members.length,
    };
    if (inline !== null) {
      reviewThreads.push({
        ...thread,
        path: inline.path,
        line: inline.line ?? null,
        side: inline.fileType === "FROM" || inline.lineType === "REMOVED" ? "left" : "right",
      });
    } else if (members.length > 1 || thread.isResolved) {
      overviewThreads.push({ ...thread, path: null, line: null, side: "right" });
    } else {
      const [comment] = members;
      if (comment !== undefined) {
        comments.push({ ...comment, kind: "issue-comment", path: null, reviewState: null });
      }
    }
  }
  return {
    comments,
    commentCount,
    commentsTruncated: !page.isLastPage,
    reviewThreadsTruncated: !page.isLastPage,
    reviewThreads,
    overviewThreads,
    commits: [],
  };
}
