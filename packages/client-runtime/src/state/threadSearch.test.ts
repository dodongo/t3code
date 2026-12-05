import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  claimThreadOpen,
  createThreadSearchResultsAtomFamily,
  makeThreadSearchKey,
  threadSearchMatchKey,
  threadSearchSubject,
} from "./threadSearch.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

it("merges successful environments, and reports a failure only when none answered", () => {
  const result: OrchestrationSearchThreadsResult = {
    matches: [
      {
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("project-a"),
        source: "user",
        snippet: "needle",
        messageCreatedAt: "2026-07-30T00:00:00.000Z",
      },
    ],
  };
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId) =>
      environmentId === envA
        ? Atom.make(AsyncResult.success(result))
        : Atom.make(
            AsyncResult.failure<OrchestrationSearchThreadsResult, Error>(
              Cause.fail(new Error("unsupported rpc")),
            ),
          ),
    labelPrefix: "test:thread-search",
  }).results;
  const registry = AtomRegistry.make();

  const state = registry.get(searchAtom(makeThreadSearchKey([envB, envA], "needle")));
  expect(state).toEqual({
    matches: [{ ...result.matches[0], environmentId: envA }],
    isLoading: false,
    failed: false,
    rows: [],
  });
  expect(threadSearchMatchKey(state.matches[0]!)).toBe('["env-a","thread-a"]');
  // With no environment answering, an empty result must not read as "no matches".
  expect(registry.get(searchAtom(makeThreadSearchKey([envB], "needle")))).toEqual({
    matches: [],
    isLoading: false,
    failed: true,
    rows: [],
  });

  registry.dispose();
});

it("asks environments that omit older settled threads for their rows, with the caller's scope", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const row = { id: ThreadId.make("thread-old") } as OrchestrationV2ThreadShell;
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [], snapshotSequence: 9, threads: [row] }));
    },
    olderSettledBefore: (environmentId) =>
      Atom.make(environmentId === envA ? "2026-10-01T00:00:00.000Z" : null),
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();
  const scope = {
    projectIds: [ProjectId.make("project-a")],
    environmentLabels: { [envA]: "Laptop" },
  };

  // Too short to match messages: only the environment with older rows is asked, for titles.
  const key = makeThreadSearchKey([envA, envB], "ui", scope);
  expect(registry.get(search.results(key)).rows).toEqual([
    { environmentId: envA, read: { snapshotSequence: 9, threads: [row] } },
  ]);
  expect(registry.get(search.rows(key, envA))).toEqual([{ snapshotSequence: 9, threads: [row] }]);
  expect(inputs).toEqual([
    [
      envA,
      {
        query: "ui",
        olderSettledBefore: "2026-10-01T00:00:00.000Z",
        projectIds: scope.projectIds,
        environmentLabel: "Laptop",
        titlesOnly: true,
      },
    ],
  ]);
  inputs.length = 0;
  registry.get(search.results(makeThreadSearchKey([envB], "needle")));
  expect(inputs).toEqual([[envB, { query: "needle" }]]);

  registry.dispose();
});

it("ranks recent threads by this client's own latest open", () => {
  const thread = {
    environmentId: envA,
    id: ThreadId.make("thread-local"),
    title: "Local",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: { openedAt: 1_000, score: 1, picks: [] },
  };
  claimThreadOpen(envA, "thread-local", 5_000);
  expect(threadSearchSubject(thread, null).opens?.openedAt).toBe(5_000);
  // Also when the server has no record of opens, as an older server would not.
  claimThreadOpen(envA, "thread-unrecorded", 6_000);
  expect(
    threadSearchSubject({ ...thread, id: ThreadId.make("thread-unrecorded"), opens: null }, null)
      .opens,
  ).toEqual({ openedAt: 6_000, score: 1, picks: [] });
  // A subject built before the open does not hide it.
  claimThreadOpen(envA, "thread-local", 7_000);
  expect(threadSearchSubject(thread, null).opens?.openedAt).toBe(7_000);
  expect(threadSearchSubject(thread, "Project").projectTitle).toBe("Project");
});

it("sends one open per thread every ten minutes by this client's clock", () => {
  const minute = 60_000;
  expect(claimThreadOpen(envA, "thread-open", 0)).toBe(true);
  expect(claimThreadOpen(envA, "thread-open", 9 * minute)).toBe(false);
  expect(claimThreadOpen(envB, "thread-open", 9 * minute)).toBe(true);
  expect(claimThreadOpen(envA, "thread-open", 10 * minute)).toBe(true);
});
