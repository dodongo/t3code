import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  PullRequestDetail,
  PullRequestListResult,
} from "@t3tools/contracts";
import { definition } from "@t3tools/source-control-bitbucket/shared/definition";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { makePullRequestServiceHarness } from "../../../testkit/PullRequestServiceHarness.ts";
import * as Registry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as Drivers from "../../sourceControl/builtInDrivers.ts";
import { PullRequestHooks } from "../ForkHooks.ts";
import { layer } from "./BitbucketServerPullRequests.ts";

const decodeList = Schema.decodeEffect(PullRequestListResult);
const decodeDetail = Schema.decodeEffect(PullRequestDetail);
const host = "bitbucket.example.test";
const repository = "team/widgets";
const ref = { cwd: "/project", repository, host, number: 17 };
const pull = {
  id: 17,
  title: "A change",
  state: "OPEN",
  createdDate: 1700000000000,
  updatedDate: 1700000000010,
  author: { user: { name: "author" } },
  reviewers: [{ user: { name: "me" } }],
  fromRef: { displayId: "topic", latestCommit: "abc123" },
  toRef: { displayId: "main" },
};
const base = `https://${host}/rest/api/1.0/`;
const pulls = `${base}projects/TEAM/repos/widgets/pull-requests`;
const serverCredential = `${host}:test-secret`;
const provide =
  (fetch: typeof globalThis.fetch) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        layer.pipe(
          Layer.provideMerge(
            Layer.merge(
              FetchHttpClient.layer,
              TestSourceControlHost.layer({
                settings: {
                  ...DEFAULT_SERVER_SETTINGS,
                  sourceControlHosts: {
                    bitbucket: { serverCredential, accessToken: "cloud-secret" },
                  },
                },
              }),
            ),
          ),
        ),
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );

const project = {
  id: ProjectId.make("project"),
  title: "Widgets",
  workspaceRoot: ref.cwd,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  repositoryIdentity: {
    canonicalKey: `${host}/${repository}`,
    provider: definition.kind,
    displayName: repository,
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: `ssh://${host}/${repository}.git`,
    },
  },
};

it.effect("reads personal repositories with the original user slug", () =>
  Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    const result = yield* api.getChangeRequest({ ...ref, repository: "scm/~Reader.One/widgets" });
    assert.strictEqual(
      result.url,
      `https://${host}/projects/~Reader.One/repos/widgets/pull-requests/17`,
    );
  }).pipe(
    provide(async (input) => {
      assert.strictEqual(
        new Request(input).url,
        `${base}projects/~Reader.One/repos/widgets/pull-requests/17`,
      );
      return Response.json(pull);
    }),
  ),
);

it.effect("admits four concurrent reads and drains queued requests", () => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  return Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    const reads = yield* Effect.forEach([1, 2, 3, 4, 5], () => api.getChangeRequest(ref), {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    const admitted = calls;
    release.resolve();
    yield* Fiber.join(reads);
    assert.strictEqual(admitted, 4);
    assert.strictEqual(calls, 5);
  }).pipe(
    provide(async () => {
      calls++;
      await release.promise;
      return Response.json(pull);
    }),
  );
});

it.effect("shares a cold viewer lookup across workspace and project lists", () => {
  const release = Promise.withResolvers<void>();
  let viewers = 0;
  return Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    const { service } = yield* makePullRequestServiceHarness({
      providers: [api],
      projects: [project, { ...project, id: ProjectId.make("other"), workspaceRoot: "/other" }],
    });
    const lists = yield* Effect.all(
      [service.list({ state: "open" }), service.list({ state: "open", projectId: project.id })],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    release.resolve();
    const pages = yield* Fiber.join(lists);
    for (const page of pages) assert.strictEqual(page.viewers[host], "me");
    assert.strictEqual(viewers, 1);
  }).pipe(
    provide(async (input) => {
      if (new Request(input).url === `${base}application-properties`) {
        viewers++;
        await release.promise;
        return Response.json({}, { headers: { "X-AUSERNAME": "me" } });
      }
      return Response.json({ values: [], isLastPage: true });
    }),
  );
});

it.effect("checks a rejected host credential only once across multiple worktrees", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    const cloud = {
      ...api,
      servesHost: (name: string) => name === "bitbucket.org",
      unavailableRequirement: { missing: "Cloud", unauthenticated: "Cloud auth" },
    };
    const { service } = yield* makePullRequestServiceHarness({
      providers: [cloud, api],
      projects: [project, { ...project, id: ProjectId.make("other"), workspaceRoot: "/other" }],
    });
    const error = yield* Effect.flip(service.list({ state: "open", limit: 1 }));
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    if (error._tag !== "PullRequestUnavailableError") return;
    const registry = Registry.fromProviders([api, cloud]);
    assert.deepStrictEqual(
      {
        calls,
        serverHint: error.requirement?.includes("hostname:token"),
        server: (yield* registry.get(definition.kind, host)) === api,
        cloud: (yield* registry.get(definition.kind, "bitbucket.org")) === cloud,
      },
      { calls: 1, serverHint: true, server: true, cloud: true },
    );
  }).pipe(
    provide(async () => {
      calls++;
      return new Response(null, { status: 401 });
    }),
  );
});

