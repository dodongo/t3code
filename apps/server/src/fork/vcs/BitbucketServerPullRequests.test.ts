import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PullRequestDetail, PullRequestListResult } from "@t3tools/contracts/pullRequest";
import { definition } from "@t3tools/source-control-bitbucket/shared/definition";
import {
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  type ProcessRunOutput,
} from "@t3tools/shared/processRunner";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makePullRequestServiceHarness } from "../../../testkit/PullRequestServiceHarness.ts";
import * as Registry from "../../pullRequest/PullRequestProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import * as Drivers from "../../sourceControl/builtInDrivers.ts";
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
const pulls = "projects/TEAM/repos/widgets/pull-requests";
const success = (body: unknown) => ({ status: 200, body });
const output = (value: unknown, code = 0): ProcessRunOutput => ({
  stdout: JSON.stringify(value),
  stderr: "test-secret",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const nativeDriver = fakeSourceControlDriverInstance("bitbucket-data-center");
const registryLayer = Layer.effect(Registry.PullRequestProviderRegistry, Registry.make).pipe(
  Layer.provide(Layer.succeed(Drivers.SourceControlDrivers, Drivers.fromInstances([nativeDriver]))),
  Layer.provide(layer),
  Layer.provideMerge(ServerSettings.layerTest()),
);
const getApi = Effect.gen(function* () {
  const registry = yield* Registry.PullRequestProviderRegistry;
  const api = yield* registry.get(definition.kind, host);
  assert.isNotNull(api);
  return api!;
});
const provide =
  (read: (path: string) => Promise<unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(registryLayer),
      Effect.provideService(ProcessRunner, {
        run: ({ command, args, shell, cwd }) => {
          assert.strictEqual(command, "bitbucket-cli");
          assert.isFalse(!!shell);
          assert.notStrictEqual(cwd, ref.cwd);
          assert.strictEqual(args[0], "pr-json");
          if (args.length === 1) return Effect.succeed(output({ version: 1, host }));
          const { path } = JSON.parse(args[1]!);
          assert.deepStrictEqual(args, ["pr-json", JSON.stringify({ host, path })]);
          return Effect.promise(async () => output(await read(path)));
        },
      }),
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

it.effect(
  "probes only Server hosts and treats absent, incompatible and unrelated tools as unsupported",
  () => {
    let probes = 0;
    return Effect.gen(function* () {
      const registry = yield* Registry.PullRequestProviderRegistry;
      assert.isNull(yield* registry.get(definition.kind, "bitbucket.org"));
      assert.isNull(yield* registry.get(definition.kind, "example.test"));
      assert.strictEqual(probes, 0);
      for (let i = 0; i < 5; i++) {
        assert.isNull(yield* registry.get(definition.kind, host));
        assert.isNull(yield* registry.get(definition.kind, host));
        assert.isUndefined(Registry.findProvider(registry.loaded(), definition.kind, host));
        assert.strictEqual(probes, i + 1);
        yield* TestClock.adjust("1 minute");
        if (i < 4) {
          assert.isNull(yield* registry.get(definition.kind, host));
          assert.strictEqual(probes, i + 1);
          yield* TestClock.adjust("5 minutes");
        }
      }
      const selected = yield* registry.get(definition.kind, host);
      assert.isNotNull(selected);
      assert.strictEqual(probes, 6);
      yield* TestClock.adjust("1 minute");
      assert.isNull(yield* registry.get(definition.kind, host));
      assert.isTrue(selected?.servesHost?.(host));
      const { service } = yield* makePullRequestServiceHarness({
        providers: registry.loaded(),
        projects: [project],
      });
      const page = yield* service.list({ state: "open" });
      assert.deepStrictEqual(page.entries, []);
      assert.strictEqual(page.providers[0]?.configured, false);
      assert.strictEqual(page.providers[0]?.detail, "This host cannot be browsed here yet.");
    }).pipe(
      Effect.provide(registryLayer),
      Effect.provideService(ProcessRunner, {
        run: ({ command, args }) => {
          assert.deepStrictEqual(args, ["pr-json"]);
          probes++;
          if (probes === 2) return Effect.succeed(output("unknown command", 1));
          if (probes === 3)
            return Effect.succeed({ ...output({ version: 1, host }), stdout: "not json" });
          if (probes === 4) return Effect.succeed(output({ version: 2, host }));
          if (probes === 5) return Effect.succeed(output({ version: 1, host: `other.${host}` }));
          if (probes === 6) return Effect.succeed(output({ version: 1, host }));
          return Effect.fail(
            new ProcessSpawnError({ command, argumentCount: args.length, cause: "not found" }),
          );
        },
      }),
    );
  },
);

it.effect.each([
  { state: "OPEN", expected: { state: "open", mergedAt: null, closedAt: null } },
  {
    state: "MERGED",
    expected: { state: "merged", mergedAt: "2023-11-14T22:13:20.100Z", closedAt: null },
  },
  {
    state: "DECLINED",
    expected: { state: "closed", mergedAt: null, closedAt: "2023-11-14T22:13:20.100Z" },
  },
] as const)("reads a $state pull request's state and closing time", ({ state, expected }) =>
  Effect.gen(function* () {
    const api = yield* getApi;
    const result = yield* api.getChangeRequest(ref);
    assert.deepStrictEqual(
      { state: result.state, mergedAt: result.mergedAt, closedAt: result.closedAt },
      expected,
    );
  }).pipe(
    provide(async (input) => {
      assert.strictEqual(input, `${pulls}/17`);
      return success({
        ...pull,
        state,
        ...(state !== "OPEN" && { closedDate: 1700000000100 }),
      });
    }),
  ),
);

it.effect("reads personal repositories with the original user slug", () =>
  Effect.gen(function* () {
    const api = yield* getApi;
    const personal = { ...ref, repository: "scm/~Reader.One/widgets" };
    const result = yield* api.getChangeRequest(personal);
    const activity = yield* api.getChangeRequestActivity(personal);
    assert.strictEqual(activity.comments[0]?.url, result.url + "?commentId=4");
    assert.strictEqual(
      result.url,
      `https://${host}/users/Reader.One/repos/widgets/pull-requests/17`,
    );
  }).pipe(
    provide(async (input) => {
      const path = "projects/~Reader.One/repos/widgets/pull-requests/17";
      if (input === path + "/activities?limit=100")
        return success({
          isLastPage: true,
          values: [
            { action: "COMMENTED", comment: { id: 4, createdDate: 1700000000010, text: "ok" } },
          ],
        });
      assert.strictEqual(input, path);
      return { status: 200, body: pull };
    }),
  ),
);

it.effect("lists a branch's open pull requests at the repositories they target", () =>
  Effect.gen(function* () {
    const api = yield* getApi;
    const found = yield* api.listOpenChangeRequestsFromBranch!({
      ...ref,
      repository: "~reader.one/widgets",
      branch: "feature/a+b",
    });
    assert.deepStrictEqual(found, [
      { url: `https://${host}/projects/TEAM/repos/widgets/pull-requests/4` },
      { url: `https://${host}/users/Reader.One/repos/widgets/pull-requests/5` },
    ]);
    const invalid = yield* Effect.flip(
      api.listOpenChangeRequestsFromBranch!({ ...ref, repository: "a/b/c", branch: "topic" }),
    );
    assert.strictEqual(invalid.detail, "Invalid Bitbucket Server branch listing.");
    const unexpected = yield* Effect.flip(
      api.listOpenChangeRequestsFromBranch!({ ...ref, branch: "bad" }),
    );
    assert.strictEqual(unexpected.detail, "Invalid or incomplete Bitbucket Server response.");
  }).pipe(
    provide(async (path) => {
      if (path.includes("bad"))
        return success({
          values: [{ id: 6, toRef: { repository: { slug: "a/b", project: { key: "X" } } } }],
        });
      assert.strictEqual(
        path,
        "projects/~reader.one/repos/widgets/pull-requests?at=refs%2Fheads%2Ffeature%2Fa%2Bb&direction=OUTGOING&state=OPEN&order=NEWEST&start=0&limit=25",
      );
      return success({
        values: [
          { id: 4, toRef: { repository: { slug: "widgets", project: { key: "TEAM" } } } },
          { id: 5, toRef: { repository: { slug: "widgets", project: { key: "~Reader.One" } } } },
        ],
      });
    }),
  ),
);

it.effect("admits four concurrent reads and drains queued requests", () => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  return Effect.gen(function* () {
    const api = yield* getApi;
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
      return { status: 200, body: pull };
    }),
  );
});

it.effect("applies the CLI timeout after admission and reports actual process timeouts", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const api = yield* getApi;
    const reads = yield* Effect.forEach(
      Array.from({ length: 12 }),
      () => api.getChangeRequest(ref),
      {
        concurrency: "unbounded",
      },
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("34 seconds");
    assert.strictEqual((yield* Fiber.join(reads)).length, 12);
    const timeout = yield* Effect.flip(api.getChangeRequest(ref));
    assert.strictEqual(timeout.detail, "Bitbucket Server timed out.");
  }).pipe(
    Effect.provide(registryLayer),
    Effect.provideService(ProcessRunner, {
      run: ({ command, args, timeout }) => {
        if (args.length === 1) return Effect.succeed(output({ version: 1, host }));
        assert.strictEqual(timeout, "30 seconds");
        if (++calls > 12)
          return Effect.fail(
            new ProcessTimeoutError({ command, argumentCount: args.length, timeoutMs: 30000 }),
          );
        return Effect.succeed(output(success(pull))).pipe(Effect.delay("11 seconds"));
      },
    }),
  );
});

