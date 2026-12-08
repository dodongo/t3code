import { describe, expect, it } from "vite-plus/test";
import { pruneBlocker, type PruneFacts } from "./eligibility.ts";

const idle: PruneFacts = {
  updatedAt: 0,
  pinned: false,
  runStatuses: ["completed", "failed", "cancelled", "interrupted", "rolled_back"],
  queuedInput: false,
  pendingBackground: false,
  pendingRequest: false,
  scheduled: false,
};

describe(pruneBlocker, () => {
  it("accepts idle threads with terminal history", () => expect(pruneBlocker(idle, 1)).toBeNull());
  it("keeps deleted threads out of selection", () => expect(pruneBlocker(null, 1)).toBe("deleted"));
  it.each([
    [{ updatedAt: 1 }, "recent"],
    [{ pinned: true }, "pinned"],
    [{ runStatuses: ["running"] }, "active-run"],
    [{ queuedInput: true }, "queued-input"],
    [{ pendingBackground: true }, "background-work"],
    [{ pendingRequest: true }, "runtime-request"],
    [{ scheduled: true }, "scheduled-task"],
  ] as const)("keeps a thread for %j (%s)", (state, reason) => {
    expect(pruneBlocker({ ...idle, ...state }, 1)).toBe(reason);
  });
});