it.effect(
  "routes only Server reads to the hook and browses a checkout through the PR service",
  () => {
    const calls: Request[] = [];
    return Effect.gen(function* () {
      const registry = yield* Registry.make.pipe(
        Effect.provideService(Drivers.SourceControlDrivers, Drivers.fromInstances([])),
      );
      const api = yield* registry.get(definition.kind, host);
      assert.isNotNull(api);
      assert.isNull(yield* registry.get(definition.kind, "bitbucket.org"));
      assert.isNull(yield* registry.get(definition.kind, "example.test"));
      const projectId = project.id;
      const { service } = yield* makePullRequestServiceHarness({
        providers: [api!],
        projects: [project],
      });
      const page = yield* decodeList(yield* service.list({ state: "open", limit: 1 }));
      assert.deepStrictEqual(page.errors, []);
      assert.strictEqual(page.entries[0]?.number, 17);
      assert.strictEqual(page.entries[0]?.viewerReviewRequested, true);
      const next = yield* service.list({ state: "open", limit: 1, cursors: page.nextCursors });
      assert.strictEqual(next.entries[0]?.number, 18);
      assert.isFalse(next.truncated);
      const target = { projectId, repository, host, number: 17 };
      const detail = yield* decodeDetail(yield* service.detail(target));
      assert.strictEqual(
        detail.url,
        `https://${host}/projects/TEAM/repos/widgets/pull-requests/17`,
      );
      assert.isFalse(detail.capabilities.diff);
      assert.isFalse(detail.viewerPermissions.comment);
      assert.deepStrictEqual(detail.viewerPermissions.actions, []);
      assert.strictEqual((yield* service.activity(target)).commentCount, 1);
      const reads = calls.length;
      yield* Effect.flip(api!.comment({ ...ref, body: "text" }));
      yield* Effect.flip(api!.getDiff(ref));
      assert.strictEqual(calls.length, reads);
      for (const request of calls) {
        assert.strictEqual(request.method, "GET");
        assert.strictEqual(request.redirect, "manual");
        assert.strictEqual(request.headers.get("authorization"), "Bearer test-secret");
        assert.isTrue(request.url.startsWith(base));
      }
    }).pipe(
      provide(async (input, init) => {
        const request = new Request(input, init);
        calls.push(request);
        const url = request.url;
        if (url === `${base}application-properties`)
          return Response.json({}, { headers: { "X-AUSERNAME": "me" } });
        if (url === `${pulls}/17`) return Response.json(pull);
        if (url === `${pulls}/17/activities?limit=100`)
          return Response.json({
            isLastPage: true,
            values: [
              { action: "COMMENTED", comment: { id: 4, createdDate: 1700000000010, text: "ok" } },
            ],
          });
        if (url === `${pulls}?state=OPEN&order=NEWEST&start=0&limit=1`)
          return Response.json({
            values: [pull],
            isLastPage: false,
            nextPageStart: 7,
            next: "https://other.example/",
          });
        if (url === `${pulls}?state=OPEN&order=NEWEST&start=7&limit=1`)
          return Response.json({ values: [{ ...pull, id: 18 }], isLastPage: true });
        assert.fail(`Unexpected request: ${url}`);
      }),
    );
  },
);

it.effect("rejects untrusted origins, paths and credentials before issuing a request", () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    calls++;
    return Response.json(pull);
  };
  return Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    for (const invalid of [
      "bitbucket.org",
      "bitbucket.org.evil.test",
      `${host}.evil.test`,
      `${host}:8080`,
      `${host}@evil.test`,
      `${host}/path`,
      `${host}.`,
      "http://bitbucket.example.test",
    ]) {
      yield* Effect.flip(api.getChangeRequest({ ...ref, host: invalid }));
    }
    for (const invalid of ["team/..", "team/%2e%2e", "team/repo?token", "team/repo/path"]) {
      yield* Effect.flip(api.getChangeRequest({ ...ref, repository: invalid }));
      yield* Effect.flip(api.getChangeRequestActivity({ ...ref, repository: invalid }));
    }
    for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      yield* Effect.flip(api.getChangeRequest({ ...ref, number }));
      yield* Effect.flip(api.getChangeRequestActivity({ ...ref, number }));
    }
    for (const credential of [
      "",
      "test-secret",
      `${host}:bad\nvalue`,
      "bitbucket.other.example:test-secret",
    ]) {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      yield* settings.update({
        sourceControlHosts: { bitbucket: { serverCredential: credential } },
      });
      const error = yield* Effect.flip(api.getChangeRequest(ref));
      assert.strictEqual(error.reason, "unauthenticated");
      assert.notInclude(JSON.stringify(error), "test-secret");
    }
    assert.strictEqual(calls, 0);
  }).pipe(provide(fetch));
});

it.effect("rejects redirects, failed responses and malformed pages without leaking secrets", () => {
  let calls = 0;
  const replies = [302, 401, 403, 404, 429, 500].map(
    (status) =>
      new Response("test-secret", {
        status,
        headers: { location: "https://other.example/", "retry-after": "42" },
      }),
  );
  replies.push(
    new Response("test-secret"),
    Response.json({ ...pull, id: 8 }),
    Response.json({ isLastPage: false, values: [pull], nextPageStart: 0 }),
  );
  return Effect.gen(function* () {
    const api = yield* PullRequestHooks;
    for (const reason of [
      "failed",
      "unauthenticated",
      "forbidden",
      "not-found",
      "rate-limited",
      "failed",
      "failed",
      "failed",
      "failed",
      "failed",
    ]) {
      const error =
        calls === 8
          ? yield* Effect.flip(
              api.listChangeRequests({
                ...ref,
                state: "open",
                viewer: "me",
                involvement: "all",
                limit: 10,
              }),
            )
          : yield* Effect.flip(api.getChangeRequest(ref));
      assert.strictEqual(error.reason, reason);
      if (reason === "rate-limited") assert.strictEqual(error.retryAt, 42_000);
      assert.notInclude(`${error} ${JSON.stringify(error)}`, "test-secret");
    }
    assert.strictEqual(calls, 10);
  }).pipe(
    provide(async () => {
      const response = replies[calls++];
      if (!response) throw new Error("test-secret");
      return response;
    }),
  );
});
