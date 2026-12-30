import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { PullRequestViewerPermissions } from "@t3tools/contracts/pullRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { ProcessRunner } from "@t3tools/shared/processRunner";
import {
  PullRequestProviderError,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";

import {
  definition as bitbucket,
  isServerHost,
  serverRepository,
} from "@t3tools/source-control-bitbucket/shared/definition";
import { definition as dataCenter } from "@t3tools/source-control-bitbucket-data-center/shared/definition";
import { ServerSettingsService } from "../../serverSettings.ts";
import { PullRequestHooks } from "../ForkHooks.ts";
import { decodeServerActivity } from "./bitbucketServerActivity.ts";

const user = Schema.Struct({
  name: TrimmedNonEmptyString,
  displayName: Schema.optional(Schema.String),
});
const ref = Schema.Struct({
  displayId: TrimmedNonEmptyString,
  latestCommit: Schema.optional(Schema.String),
});
const pull = Schema.Struct({
  id: Schema.Int.check(Schema.isGreaterThan(0)),
  title: TrimmedNonEmptyString,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.Literals(["OPEN", "MERGED", "DECLINED"]),
  draft: Schema.optional(Schema.Boolean),
  createdDate: Schema.Int,
  updatedDate: Schema.Int,
  closedDate: Schema.optional(Schema.NullOr(Schema.Int)),
  fromRef: ref,
  toRef: ref,
  author: Schema.Struct({ user }),
  reviewers: Schema.Array(Schema.Struct({ user })),
});
const decodePull = Schema.decodeUnknownSync(pull);
const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({
    values: Schema.Array(pull),
    isLastPage: Schema.Boolean,
    nextPageStart: Schema.optional(Schema.Int),
  }),
);
const decodeOutgoing = Schema.decodeUnknownSync(
  Schema.Struct({
    values: Schema.Array(
      Schema.Struct({
        id: Schema.Int.check(Schema.isGreaterThan(0)),
        toRef: Schema.Struct({
          repository: Schema.Struct({
            slug: TrimmedNonEmptyString,
            project: Schema.Struct({ key: TrimmedNonEmptyString }),
          }),
        }),
      }),
    ),
  }),
);
const decodeProbe = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      host: Schema.String,
    }),
  ),
);
const encodeRead = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ host: Schema.String, path: Schema.String })),
);
const decodeReply = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Int,
      body: Schema.optional(Schema.Unknown),
      user: Schema.optional(Schema.String),
      retryAfter: Schema.optional(Schema.String),
    }),
  ),
);

const states = { open: "OPEN", closed: "DECLINED", merged: "MERGED", all: "ALL" };
const viewerPermissions: PullRequestViewerPermissions = {
  actions: [],
  comment: false,
  resolve: false,
  verdicts: [],
  requestReviewers: false,
  labels: false,
  updateMethods: [],
  editChangeRequest: false,
  maintainerEdits: false,
  stackRebase: false,
};

function actor({ name, displayName }: typeof user.Type) {
  return { login: name, name: displayName ?? null, avatarUrl: null };
}

function pullRequestPath(repository: string, number: number) {
  const target = serverRepository(repository);
  if (!target || !Number.isSafeInteger(number) || number < 1) return null;
  return {
    apiPath: `${target.apiPath}/pull-requests/${number}`,
    webPath: `${target.webPath}/pull-requests/${number}`,
  };
}

function detail(pr: typeof pull.Type, url: string): ProviderChangeRequestDetail {
  const closed =
    pr.closedDate == null ? null : DateTime.formatIso(DateTime.makeUnsafe(pr.closedDate));
  return {
    number: pr.id,
    title: pr.title,
    body: pr.description ?? "",
    url,
    state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
    isDraft: pr.draft ?? false,
    createdAt: DateTime.formatIso(DateTime.makeUnsafe(pr.createdDate)),
    updatedAt: DateTime.formatIso(DateTime.makeUnsafe(pr.updatedDate)),
    mergedAt: pr.state === "MERGED" ? closed : null,
    closedAt: pr.state === "DECLINED" ? closed : null,
    headBranch: pr.fromRef.displayId,
    headSha: pr.fromRef.latestCommit ?? null,
    baseBranch: pr.toRef.displayId,
    author: actor(pr.author.user),
    reviewers: pr.reviewers.map(({ user }) => actor(user)),
    reviewRequestLogins: pr.reviewers.map(({ user }) => user.name),
    labels: [],
    checks: [],
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    mergeability: "unknown",
    mergeCapabilities: { merge: false, squash: false, rebase: false },
    viewerPermissions,
  };
}

