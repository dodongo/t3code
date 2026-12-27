import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { ThreadListSection } from "./threadList.ts";
import {
  createThreadGroupDestinationsCache,
  threadGroupCollapsed,
  threadGroupDestinations,
  toggleThreadGroupCollapse,
} from "./threadGroups.ts";

describe("thread group collapse", () => {
  const sections: readonly ThreadListSection[] = [
    "pinned",
    "active",
    "working",
    "snoozed",
    "settled",
  ];
  const collapsedAfterToggling = (toggledSection: ThreadListSection) =>
    Object.fromEntries(
      sections.map((section) => [
        section,
        threadGroupCollapsed(
          section,
          "group-a",
          new Set(toggleThreadGroupCollapse([], toggledSection, "group-a")),
        ),
      ]),
    );

  it("shares Pinned and Active state and keeps every other section independent", () => {
    const untouched = { working: false, snoozed: true, settled: true };
    expect(collapsedAfterToggling("pinned")).toEqual({ pinned: true, active: true, ...untouched });
    expect(collapsedAfterToggling("active")).toEqual({ pinned: true, active: true, ...untouched });
    expect(collapsedAfterToggling("working")).toEqual({
      pinned: false,
      active: false,
      working: true,
      snoozed: true,
      settled: true,
    });
    expect(collapsedAfterToggling("snoozed")).toEqual({
      pinned: false,
      active: false,
      working: false,
      snoozed: false,
      settled: true,
    });
  });

  it("toggles a group back and keeps at most 200 saved keys", () => {
    expect(
      toggleThreadGroupCollapse(toggleThreadGroupCollapse([], "working", "g"), "working", "g"),
    ).toEqual([]);
    const full = Array.from({ length: 200 }, (_, index) => `group-${index}`);
    const next = toggleThreadGroupCollapse(full, "pinned", "new");
    expect(next).toHaveLength(200);
    expect(next.at(-1)).toBe("new");
    expect(next[0]).toBe("group-1");
  });
});

describe("threadGroupDestinations", () => {
  it("offers a new thread only where one can start, and names machines when they differ", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const offline = EnvironmentId.make("offline");
    const web = ProjectId.make("web");
    const destinations = (members: ReadonlyArray<readonly [EnvironmentId, string]>) =>
      threadGroupDestinations({
        members: members.map(([environmentId, projectId]) => ({
          environmentId,
          projectId: ProjectId.make(projectId),
        })),
        // The offline machine and the archived project take no new thread.
        projectLabel: ({ environmentId, projectId }) =>
          environmentId === offline || projectId === "archived" ? null : `Project ${projectId}`,
        environmentLabel: (environmentId) => `Machine ${environmentId}`,
      });

    // One place to start: the menu item opens its draft with no submenu.
    expect(
      destinations([
        [local, "web"],
        [local, "web"],
        [offline, "web"],
        [local, "archived"],
      ]),
    ).toEqual([
      {
        projectRef: { environmentId: local, projectId: web },
        projectLabel: "Project web",
        environmentLabel: null,
      },
    ]);
    expect(
      destinations([
        [local, "web"],
        [remote, "web"],
      ]).map((destination) => `${destination.projectLabel} on ${destination.environmentLabel}`),
    ).toEqual(["Project web on Machine local", "Project web on Machine remote"]);
  });

  it("keeps a group's destinations while they stay the same", () => {
    const local = EnvironmentId.make("local");
    const member = (groupId: string, projectId: string, archivedAt: string | null = null) => ({
      group: { id: groupId, name: groupId },
      archivedAt,
      environmentId: local,
      projectId: ProjectId.make(projectId),
    });
    const read = createThreadGroupDestinationsCache();
    const options = {
      projectLabel: ({ projectId }: { projectId: string }) => `Project ${projectId}`,
      environmentLabel: () => null,
    };
    const first = read({ ...options, threads: [member("A", "web"), member("B", "api")] });
    // A new member in an existing project, and a change to another group, keep A's array.
    const second = read({
      ...options,
      threads: [member("A", "web"), member("A", "web"), member("B", "docs")],
    });
    expect(second("A")).toBe(first("A"));
    expect(second("B").map((destination) => destination.projectLabel)).toEqual(["Project docs"]);
    // Archived members offer no destination.
    expect(read({ ...options, threads: [member("A", "web", "2026-01-01")] })("A")).toEqual([]);
  });
});
