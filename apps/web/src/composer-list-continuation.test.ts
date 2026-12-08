import { describe, expect, it } from "vite-plus/test";

import {
  listContinuationForEnter,
  listIndentForTab,
  listOutdentForTab,
  nextOrderedMarkerText,
} from "./composer-list-continuation";

function applyEdit(value: string, edit: { start: number; end: number; replacement: string }) {
  return value.slice(0, edit.start) + edit.replacement + value.slice(edit.end);
}

describe("composer list continuation", () => {
  it("continues bullets and keeps indentation", () => {
    expect(applyEdit("- foo", listContinuationForEnter("- foo", 5)!)).toBe("- foo\n- ");
    expect(applyEdit("  * foo", listContinuationForEnter("  * foo", 7)!)).toBe("  * foo\n  * ");
  });

  it("continues tasks unchecked", () => {
    expect(applyEdit("- [x] done", listContinuationForEnter("- [x] done", 10)!)).toBe(
      "- [x] done\n- [ ] ",
    );
  });

  it("splits mid-line items", () => {
    expect(applyEdit("1. foobar", listContinuationForEnter("1. foobar", 5)!)).toBe(
      "1. fo\n2. obar",
    );
  });

  it("exits the list on an empty item", () => {
    expect(applyEdit("1. foo\n2. ", listContinuationForEnter("1. foo\n2. ", 10)!)).toBe("1. foo\n");
    expect(applyEdit("- ", listContinuationForEnter("- ", 2)!)).toBe("");
    expect(applyEdit("1)\t", listContinuationForEnter("1)\t", 3)!)).toBe("");
    expect(applyEdit("- [ ] ", listContinuationForEnter("- [ ] ", 6)!)).toBe("");
    expect(applyEdit("* [ ] ", listContinuationForEnter("* [ ] ", 6)!)).toBe("");
    expect(applyEdit("1. [x] a\n2. [ ] ", listContinuationForEnter("1. [x] a\n2. [ ] ", 16)!)).toBe(
      "1. [x] a\n",
    );
  });

  it("lifts an empty nested item one level per press before leaving the list", () => {
    let value = "1. parent\n   1. child\n      1. ";
    for (const expected of [
      "1. parent\n   1. child\n   2. ",
      "1. parent\n   1. child\n2. ",
      "1. parent\n   1. child\n",
    ]) {
      value = applyEdit(value, listContinuationForEnter(value, value.length)!);
      expect(value).toBe(expected);
    }
  });
});

describe("composer list indentation", () => {
  // regression: #17124 Tab must nest a numbered item at its parent's content column
  it.each([
    ["1. parent\n2. child", "1. parent\n   1. child"],
    ["10. parent\n11. child", "10. parent\n    1. child"],
  ])("nests %j as a first child and keeps the caret on its text", (value, expected) => {
    const cursor = value.lastIndexOf("child") + 2;
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.lastIndexOf("child") + 2);
  });

<<<<<<< HEAD
  it.each(["- parent\n- child", "1. parent\n2. child"])(
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it("continues the numbering of an existing nested sibling", () => {
    const value = "1. parent\n   1. first\n2. second";
    const edit = listIndentForTab(value, value.length, value.length)!;
    expect(applyEdit(value, edit)).toBe("1. parent\n   1. first\n   2. second");
  });

  it.each([
    ["1. a\n2. b\n3. c\n4. d", "1. a\n   1. b\n2. c\n3. d"],
    ["1. a\n2. b\n3) c", "1. a\n   1. b\n3) c"],
    ["1. a\n2. b\n   - x\n3. c", "1. a\n   1. b\n   - x\n2. c"],
  ])("renumbers following siblings when indenting %j to %j", (value, expected) => {
    const cursor = value.indexOf("b");
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.indexOf("b"));
  });

  it.each(["- parent\n- child", "1. parent\n2. child", "1. a\n2. child\n3. c", "  7. child"])(
=======
  it.each([
    ["1. a\n2. b\n3. c\n4. d", "1. a\n   1. b\n2. c\n3. d"],
    ["1. a\n2. b\n3) c", "1. a\n   1. b\n3) c"],
    ["1. a\n2. b\n   - x\n3. c", "1. a\n   1. b\n   - x\n2. c"],
  ])("renumbers following siblings when indenting %j to %j", (value, expected) => {
    const cursor = value.indexOf("b");
    const edit = listIndentForTab(value, cursor, cursor)!;
    expect(applyEdit(value, edit)).toBe(expected);
    expect(edit.cursorAfter).toBe(expected.indexOf("b"));
  });

  it.each(["- parent\n- child", "1. parent\n2. child", "1. a\n2. child\n3. c", "  7. child"])(
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
    "undoes Tab on %j with Shift+Tab and keeps the caret on its text",
    (value) => {
      const cursor = value.lastIndexOf("child") + 2;
      const nest = listIndentForTab(value, cursor, cursor)!;
      const nested = applyEdit(value, nest);
      const edit = listOutdentForTab(nested, nest.cursorAfter, nest.cursorAfter)!;
      expect(applyEdit(nested, edit)).toBe(value);
      expect(edit.cursorAfter).toBe(cursor);
    },
  );
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)

  it.each([
    ["1. a\n   1. b\n2. c", "1. a\n2. b\n3. c"],
    ["- a\n  5. b", "- a\n5. b"],
  ])("outdents %j to %j and renumbers only within the parent's list", (value, expected) => {
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("b"))!;
    expect(applyEdit(value, edit)).toBe(expected);
  });

  it("leaves a top-level item alone", () => {
    expect(listOutdentForTab("- item", 6, 6)).toBeNull();
  });
=======

  it.each([
    ["1. a\n   1. b\n2. c", "1. a\n2. b\n3. c"],
    ["- a\n  5. b", "- a\n5. b"],
  ])("outdents %j to %j and renumbers only within the parent's list", (value, expected) => {
    const edit = listOutdentForTab(value, value.indexOf("b"), value.indexOf("b"))!;
    expect(applyEdit(value, edit)).toBe(expected);
  });
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
});

describe("nextOrderedMarkerText", () => {
  it.each([
    ["1.", "2."],
    ["1)", "2)"],
  ])("counts %s up to %s", (marker, expected) => {
    expect(nextOrderedMarkerText(marker)).toBe(expected);
  });
});

describe("composer list renumbering", () => {
  // regression: #14332 continuing a numbered list must renumber following items only up to the list boundary
  it.each([
    ["a blank line", ""],
    ["a different delimiter", "1) other list"],
  ])("stops renumbering at %s", (_label, boundary) => {
    const value = `1. a\n2. b\n${boundary}\n3. untouched`;
    const edit = listContinuationForEnter(value, value.indexOf("\n"))!;
    expect(applyEdit(value, edit)).toBe(`1. a\n2. \n3. b\n${boundary}\n3. untouched`);
  });
});