const missing = "Bitbucket Server browsing requires a compatible bitbucket-cli.";

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const cwd = yield* HostProcess.HomeDirectory;
  const slots = yield* Semaphore.make(4);
  const settings = yield* ServerSettingsService;
  const available = new Map<PullRequestProviderApi["kind"], PullRequestProviderApi>();
  const probe = yield* Effect.gen(function* () {
    const result = yield* runner.run({
      command: "bitbucket-cli",
      args: ["pr-json"],
      cwd,
      timeout: "5 seconds",
      maxOutputBytes: 4096,
    });
    if (result.code !== 0 || result.stdoutInvalidUtf8 || result.stdoutTruncated) return undefined;
    const { host: configuredHost } = yield* decodeProbe(result.stdout);
    return isServerHost(configuredHost) ? configuredHost : undefined;
  }).pipe(
    Effect.catch(() => Effect.undefined),
    Effect.tap((host) =>
      Effect.sync(() => {
        for (const [kind, provider] of available) {
          if (!host || !provider.servesHost?.(host)) available.delete(kind);
        }
      }),
    ),
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value ? "30 seconds" : "5 minutes",
    ),
  );
  const makeProvider = (
    definition: typeof bitbucket | typeof dataCenter,
    configuredHost: string,
  ) => {
    const failure = (
      detail: string,
      reason: PullRequestProviderError["reason"] = "failed",
      options?: { host?: string; retryAt?: number | undefined },
    ) =>
      new PullRequestProviderError({
        provider: definition.kind,
        operation: "readBitbucketServer",
        ...options,
        reason,
        detail,
      });

    const unsupported = () =>
      Effect.fail(
        failure(
          "Bitbucket Server browsing is read-only. Open the pull request on Bitbucket for this action.",
        ),
      );
    const read = Effect.fn("BitbucketServer.read")(function* <A>(
      host: string | undefined,
      path: string,
      decode: (value: unknown, viewer: string | undefined) => A,
    ) {
      if (!host || host !== configuredHost) return yield* failure("Invalid Bitbucket Server host.");
      const malformed = () => failure("Invalid or incomplete Bitbucket Server response.");
      const request = yield* encodeRead({ host, path }).pipe(
        Effect.mapError(() => failure("Invalid Bitbucket Server request.")),
      );
      const result = yield* runner
        .run({
          command: "bitbucket-cli",
          args: ["pr-json", request],
          cwd,
          timeout: "30 seconds",
          maxOutputBytes: 8 * 1024 * 1024,
        })
        .pipe(
          Effect.mapError((error) =>
            error._tag === "ProcessSpawnError"
              ? failure(missing, "missing-tool", { host })
              : error._tag === "ProcessTimeoutError"
                ? failure("Bitbucket Server timed out.")
                : failure("Bitbucket CLI read failed."),
          ),
        );
      if (result.code !== 0)
        return yield* failure(
          "Bitbucket CLI read failed. Check the connection and run bitbucket-cli validate-auth.",
        );
      if (result.stdoutTruncated || result.stdoutInvalidUtf8) return yield* malformed();
      const { status, body, user, retryAfter } = yield* decodeReply(result.stdout).pipe(
        Effect.mapError(malformed),
      );
      if (status !== 200) {
        if (status === 401)
          return yield* failure(
            "Check the Bitbucket sign-in with bitbucket-cli validate-auth.",
            "unauthenticated",
            { host },
          );
        const detail = `Bitbucket Server returned HTTP ${status}.`;
        if (status === 429) {
          const retryAt = retryAtFromHeader(retryAfter, yield* Clock.currentTimeMillis);
          return yield* failure(detail, "rate-limited", { retryAt });
        }
        return yield* failure(
          detail,
          status === 403 ? "forbidden" : status === 404 ? "not-found" : "failed",
        );
      }
      return yield* Effect.try({ try: () => decode(body, user), catch: malformed });
    }, slots.withPermit);

    const provider: PullRequestProviderApi = {
      kind: definition.kind,
      servesHost: (host) => host === configuredHost,
      unavailableRequirement: { missing },
      repositoryKey: ({ canonicalKey }) =>
        definition.canonicalRepositoryKey(canonicalKey) ?? canonicalKey,
      capabilities: {
        diff: false,
        comment: false,
        actions: [],
        mergeMethods: [],
        search: false,
        reactions: false,
        review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
        reviewers: { request: false, listCandidates: false, searchCandidates: false },
        edit: { changeRequest: false, comment: false },
      },
      viewerByHost: true,
      getViewer: ({ host }) =>
        read(host, "application-properties", (_, viewer) => {
          if (!viewer?.trim() || viewer === "anonymous") throw new Error("Missing viewer");
          return viewer;
        }),
      listChangeRequests: ({ host, repository, state, cursor, limit }) => {
        const target = serverRepository(repository);
        const start = cursor?.delivered ?? 0;
        if (
          !target ||
          !Number.isSafeInteger(start) ||
          start < 0 ||
          !Number.isSafeInteger(limit) ||
          limit < 1
        )
          return Effect.fail(failure("Invalid Bitbucket Server listing."));
        const query = new URLSearchParams({
          state: states[state],
          order: "NEWEST",
          start: String(start),
          limit: String(Math.min(limit, 100)),
        });
        return read(host, `${target.apiPath}/pull-requests?${query}`, (value) => {
          const page = decodePage(value);
          const next = page.isLastPage ? start + page.values.length : page.nextPageStart;
          if (next === undefined || (!page.isLastPage && next <= start))
            throw new Error("Invalid page");
          return {
            items: page.values.map((pr) =>
              detail(pr, `https://${host}/${target.webPath}/pull-requests/${pr.id}`),
            ),
            truncated: !page.isLastPage,
            continues: true,
            cursorAdvance: next - start,
          };
        });
      },
      listOpenChangeRequestsFromBranch: ({ host, repository, branch }) => {
        const target = serverRepository(repository);
        if (!target || branch.length === 0)
          return Effect.fail(failure("Invalid Bitbucket Server branch listing."));
        const query = new URLSearchParams({
          at: `refs/heads/${branch}`,
          direction: "OUTGOING",
          state: "OPEN",
          order: "NEWEST",
          start: "0",
          limit: "25",
        });
        return read(host, `${target.apiPath}/pull-requests?${query}`, (value) =>
          decodeOutgoing(value).values.map(({ id, toRef }) => {
            const base = pullRequestPath(
              `${toRef.repository.project.key}/${toRef.repository.slug}`,
              id,
            );
            if (!base) throw new Error("Invalid target repository");
            return { url: `https://${host}/${base.webPath}` };
          }),
        );
      },
      getChangeRequest: ({ host, repository, number }) => {
        const target = pullRequestPath(repository, number);
        if (!target) return Effect.fail(failure("Invalid Bitbucket Server pull request."));
        return read(host, target.apiPath, (value) => {
          const pr = decodePull(value);
          if (pr.id !== number) throw new Error("Unexpected pull request");
          return detail(pr, `https://${host}/${target.webPath}`);
        });
      },
      getChangeRequestActivity: ({ host, repository, number }) => {
        const target = pullRequestPath(repository, number);
        if (!target) return Effect.fail(failure("Invalid Bitbucket Server pull request."));
        return read(host, `${target.apiPath}/activities?limit=100`, (value) =>
          decodeServerActivity(value, `https://${host}/${target.webPath}`),
        );
      },
      getViewerPermissions: () => Effect.succeed(viewerPermissions),
      getDiff: unsupported,
      runAction: unsupported,
      comment: unsupported,
      submitReview: unsupported,
      listReviewerCandidates: unsupported,
      setReviewerRequest: unsupported,
      replyToThread: unsupported,
      setReaction: unsupported,
      setThreadResolution: unsupported,
    };
    return provider;
  };
  return PullRequestHooks.of({
    get: Effect.fn("PullRequestHooks.get")(function* (kind, host) {
      if ((kind !== bitbucket.kind && kind !== dataCenter.kind) || !isServerHost(host)) return null;
      if (kind === dataCenter.kind) {
        const current = yield* settings.getSettings.pipe(Effect.option);
        const saved = current._tag === "Some" ? current.value.sourceControlHosts[kind] : undefined;
        if (current._tag === "None" || saved?.serverUrl || saved?.accessToken) {
          available.delete(kind);
          return null;
        }
      }
      if ((yield* probe) !== host) return null;
      const existing = available.get(kind);
      if (existing) return existing;
      const provider = makeProvider(kind === dataCenter.kind ? dataCenter : bitbucket, host);
      available.set(kind, provider);
      return provider;
    }),
    loaded: () => [...available.values()],
  });
});

export const layer = Layer.effect(PullRequestHooks, make);
