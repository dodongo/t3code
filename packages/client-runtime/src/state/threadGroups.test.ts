import { describe, expect, it } from "vite-plus/test";

import type { ThreadListSection } from "./threadList.ts";
import { threadGroupCollapsed, toggleThreadGroupCollapse } from "./threadGroups.ts";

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
