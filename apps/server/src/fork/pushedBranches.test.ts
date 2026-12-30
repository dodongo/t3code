import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { definition } from "@t3tools/source-control-bitbucket/shared/definition";
import { ProcessRunner, type ProcessRunOutput } from "@t3tools/shared/processRunner";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { freshDatabase } from "../../testkit/FreshDatabase.ts";
import { layerNoRepositoryGit } from "../../testkit/NoRepositoryGit.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Registry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Drivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { repositoryIdentityResolverTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { make } from "./pushedBranches.ts";
import { layer as bitbucketServerLayer } from "./vcs/BitbucketServerPullRequests.ts";

const host = "bitbucket.example.test";
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const otherThreadId = ThreadId.make("thread-2");
const identity: RepositoryIdentity = {
  canonicalKey: `${host}/team/widgets`,
  provider: definition.kind,
  displayName: "team/widgets",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: `ssh://${host}/team/widgets.git`,
  },
};
const branchQuery =
  "projects/TEAM/repos/widgets/pull-requests?at=refs%2Fheads%2Ftopic&direction=OUTGOING&state=OPEN&order=NEWEST&start=0&limit=25";
const pullRequest = (id: number) => ({
  id,
  toRef: { repository: { slug: "widgets", project: { key: "TEAM" } } },
});
const output = (value: unknown, code = 0): ProcessRunOutput => ({
  stdout: JSON.stringify(value),
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const makeLayer = (options: {
  readonly respond: () => {
    readonly status: number;
    readonly body: unknown;
    readonly retryAfter?: string;
  };
  readonly identity?: RepositoryIdentity | null;
  readonly calls: Array<string>;
  readonly available?: () => boolean;
}) => {
  const databaseLayer = Layer.fresh(freshDatabase);
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-pushed-branches-" });
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const settings = ServerSettings.layerTest();
  const projects = RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(
      Layer.succeed(WorkspacePaths.WorkspacePaths, {
        normalizeWorkspaceRoot: (root) => Effect.succeed(root),
        resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
          Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
      }),
    ),
    Layer.provideMerge(
      repositoryIdentityResolverTestLayer(() =>
        Effect.succeed(options.identity === undefined ? identity : options.identity),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
    Layer.provideMerge(databaseLayer),
    Layer.provideMerge(settings),
    Layer.provide(config),
    Layer.provide(platform),
  );
  const registry = Layer.effect(Registry.PullRequestProviderRegistry, Registry.make).pipe(
    Layer.provide(Layer.succeed(Drivers.SourceControlDrivers, Drivers.fromInstances([]))),
    Layer.provide(bitbucketServerLayer),
    Layer.provide(settings),
  );
  const runner = Layer.succeed(ProcessRunner, {
    run: ({ args }) => {
      if (args.length === 1) {
        return Effect.succeed(
          output({ version: 1, host }, (options.available?.() ?? true) ? 0 : 1),
        );
      }
      const { path } = JSON.parse(args[1]!) as { readonly path: string };
      options.calls.push(path);
      return Effect.sync(() => output(options.respond()));
    },
  });
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "pushed-branches" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      {
        databaseLayer,
        runEffectWorker: false,
        workspace: "/work/widgets",
        vcsProcessLayer: layerNoRepositoryGit,
      },
    ),
    projects,
    registry,
    SourceControlRateLimit.layer,
  ).pipe(Layer.provideMerge(runner), Layer.provideMerge(config), Layer.provideMerge(platform));
};

const createThreads = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* projects.create({
    commandId: CommandId.make("command:project:create"),
    projectId,
    title: "Widgets",
    workspaceRoot: "/work/widgets",
  });
  for (const id of [threadId, otherThreadId]) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:thread:create:${id}`),
      threadId: id,
      projectId,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
  }
});

const linkedNumbers = (id: ThreadId) =>
  Orchestrator.OrchestratorV2.pipe(
    Effect.flatMap((orchestrator) => orchestrator.getThreadShell(id)),
    Effect.map((thread) =>
      (thread?.pullRequests ?? [])
        .filter((link) => link.source !== "stack-dismissed")
        .map((link) => link.number),
    ),
  );

const record = (service: Effect.Success<typeof make>["service"], id = threadId, branch = "topic") =>
  service.record({ threadId: id, cwd: "/work/widgets", remote: "origin", branch });

it.effect("links the one open pull request to each thread that pushed its branch", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const { service } = yield* make;
    assert.deepStrictEqual(yield* record(service), {
      host,
      repository: "team/widgets",
      branch: "topic",
      expiresAt: "1970-01-02T00:00:00.000Z",
    });
    yield* record(service, otherThreadId);
    yield* service.sweep;
    assert.deepStrictEqual(calls, [branchQuery]);
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
    assert.deepStrictEqual(yield* linkedNumbers(otherThreadId), [4]);
    yield* service.sweep;
    assert.strictEqual(calls.length, 1);
  }).pipe(
    Effect.provide(
      makeLayer({ calls, respond: () => ({ status: 200, body: { values: [pullRequest(4)] } }) }),
    ),
  );
});

it.effect("keeps watching while none or several are open, across restarts, for a day", () => {
  const calls: Array<string> = [];
  let open: ReadonlyArray<unknown> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const { service } = yield* make;
    yield* record(service);
    yield* service.sweep;
    open = [pullRequest(4), pullRequest(5)];
    yield* service.sweep;
    open = [
      pullRequest(4),
      { id: 5, toRef: { repository: { slug: "bad slug", project: { key: "TEAM" } } } },
    ];
    yield* service.sweep;
    assert.deepStrictEqual(yield* linkedNumbers(threadId), []);
    const restarted = (yield* make).service;
    open = [pullRequest(6)];
    yield* restarted.sweep;
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [6]);
    yield* record(restarted);
    open = [];
    yield* TestClock.adjust("25 hours");
    yield* restarted.sweep;
    assert.strictEqual(calls.length, 4);
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    assert.strictEqual(yield* fs.readFileString(`${stateDir}/pushed-branches.json`), "[]");
  }).pipe(
    Effect.provide(
      makeLayer({
        calls,
        respond: () => ({ status: 200, body: { values: open } }),
      }),
    ),
  );
});

it.effect("does not link a pull request again, after an unlink, or to an archived thread", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("command:thread:archive"),
      threadId: otherThreadId,
    });
    const { service } = yield* make;
    yield* record(service);
    yield* service.sweep;
    yield* record(service);
    yield* record(service, otherThreadId);
    yield* service.sweep;
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
    assert.deepStrictEqual(yield* linkedNumbers(otherThreadId), []);
    yield* orchestrator.dispatch({
      type: "thread.pull-request.unlink",
      commandId: CommandId.make("command:pull-request:unlink"),
      threadId,
      host,
      repository: "team/widgets",
      number: 4,
    });
    yield* record(service);
    yield* service.sweep;
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(yield* linkedNumbers(threadId), []);
  }).pipe(
    Effect.provide(
      makeLayer({ calls, respond: () => ({ status: 200, body: { values: [pullRequest(4)] } }) }),
    ),
  );
});

it.effect("keeps watching while the host's tool is unavailable", () => {
  const calls: Array<string> = [];
  let available = true;
  return Effect.gen(function* () {
    yield* createThreads;
    yield* record((yield* make).service);
    available = false;
    yield* TestClock.adjust("1 minute");
    const restarted = (yield* make).service;
    yield* restarted.sweep;
    available = true;
    yield* TestClock.adjust("6 minutes");
    yield* restarted.sweep;
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
  }).pipe(
    Effect.provide(
      makeLayer({
        calls,
        available: () => available,
        respond: () => ({ status: 200, body: { values: [pullRequest(4)] } }),
      }),
    ),
  );
});

it.effect("reports a branch it could not save and keeps none in memory", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const file = `${stateDir}/pushed-branches.json`;
    yield* fs.makeDirectory(file, { recursive: true });
    const { service } = yield* make;
    const error = yield* Effect.flip(record(service));
    assert.strictEqual(error.message, "Could not save the pushed branch.");
    yield* service.sweep;
    assert.strictEqual(calls.length, 0);
    yield* fs.remove(file, { recursive: true });
    yield* record(service);
    yield* service.sweep;
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
  }).pipe(
    Effect.provide(
      makeLayer({ calls, respond: () => ({ status: 200, body: { values: [pullRequest(4)] } }) }),
    ),
  );
});

it.effect("backs off after a failed lookup, even when the branch is recorded again", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const { service } = yield* make;
    yield* record(service);
    yield* service.sweep;
    yield* TestClock.adjust("1 minute");
    yield* record(service);
    yield* service.sweep;
    assert.strictEqual(calls.length, 1);
    yield* TestClock.adjust("1 minute");
    yield* service.sweep;
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
  }).pipe(
    Effect.provide(
      makeLayer({
        calls,
        respond: () =>
          calls.length === 1
            ? { status: 500, body: {} }
            : { status: 200, body: { values: [pullRequest(4)] } },
      }),
    ),
  );
});

it.effect("waits out a host's rate limit before reading its other branches", () => {
  const calls: Array<string> = [];
  return Effect.gen(function* () {
    yield* createThreads;
    const { service } = yield* make;
    yield* record(service);
    yield* service.sweep;
    yield* record(service, threadId, "other");
    yield* service.sweep;
    assert.strictEqual(calls.length, 1);
    yield* TestClock.adjust("6 minutes");
    yield* service.sweep;
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(yield* linkedNumbers(threadId), [4]);
  }).pipe(
    Effect.provide(
      makeLayer({
        calls,
        respond: () =>
          calls.length === 1
            ? { status: 429, body: {}, retryAfter: "300" }
            : { status: 200, body: { values: [pullRequest(4)] } },
      }),
    ),
  );
});

it.effect("skips other remotes and folders outside a hosted repository", () =>
  Effect.gen(function* () {
    const cases = [
      [null, "no hosted repository"],
      [
        { ...identity, locator: { ...identity.locator, remoteName: "upstream" } },
        "origin is not the repository remote upstream",
      ],
      [
        { ...identity, canonicalKey: "github.com/team/widgets", provider: "github" },
        "no branch pull request lookup for this host",
      ],
    ] as const;
    for (const [caseIdentity, skipped] of cases) {
      const result = yield* Effect.gen(function* () {
        return yield* record((yield* make).service);
      }).pipe(
        Effect.provide(
          makeLayer({
            calls: [],
            identity: caseIdentity as RepositoryIdentity | null,
            respond: () => ({ status: 200, body: { values: [] } }),
          }),
        ),
      );
      assert.deepStrictEqual(result, { skipped });
    }
  }),
);
