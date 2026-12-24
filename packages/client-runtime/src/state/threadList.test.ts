import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("pins open group members while settled and snoozed members keep their sections", () => {
    const group = { id: "group-a", name: "Projects" };
    const settled = { ...shell("settled", null), group, settledOverride: "settled" as const };
    const settledPin = {
      ...shell("settled-pin", null),
      group,
      settledOverride: "settled" as const,
      pinnedAt: "2026-04-10T11:00:00.000Z",
    };
    const active = { ...shell("active", null), group };
    const sleeping = { ...shell("asleep", "2026-04-12T09:00:00.000Z"), group };
    const pinned = { ...shell("pin", null), group, pinnedAt: "2026-04-10T11:00:00.000Z" };
    const now = "2026-04-10T12:00:00.000Z";
    const groupPins = new Map([[group.id, { orderKey: "b" }]]);
    const allSettled = partitionThreadList({ threads: [settled, settledPin], now, groupPins });
    expect(allSettled.pinnedThreads).toEqual([]);
    expect(allSettled.settledThreads).toEqual(expect.arrayContaining([settled, settledPin]));
    const threads = [settled, settledPin, active, sleeping, pinned];
    const result = partitionThreadList({ threads, now, groupPins });
    expect(result.pinnedThreads).toHaveLength(2);
    expect(result.pinnedThreads).toEqual(expect.arrayContaining([active, pinned]));
    expect(result.snoozedThreads).toEqual([sleeping]);
    expect(result.settledThreads).toEqual(expect.arrayContaining([settled, settledPin]));
    expect(result.settledThreads).toHaveLength(2);
    const unsettled = partitionThreadList({
      threads: [{ ...settled, settledOverride: null }],
      now,
      groupPins,
    });
    expect(unsettled.pinnedThreads.map((thread) => thread.id)).toEqual([settled.id]);
    const released = partitionThreadList({ threads, now });
    expect(released.settledThreads).toEqual(result.settledThreads);
    expect(released.pinnedThreads).toContain(pinned);
    expect(active.pinnedAt).toBeUndefined();
  });

  it("moves working group members to Working until they stop or wait on the user", () => {
    const group = { id: "group-a", name: "Projects" };
    const now = "2026-04-10T12:00:00.000Z";
    const pinnedAt = "2026-04-10T11:00:00.000Z";
    const runner = { ...shell("runner", null), group, remoteWorking: true };
    const pinnedRunner = { ...shell("pinned-runner", null), group, pinnedAt, remoteWorking: true };
    const idle = { ...shell("idle", null), group };
    const groupPins = new Map([[group.id, { orderKey: "b" }]]);
    const ids = (threads: readonly EnvironmentThreadShell[]) => threads.map((thread) => thread.id);
    const partition = (
      threads: readonly EnvironmentThreadShell[],
      input: { groupPins?: typeof groupPins; workingShelfEnabled?: boolean } = {},
    ) => partitionThreadList({ threads, now, workingShelfEnabled: true, ...input });

    const pinnedGroup = partition([runner, pinnedRunner, idle], { groupPins });
    expect(ids(pinnedGroup.workingThreads)).toEqual([runner.id]);
    expect(ids(pinnedGroup.pinnedThreads).toSorted()).toEqual(
      [idle.id, pinnedRunner.id].toSorted(),
    );
    expect(pinnedGroup.activeThreads).toEqual([]);

    const memberPin = partition([runner, pinnedRunner, idle]);
    expect(ids(memberPin.workingThreads)).toEqual([runner.id]);
    expect(ids(memberPin.pinnedThreads).toSorted()).toEqual([idle.id, pinnedRunner.id].toSorted());

    for (const stopped of [
      { ...runner, remoteWorking: false },
      { ...runner, hasPendingApprovals: true },
      { ...runner, hasPendingUserInput: true },
    ]) {
      const back = partition([stopped, idle], { groupPins });
      expect(back.workingThreads).toEqual([]);
      expect(ids(back.pinnedThreads).toSorted()).toEqual([idle.id, runner.id].toSorted());
    }

    const allWorking = partition([runner], { groupPins });
    expect(allWorking.pinnedThreads).toEqual([]);
    expect(ids(allWorking.workingThreads)).toEqual([runner.id]);

    const shelfOff = partition([runner, idle], { groupPins, workingShelfEnabled: false });
    expect(shelfOff.workingThreads).toEqual([]);
    expect(ids(shelfOff.pinnedThreads).toSorted()).toEqual([idle.id, runner.id].toSorted());

    const unpinnedGroup = partition([runner, idle]);
    expect(ids(unpinnedGroup.workingThreads)).toEqual([runner.id]);
    expect(ids(unpinnedGroup.activeThreads)).toEqual([idle.id]);

    for (const stopped of [
      { ...runner, remoteWorking: false },
      { ...runner, hasPendingApprovals: true },
      { ...runner, hasPendingUserInput: true },
    ]) {
      const back = partition([stopped, idle]);
      expect(back.workingThreads).toEqual([]);
      expect(ids(back.activeThreads).toSorted()).toEqual([idle.id, runner.id].toSorted());
    }

    const unpinnedShelfOff = partition([runner, idle], { workingShelfEnabled: false });
    expect(unpinnedShelfOff.workingThreads).toEqual([]);
    expect(ids(unpinnedShelfOff.activeThreads).toSorted()).toEqual([idle.id, runner.id].toSorted());
  });

  it.each(["individual", "group"])(
    "keeps a group tied with another %s pin in place when members move",
    (kind) => {
      const group = { id: "G", name: "Projects" };
      const pinnedAt = "2026-04-10T11:00:00.000Z";
      const other = {
        ...shell("loose", null),
        environmentId: EnvironmentId.make("env-b"),
        pinnedAt,
        pinOrderKey: "m",
        group: kind === "group" ? { id: "H", name: "Other" } : null,
      };
      const groupPins = new Map([[group.id, { orderKey: "m" }]]);
      if (other.group) groupPins.set(other.group.id, { orderKey: "m" });
      const order = (pinOrderKey: string) =>
        partitionThreadList({
          threads: [
            other,
            { ...shell("z", null), group, pinnedAt, pinOrderKey: "x" },
            { ...shell("a", null), group, pinnedAt, pinOrderKey },
          ],
          groupPins,
          now: "2026-04-10T12:00:00.000Z",
        }).pinnedThreads.map((t) => t.id);
      expect(order("b")).toEqual(["a", "z", "loose"]);
      expect(order("z")).toEqual(["z", "a", "loose"]);
    },
  );

  it("moves a pinned group as one block without changing member pins", () => {
    const group = { id: "projects", name: "Projects" };
    const settled = { ...shell("old", null), group, settledOverride: "settled" as const };
    const member = {
      ...shell("member", null),
      group,
      pinnedAt: "2026-04-10T11:00:00.000Z",
      pinOrderKey: "A",
    };
    const other = { ...shell("other", null), pinnedAt: member.pinnedAt, pinOrderKey: "M" };
    const threads = [settled, member, other];
    const ordered = (orderKey: string) =>
      partitionThreadList({
        threads,
        now: "2026-04-10T12:00:00.000Z",
        groupPins: new Map([[group.id, { orderKey }]]),
      }).pinnedThreads;
    expect(ordered("B")).toEqual([member, other]);
    expect(ordered("X")[0]).toBe(other);
    expect(ordered("X")).toEqual([other, member]);
    expect(ordered("X")).not.toContain(settled);
    expect(member.pinOrderKey).toBe("A");
    expect(settled.pinnedAt).toBeUndefined();
  });

  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});
