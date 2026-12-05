import { describe, expect, it } from "vite-plus/test";

import { diskChange } from "./WorkflowDefinitionEditor.logic";

describe("diskChange", () => {
  it.each([
    [
      "a clean editor follows the file",
      { source: "B", baseline: "A", dirty: false, saving: null },
      "follow",
    ],
    [
      "edits over a change are stale",
      { source: "B", baseline: "A", dirty: true, saving: null },
      "stale",
    ],
    [
      "the file it already holds is nothing",
      { source: "A", baseline: "A", dirty: true, saving: null },
      "ignore",
    ],
    [
      "the save's own text is nothing",
      { source: "C", baseline: "A", dirty: true, saving: "C" },
      "ignore",
    ],
    // The disk went A → B → A while C was being saved: back at the baseline, but not what was saved.
    [
      "a change back to the baseline during a save is stale",
      { source: "A", baseline: "A", dirty: true, saving: "C" },
      "stale",
    ],
  ] as const)("%s", (_, input, expected) => {
    expect(diskChange(input)).toBe(expected);
  });
});
