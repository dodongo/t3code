import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { isWorkspaceProject, moveThreadGroup, readThreadGroup } from "./threadGroupWorkspace";

const group = { id: "group-1", name: "Group" };
const destination = ProjectId.make("destination");
const sourceA = ProjectId.make("source-a");
const sourceB = ProjectId.make("source-b");
const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const now = DateTime.makeUnsafe("2026-09-01T00:00:00Z");

function member(
  id: string,
  projectId = sourceA,
  settledAt: DateTime.Utc | null = null,
  archivedAt: DateTime.Utc | null = null,
) {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    title: id,
    group,
    projectId,
    worktreePath: null,
    settledAt,
    archivedAt,
    deletedAt: null,
    status: "idle",
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    lineage: { parentThreadId: null, rootThreadId: threadId, relationshipToParent: null },
  } as const;
}

const first = member("first");
const second = member("second", sourceB);

describe("group workspace move", () => {
  it("moves the exact group across projects and skips archived, deleted and already bound roots", async () => {
    const checkout = { ...member("checkout", destination), worktreePath: "/old-checkout" };
    const move = vi.fn(async () => null);
    const result = await moveThreadGroup({
      groupId: group.id,
      projectId: destination,
      threads: [
        first,
        second,
        checkout,
        { ...member("namesake"), group: { ...group, id: "group-2" } },
        { ...member("archived"), archivedAt: now, status: "running" },
        { ...member("deleted"), deletedAt: now },
        { ...member("at-destination", destination), status: "running" },
      ],
      move,
    });
    expect(move.mock.calls).toEqual([[first], [second], [checkout]]);
    expect(result).toEqual({ _tag: "Complete", moved: 3, failures: [] });
  });

  it.each([
    { status: "running" },
    { status: "queued" },
    { status: "waiting" },
    { activeRunId: RunId.make("active") },
    { activityRunStatus: "running" },
    { status: "completed", pendingBackgroundTasks: [{ kind: "command", taskId: "background" }] },
    { status: "completed", runningSubagentCount: 1 },
    {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request"),
        kind: "permission",
        createdAt: now,
      },
    },
  ] as const)("moves a busy member through the same move command: %j", async (activity) => {
    const busy = { ...second, ...activity };
    const move = vi.fn(async () => null);
    expect(
      await moveThreadGroup({
        groupId: group.id,
        projectId: destination,
        threads: [first, busy],
        move,
      }),
    ).toEqual({ _tag: "Complete", moved: 2, failures: [] });
    expect(move.mock.calls).toEqual([[first], [busy]]);
  });

  it("preflights every mover before calling move, even with an active earlier member", async () => {
    const active = { ...first, status: "running" } as const;
    const subagent = {
      ...second,
      lineage: {
        parentThreadId: first.id,
        rootThreadId: first.id,
        relationshipToParent: "subagent",
      },
    } as const;
    const move = vi.fn(async () => null);
    const result = await moveThreadGroup({
      groupId: group.id,
      projectId: destination,
      threads: [active, subagent],
      move,
    });
    expect(result).toEqual({ _tag: "Unavailable", thread: subagent });
    expect(move).not.toHaveBeenCalled();
  });

  it("limits concurrent moves and reports failures in member order", async () => {
    const threads = [first, second, member("third"), member("fourth"), member("fifth")];
    const pending = threads.map(() => Promise.withResolvers<string | null>());
    const move = vi.fn((thread: typeof first) => pending[threads.indexOf(thread)]!.promise);
    const result = moveThreadGroup({
      groupId: group.id,
      projectId: destination,
      threads,
      move,
    });
    try {
      expect(move.mock.calls).toEqual(threads.slice(0, 4).map((thread) => [thread]));
    } finally {
      for (const index of [4, 3, 2, 1, 0]) {
        pending[index]!.resolve(index === 1 || index === 3 ? `Failed ${index}` : null);
      }
    }
    await expect(result).resolves.toEqual({
      _tag: "Complete",
      moved: 3,
      failures: [
        { thread: threads[1], error: "Failed 1" },
        { thread: threads[3], error: "Failed 3" },
      ],
    });
    expect(move.mock.calls).toEqual(threads.map((thread) => [thread]));
  });

  it("lists distinct plain project roots only in the selected environment", () => {
    const root = {
      id: destination,
      environmentId: local,
      archivedAt: null,
      workspaceRoot: "/plain/destination",
    };
    const other = { ...root, id: sourceA, workspaceRoot: "/plain/source" };
    const projects = [
      root,
      other,
      { ...root, environmentId: remote },
      { ...root, archivedAt: DateTime.formatIso(now) },
      { ...root, isScratch: true as const },
    ];
    expect(projects.filter((project) => isWorkspaceProject(project, local))).toEqual([root, other]);
  });
});

describe("read group members", () => {
  const older = { ...member("older", sourceB), settledAt: now };
  const readShellState = {
    generation: 1,
    olderSettledBefore: "2026-09-02T00:00:00Z",
    threads: [first],
    archivedThreads: [],
    removedAt: new Map<ThreadId, number>(),
  };

  it("queries only the heading environment and includes unloaded members across pages", async () => {
    const remoteMember = member("remote");
    const staleMember = { ...older, id: ThreadId.make("stale") };
    const archived = { ...older, id: ThreadId.make("archived"), archivedAt: now };
    const readShell = vi.fn((id: EnvironmentId) =>
      id === local
        ? {
            ...readShellState,
            archivedThreads: [archived],
            removedAt: new Map([[staleMember.id, 11]]),
          }
        : { ...readShellState, threads: [remoteMember] },
    );
    const firstPage = Array.from({ length: 49 }, (_, index) => ({
      ...member(`other-${index}`),
      settledAt: now,
      group: { ...group, id: "other" },
    }));
    const readPage = vi
      .fn()
      .mockResolvedValueOnce({ threads: [...firstPage, older], snapshotSequence: 10 })
      .mockResolvedValueOnce({ threads: [second, staleMember, archived], snapshotSequence: 10 });
    const result = await readThreadGroup({
      environmentId: local,
      groupId: group.id,
      readShell,
      readPage,
    });
    expect(readShell.mock.calls).toEqual([[local], [local]]);
    expect(readPage.mock.calls).toEqual([
      [local, { settledAt: readShellState.olderSettledBefore }, 50],
      [local, { settledAt: DateTime.formatIso(now), threadId: older.id }, 50],
    ]);
    expect(result).toEqual({ _tag: "Ready", threads: [older, second, archived, first] });
    if (result._tag !== "Ready") throw new Error("Expected loaded group members");
    const move = vi.fn(async () => null);
    await moveThreadGroup({
      groupId: group.id,
      projectId: destination,
      threads: result.threads,
      move,
    });
    expect(move.mock.calls).toEqual([[older], [second], [first]]);
  });

  it("does not return a partial plan if loading older rows fails", async () => {
    expect(
      await readThreadGroup({
        environmentId: local,
        groupId: group.id,
        readShell: () => readShellState,
        readPage: async () => "Could not load page",
      }),
    ).toEqual({ _tag: "Error", message: "Could not load page" });
  });

  it("does not return a plan from a replaced connection", async () => {
    const readShell = vi
      .fn()
      .mockReturnValueOnce(readShellState)
      .mockReturnValueOnce({ ...readShellState, generation: 2 });
    expect(
      await readThreadGroup({
        environmentId: local,
        groupId: group.id,
        readShell,
        readPage: async () => ({ threads: [older], snapshotSequence: 10 }),
      }),
    ).toEqual({ _tag: "Stale" });
  });
});