it.effect("uses the Cloud sign-in hint even if the Server provider was loaded first", () =>
  Effect.gen(function* () {
    const api = yield* getApi;
    const cloud = {
      ...api,
      servesHost: (name: string) => name === "bitbucket.org",
      unavailableRequirement: { missing: "Cloud", unauthenticated: "Cloud auth" },
      getViewer: () =>
        Effect.fail(
          new PullRequestProviderError({
            provider: definition.kind,
            operation: "getViewer",
            reason: "unauthenticated",
            detail: "sign in",
          }),
        ),
    };
    const { service } = yield* makePullRequestServiceHarness({
      providers: [api, cloud],
      projects: [
        {
          ...project,
          repositoryIdentity: {
            ...project.repositoryIdentity,
            canonicalKey: `bitbucket.org/${repository}`,
            locator: {
              ...project.repositoryIdentity.locator,
              remoteUrl: `https://bitbucket.org/${repository}.git`,
            },
          },
        },
      ],
    });
    const error = yield* Effect.flip(service.list({ state: "open" }));
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    if (error._tag === "PullRequestUnavailableError")
      assert.strictEqual(error.requirement, "Cloud auth");
  }).pipe(provide(async () => assert.fail("unexpected CLI read"))),
);

it.effect("shares a cold viewer lookup across workspace and project lists", () => {
  const release = Promise.withResolvers<void>();
  let viewers = 0;
  return Effect.gen(function* () {
    const api = yield* getApi;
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
      if (input === "application-properties") {
        viewers++;
        await release.promise;
        return { status: 200, user: "me", body: {} };
      }
      return { status: 200, body: { values: [], isLastPage: true } };
    }),
  );
});

