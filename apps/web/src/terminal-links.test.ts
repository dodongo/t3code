import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  type TerminalBufferLineLike,
} from "./terminal-links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it.each([
    String.raw`src\index.ts:12`,
    String.raw`.\src\index.ts:12:7`,
    String.raw`..\src\index.ts:12`,
    String.raw`C:\Users\Jane\project\index.ts:12`,
    String.raw`\\server\share\index.ts:12`,
  ])("finds Windows path %s", (text) => {
    const line = `error at ${text}: failed`;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start: 9, end: 9 + text.length },
    ]);
  });

  it.each(['"', "'", "`"])("finds paths containing spaces enclosed in %s", (quote) => {
    const text = String.raw`C:\Users\Jane Doe\project\index.ts:12:7`;
    expect(extractTerminalLinks(`see ${quote}${text}${quote}.`)).toEqual([
      { kind: "path", text, start: 5, end: 5 + text.length },
    ]);
    const atText = "src/my contact@support.vue:12:3";
    expect(extractTerminalLinks(`see ${quote}${atText}${quote}.`)).toEqual([
      { kind: "path", text: atText, start: 5, end: 5 + atText.length },
    ]);
  });

  it.each([
    'error: "something went wrong"',
    'error: "something went wrong."',
    "see README.md, Node.js v22 on 127.0.0.1:3000",
    "README.md(42,7): see details",
    "main.cs(42,7): error CS1002: expected semicolon",
    "Connecting to api.example.com:443...",
    "dial tcp: lookup db.internal:5432: no such host",
    "redis.local:6379> PING",
    "postgres@db.internal:5432",
  ])("does not treat prose or unsupported locations as a path: %s", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it("keeps quoted paths and URLs separate without duplicate partial paths", () => {
    const path = String.raw`C:\Jane Doe\index.ts:12`;
    const url = "https://example.com/docs";
    const line = `"${path}" ${url} src/index.ts`;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: path, start: 1, end: 1 + path.length },
      { kind: "url", text: url, start: path.length + 3, end: path.length + 3 + url.length },
      { kind: "path", text: "src/index.ts", start: line.length - 12, end: line.length },
    ]);
  });

  it("trims trailing punctuation from links", () => {
    const line = "(https://example.com/docs), ./src/main.ts:12.";
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "url",
        text: "https://example.com/docs",
        start: 1,
        end: 25,
      },
      {
        kind: "path",
        text: "./src/main.ts:12",
        start: 28,
        end: 44,
      },
    ]);
  });

  it.each([
    ["https://example.com/a(b)c)", "https://example.com/a(b)c"],
    ["https://example.com/(docs)", "https://example.com/(docs)"],
    ["https://example.com/wiki/Dune_(2021)", "https://example.com/wiki/Dune_(2021)"],
    ["https://example.com/docs)}])", "https://example.com/docs)"],
    ["https://example.com/docs):", "https://example.com/docs):"],
    ["/tmp/a[b]c]", "/tmp/a[b]c"],
    ["/tmp/docs)}])", "/tmp/docs)"],
    ["/tmp/docs):", "/tmp/docs"],
    ["/(60)", "/(60)"],
  ])("trims only unbalanced closing delimiters from %s", (raw, text) => {
    expect(extractTerminalLinks(`see ${raw}`)).toEqual([
      { kind: isTerminalUrl(text) ? "url" : "path", text, start: 4, end: 4 + text.length },
    ]);
  });

  it.each([
    "src/żółć.ts:12:7",
    "żółć/main.ts:12",
    String.raw`żółć\main.ts:12`,
    "src/cafe\u0301.ts:12",
    "src/𐐀.ts:12",
    "src/app/[id]/page.tsx:3:10",
    "src/routes/(app)/+page.svelte:12:4",
    "src/routes/(app)/+page@.svelte:12:3",
    "src/contact@support.vue:12:3",
    String.raw`src\contact@support.ts:12:3`,
    "src/équipe@home.ts:12:3",
    "src/foo$contact@support.ts:12:3",
    "node_modules/.pnpm/react@18.3.1/node_modules/react/index.js:12:5",
    "app/routes/posts.$id.tsx:5",
    "main.c:1:25",
    "page.test.tsx:5:3",
    "foo$bar.ts:12:3",
    "+page.svelte:12:4",
    "contact@support.ts:12:3",
  ])("keeps the complete relative path %s", (text) => {
    expect(extractTerminalLinks(`see ${text} for details`)).toEqual([
      { kind: "path", text, start: 4, end: 4 + text.length },
    ]);
  });

  it.each([
    ["./src/a.js:1:function inner() {", "./src/a.js:1:function", "./src/a.js:1"],
    ["./src/a.js:4:1:function outer() {", "./src/a.js:4:1:function", "./src/a.js:4:1"],
    ["/app/top.rb:2:in `f': boom (RuntimeError)", "/app/top.rb:2:in", "/app/top.rb:2"],
    ["./data.csv:5:2024-01-01 ok", "./data.csv:5:2024-01-01", "./data.csv:5"],
    ["./src/a.js:7:process.exit(1)", "./src/a.js:7:process.exit(1)", "./src/a.js:7"],
    [
      "/var/lib/bluetooth/AA:BB:CC:11:22:DD",
      "/var/lib/bluetooth/AA:BB:CC:11:22:DD",
      "/var/lib/bluetooth/AA:BB:CC:11:22",
    ],
  ])("keeps %s whole and offers its location as the fallback", (line, text, fallback) => {
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text,
        start: 0,
        end: text.length,
        fallback: { text: fallback, end: fallback.length },
      },
    ]);
  });

  it.each([
    [
      "/app/src/Program.cs(12,5): error CS1002: ; expected",
      "/app/src/Program.cs(12,5)",
      "/app/src/Program.cs:12:5",
    ],
    [
      String.raw`C:\app\UnitTest1.cs(12): error VSTEST1: Assert.True() Failure`,
      String.raw`C:\app\UnitTest1.cs(12)`,
      String.raw`C:\app\UnitTest1.cs:12`,
    ],
    [
      "#0 /var/www/html/index.php(110): handle()",
      "/var/www/html/index.php(110)",
      "/var/www/html/index.php:110",
    ],
  ])("offers the parenthesized location in %s as the fallback", (line, text, fallback) => {
    const start = line.indexOf(text);
    const end = start + text.length;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end, fallback: { text: fallback, end } },
    ]);
  });

  it("finds Windows absolute paths with forward slashes", () => {
    const line = "see C:/Users/someone/project/src/file.ts:42 for details";
    const path = "C:/Users/someone/project/src/file.ts:42";
    const start = line.indexOf(path);
    expect(extractTerminalLinks(line)).toEqual([
      {
        kind: "path",
        text: path,
        start,
        end: start + path.length,
      },
    ]);
  });

  it.each([
    ["./main.go:10:5: undefined: x", "./main.go:10:5"],
    ["/home/dev/app/src/main.c:10:5: error: expected ';'", "/home/dev/app/src/main.c:10:5"],
    ["C:\\dev\\app\\src\\main.c:10:5: error: expected ';'", "C:\\dev\\app\\src\\main.c:10:5"],
    ["wrote ./out/report.txt:", "./out/report.txt"],
  ])("drops the colon that ends a compiler diagnostic location in %s", (line, text) => {
    const start = line.indexOf(text);
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text, start, end: start + text.length },
    ]);
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });
});

describe("resolvePathLinkTarget", () => {
  it.each([
    ["src/main.ts", "/repo/src/main.ts"],
    ["/repo/src/main.ts", "/repo/src/main.ts"],
    [String.raw`C:\repo\src\main.ts`, String.raw`C:\repo\src\main.ts`],
    ["app/(auth)/page.tsx", "/repo/app/(auth)/page.tsx"],
  ])("preserves a TypeScript compiler location on %s", (path, target) => {
    const text = `${path}(42,7)`;
    const links = extractTerminalLinks(`${text}: error TS2322: Type mismatch`);
    expect(links).toEqual([{ kind: "path", text: `${path}:42:7`, start: 0, end: text.length }]);
    expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe(`${target}:42:7`);
  });

  it.each([
    [String.raw`PS C:\dev\folder (42,7)> `, String.raw`C:\dev\folder (42,7)`],
    ["/tmp/report(42,7)", "/tmp/report(42,7)"],
    ["src/Program.cs(3,10): error CS1002: x", "/repo/src/Program.cs"],
  ])("preserves existing path targets in %s", (line, target) => {
    const [link] = extractTerminalLinks(line);
    expect(resolveTerminalLinkTarget(link?.text ?? "", "/repo")).toBe(target);
  });
});
