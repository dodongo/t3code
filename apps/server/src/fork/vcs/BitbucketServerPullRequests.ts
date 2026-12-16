import {
  requireSettingsSecretLiteral,
  TrimmedNonEmptyString,
  type PullRequestViewerPermissions,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/shared/collectStreamText";
import {
  PullRequestProviderError,
  type ProviderChangeRequestDetail,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { SourceControlHost } from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientRequest } from "effect/http";

import {
  definition,
  isServerHost,
  serverRepository,
  settings,
} from "@t3tools/source-control-bitbucket/shared/definition";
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
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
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

function pullRequestPath(repository: string, number: number): string | null {
  const path = serverRepository(repository)?.path;
  return path && Number.isSafeInteger(number) && number > 0
    ? `${path}/pull-requests/${number}`
    : null;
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

const credentialRequirement =
  "Set the Bitbucket Server hostname:token in Settings → Source control & issues → Bitbucket.";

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

const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const source = yield* SourceControlHost;
  const slots = yield* Semaphore.make(4);
  const read = Effect.fn("BitbucketServer.read")(
    function* <A>(
      host: string | undefined,
      path: string,
      decode: (value: unknown, viewer: string | undefined) => A,
    ) {
      if (!host || !isServerHost(host)) return yield* failure("Invalid Bitbucket Server host.");
      const unavailable = () => failure(credentialRequirement, "unauthenticated", { host });
      const saved = yield* source.settings
        .getWithSecrets(definition.kind)
        .pipe(Effect.mapError(unavailable));
      const config = readSourceControlHostSettings(
        settings,
        saved.sourceControlHosts[definition.kind],
      );
      const credential = yield* requireSettingsSecretLiteral(
        config.serverCredential,
        saved.secretProviders,
      ).pipe(Effect.mapError(unavailable));
      const match = /^([a-z0-9.-]+):([!-~]+)$/iu.exec(credential);
      if (match?.[1]?.toLowerCase() !== host || !match[2]) return yield* unavailable();
      const request = HttpClientRequest.get(`https://${host}/rest/api/1.0/${path}`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(match[2]),
      );
      const response = yield* client.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(() => failure("Could not reach Bitbucket Server.")),
      );
      const status = response.status;
      if (status !== 200) {
        if (status === 401) return yield* unavailable();
        const detail = `Bitbucket Server returned HTTP ${status}.`;
        if (status === 429) {
          const retryAt = retryAtFromHeader(
            response.headers["retry-after"],
            yield* Clock.currentTimeMillis,
          );
          return yield* failure(detail, "rate-limited", { retryAt });
        }
        return yield* failure(
          detail,
          status === 403 ? "forbidden" : status === 404 ? "not-found" : "failed",
        );
      }
      const malformed = () => failure("Invalid or incomplete Bitbucket Server response.");
      const body = yield* collectUint8StreamText({
        stream: response.stream,
        maxBytes: 8 * 1024 * 1024,
      }).pipe(Effect.mapError(malformed));
      if (body.truncated || body.invalidUtf8) return yield* malformed();
      return yield* Effect.try({
        try: () => decode(decodeJson(body.text), response.headers["x-ausername"]),
        catch: malformed,
      });
    },
    Effect.scoped,
    slots.withPermit,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(failure("Bitbucket Server timed out.")),
    }),
  );

  const provider: PullRequestProviderApi = {
    kind: definition.kind,
    servesHost: isServerHost,
    unavailableRequirement: { missing: credentialRequirement },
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
      const path = serverRepository(repository)?.path;
      const start = cursor?.delivered ?? 0;
      if (
        !path ||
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
      return read(host, `${path}/pull-requests?${query}`, (value) => {
        const page = decodePage(value);
        const next = page.isLastPage ? start + page.values.length : page.nextPageStart;
        if (next === undefined || (!page.isLastPage && next <= start))
          throw new Error("Invalid page");
        return {
          items: page.values.map((pr) =>
            detail(pr, `https://${host}/${path}/pull-requests/${pr.id}`),
          ),
          truncated: !page.isLastPage,
          continues: true,
          cursorAdvance: next - start,
        };
      });
    },
    getChangeRequest: ({ host, repository, number }) => {
      const target = pullRequestPath(repository, number);
      if (!target) return Effect.fail(failure("Invalid Bitbucket Server pull request."));
      return read(host, target, (value) => {
        const pr = decodePull(value);
        if (pr.id !== number) throw new Error("Unexpected pull request");
        return detail(pr, `https://${host}/${target}`);
      });
    },
    getChangeRequestActivity: ({ host, repository, number }) => {
      const target = pullRequestPath(repository, number);
      if (!target) return Effect.fail(failure("Invalid Bitbucket Server pull request."));
      return read(host, `${target}/activities?limit=100`, (value) =>
        decodeServerActivity(value, `https://${host}/${target}`),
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
});

export const layer = Layer.effect(PullRequestHooks, make);
