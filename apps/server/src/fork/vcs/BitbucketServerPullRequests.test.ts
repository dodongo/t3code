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
      const projectId = ProjectId.make("project");
      const { service } = yield* makePullRequestServiceHarness({
        providers: [api!],
        projects: [
          {
            id: projectId,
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
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: `ssh://${host}/${repository}.git`,
              },
            },
          },
        ],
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
      new Response("test-secret", { status, headers: { location: "https://other.example/" } }),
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