it.effect("checks a rejected host credential only once across multiple worktrees", () => {
  let calls = 0;
  return Effect.gen(function* () {
    const api = yield* getApi;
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
        serverHint: error.requirement?.includes("bitbucket-cli"),
        server: (yield* registry.get(definition.kind, host)) === api,
        cloud: (yield* registry.get(definition.kind, "bitbucket.org")) === cloud,
      },
      { calls: 1, serverHint: true, server: true, cloud: true },
    );
  }).pipe(
    provide(async () => {
      calls++;
      return { status: 401 };
    }),
  );
});

it.effect(
  "opens a Data Center PR link with the matching CLI until a connection is configured",
  () =>
    Effect.gen(function* () {
      const url = `https://${host}/${pulls}/17`;
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)!;
      const kind = parsed.definition.kind;
      assert.strictEqual(kind, "bitbucket-data-center");
      const registry = yield* Registry.PullRequestProviderRegistry;
      assert.strictEqual(yield* registry.get(kind, `other.${host}`), nativeDriver.pullRequests);
      const api = yield* registry.get(kind, parsed.link.host);
      assert.strictEqual(api?.kind, kind);
      assert.notStrictEqual(api, nativeDriver.pullRequests);
      const { service } = yield* makePullRequestServiceHarness({
        providers: registry.loaded(),
        projects: [
          { ...project, repositoryIdentity: { ...project.repositoryIdentity, provider: kind } },
        ],
      });
      const detail = yield* decodeDetail(
        yield* service.detail({ projectId: project.id, ...parsed.link }),
      );
      assert.strictEqual(detail.url, url);
      assert.isFalse(detail.viewerPermissions.comment);
      const error = yield* Effect.flip(api!.getDiff(ref));
      assert.strictEqual(error.provider, kind);
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        sourceControlHosts: { [kind]: { serverUrl: `https://${host}` } },
      });
      assert.strictEqual(yield* registry.get(kind, host), nativeDriver.pullRequests);
      assert.strictEqual(
        Registry.findProvider(registry.loaded(), kind, host),
        nativeDriver.pullRequests,
      );
    }).pipe(
      provide(async (path) => {
        if (path === "application-properties") return { status: 200, user: "me", body: {} };
        assert.strictEqual(path, `${pulls}/17`);
        return success(pull);
      }),
    ),
);

