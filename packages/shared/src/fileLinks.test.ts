import { describe, expect, it } from "vite-plus/test";
import {
  buildFileLinkParentSuffixByPath,
  parseFileUrlHref,
  splitFilePathPosition,
  resolvePathLinkTarget,
} from "./fileLinks.ts";

describe("buildFileLinkParentSuffixByPath", () => {
  it.each([
    {
      paths: ["", "/", "index.ts", "/repo/src/index.ts"],
      suffixes: [["/repo/src/index.ts", "repo/src"]],
    },
    { paths: ["/repo/a.ts", "/repo/b.ts", "/repo/a.ts"], suffixes: [] },
    {
      paths: ["/repo/src/index.ts", "/repo/test/index.ts"],
      suffixes: [
        ["/repo/src/index.ts", "repo/src"],
        ["/repo/test/index.ts", "repo/test"],
      ],
    },
    {
      paths: ["/repo/a/src/index.ts", "/repo/b/src/index.ts"],
      suffixes: [
        ["/repo/a/src/index.ts", "a/src"],
        ["/repo/b/src/index.ts", "b/src"],
      ],
    },
    {
      paths: ["/a/pkg/src/index.ts", "/b/pkg/src/index.ts"],
      suffixes: [
        ["/a/pkg/src/index.ts", "a/pkg/src"],
        ["/b/pkg/src/index.ts", "b/pkg/src"],
      ],
    },
    {
      paths: ["src/index.ts", "/repo/src/index.ts"],
      suffixes: [
        ["src/index.ts", "src"],
        ["/repo/src/index.ts", "repo/src"],
      ],
    },
    {
      paths: ["/repo//src/index.ts", "/repo/src/index.ts"],
      suffixes: [
        ["/repo//src/index.ts", "repo/src"],
        ["/repo/src/index.ts", "repo/src"],
      ],
    },
    { paths: [String.raw`C:\repo\src\index.ts`, "C:/repo/src/index.ts"], suffixes: [] },
    {
      paths: [String.raw`C:\repo\src\index.ts`, String.raw`D:\repo\src\index.ts`],
      suffixes: [
        ["C:/repo/src/index.ts", "C:/repo/src"],
        ["D:/repo/src/index.ts", "D:/repo/src"],
      ],
    },
    {
      paths: [String.raw`\\one\share\src\index.ts`, String.raw`\\two\share\src\index.ts`],
      suffixes: [
        ["//one/share/src/index.ts", "one/share/src"],
        ["//two/share/src/index.ts", "two/share/src"],
      ],
    },
  ])("preserves suffixes for $paths", ({ paths, suffixes }) => {
    expect([...buildFileLinkParentSuffixByPath(paths)]).toEqual(suffixes);
  });
});

describe("parseFileUrlHref", () => {
  it.each([
    [
      "file:///D:/Programme/t3code/OpenInPicker.tsx#L69",
      "D:/Programme/t3code/OpenInPicker.tsx",
      "#L69",
    ],
    [
      "file://server/share/workspace-image.svg",
      "\\\\server\\share\\workspace-image.svg",
      "",
      "box-node",
    ],
    ["file://localhost/home/me/notes.md", "/home/me/notes.md", ""],
    // GNU `ls --hyperlink` names the machine's own hostname.
    ["file://box-node/var/tmp/report.txt", "/var/tmp/report.txt", "", "Box-Node"],
    ["file://1234/var/tmp/report.txt", "/var/tmp/report.txt", "", "1234"],
    ["file://böx/var/tmp/report.txt", "/var/tmp/report.txt", "", "böx"],
    ["file://server/share/report.txt", "\\\\server\\share\\report.txt", "", "09"],
    ["file://a/share/report.txt", "\\\\a\\share\\report.txt", "", "a#b"],
  ])("parses %s", (href, path, hash, localHostname?: string) => {
    expect(parseFileUrlHref(href, localHostname)).toEqual({ path, hash });
  });
});

describe("splitFilePathPosition", () => {
  it.each([
    ["src/main.ts:12:5", "", { path: "src/main.ts", line: 12, column: 5 }],
    ["src/main.ts", "#L18C2", { path: "src/main.ts", line: 18, column: 2 }],
    ["src/main.ts:3", "#L18C2", { path: "src/main.ts", line: 3 }],
    ["src/main.ts:0", "", { path: "src/main.ts" }],
    ["src/main.ts:42-64", "", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts", "#L42-L64", { path: "src/main.ts", line: 42, endLine: 64 }],
    ["src/main.ts:42-42", "", { path: "src/main.ts", line: 42 }],
  ])("splits %s%s", (path, hash, expected) => {
    expect(splitFilePathPosition(path, hash)).toEqual(expected);
  });
});

describe("resolvePathLinkTarget", () => {
  // regression: #21199 Windows terminal file links resolve against a Windows cwd
  it.each([
    [
      String.raw`src\index.ts:12:7`,
      String.raw`C:\Users\Jane Doe\project`,
      String.raw`C:\Users\Jane Doe\project\src\index.ts:12:7`,
    ],
    [
      String.raw`.\src\index.ts:12`,
      String.raw`\\server\share\project`,
      String.raw`\\server\share\project\.\src\index.ts:12`,
    ],
    ["src/index.ts:12", "/home/jane/project", "/home/jane/project/src/index.ts:12"],
    ["./reports/draft.md:2", "/home/jane/project", "/home/jane/project/reports/draft.md:2"],
  ])("resolves %s using the connected environment cwd %s", (path, cwd, expected) => {
    expect(resolvePathLinkTarget(path, cwd)).toBe(expected);
  });

  it("keeps Windows absolute paths with forward slashes unchanged", () => {
    expect(
      resolvePathLinkTarget("C:/Users/julius/project/src/main.ts:12", "C:\\Users\\julius\\project"),
    ).toBe("C:/Users/julius/project/src/main.ts:12");
  });

  // regression: #19627 Windows home paths match case-insensitively
  it.each([
    ["C:\\users\\alice\\project", "C:\\users\\alice\\notes.md:3"],
    ["C:/uSeRs/alice/project", "C:/uSeRs/alice\\notes.md:3"],
  ])("resolves home paths against the Windows cwd %s", (cwd, expected) => {
    expect(resolvePathLinkTarget("~/notes.md:3", cwd)).toBe(expected);
  });
});

describe("fileLinkLabel", () => {});