it.effect(
  "routes only Server reads to the hook and browses a checkout through the PR service",
  () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const registry = yield* Registry.PullRequestProviderRegistry;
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
    }).pipe(
      provide(async (url) => {
        calls.push(url);
        if (url === "application-properties") return { status: 200, user: "me", body: {} };
        if (url === `${pulls}/17`) return { status: 200, body: pull };
        if (url === `${pulls}/17/activities?limit=100`)
          return success({
            isLastPage: true,
            values: [
              { action: "COMMENTED", comment: { id: 4, createdDate: 1700000000010, text: "ok" } },
            ],
          });
        if (url === `${pulls}?state=OPEN&order=NEWEST&start=0&limit=1`)
          return success({
            values: [pull],
            isLastPage: false,
            nextPageStart: 7,
            next: "https://other.example/",
          });
        if (url === `${pulls}?state=OPEN&order=NEWEST&start=7&limit=1`)
          return success({ values: [{ ...pull, id: 18 }], isLastPage: true });
        assert.fail(`Unexpected request: ${url}`);
      }),
    );
  },
);

it.effect("rejects untrusted origins, paths and numbers before issuing a request", () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return { status: 200, body: pull };
  };
  return Effect.gen(function* () {
    const api = yield* getApi;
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
    assert.strictEqual(calls, 0);
  }).pipe(provide(fetch));
});

it.effect("rejects redirects, failed responses and malformed pages without leaking secrets", () => {
  let calls = 0;
  const replies: unknown[] = [302, 401, 403, 404, 429, 500].map((status) => ({
    status,
    retryAfter: "42",
    body: "test-secret",
  }));
  replies.push(
    "test-secret",
    success({ ...pull, id: 8 }),
    success({ isLastPage: false, values: [pull], nextPageStart: 0 }),
  );
  return Effect.gen(function* () {
    const api = yield* getApi;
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
      if (!response) return { status: 200 };
      return response;
    }),
  );
});
