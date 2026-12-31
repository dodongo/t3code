import { assert, describe, it } from "@effect/vitest";

import {
  forkTestFiles,
  gateSelections,
  sharedForkTests,
  onlyPattern,
  readSlowTests,
  readSyncSkips,
  skipPattern,
  testEnvironment,
  upstreamTestFilesForChanges,
} from "./fork-tests.ts";

describe("testEnvironment", () => {
  it("removes ambient GitHub credentials without changing the parent environment", () => {
    const token = "fixture-token";
    const inherited = {
      PATH: "fixture-path",
      GH_TOKEN: token,
      GITHUB_TOKEN: token,
      GH_ENTERPRISE_TOKEN: token,
      GITHUB_ENTERPRISE_TOKEN: token,
    };
    assert.deepEqual(testEnvironment(inherited), { PATH: "fixture-path" });
    assert.equal(inherited.GITHUB_TOKEN, token);
  });
});

it("selects fork registrations inside shared files, not neighboring upstream tests or quoted code", () => {
  const source = [
    'it("upstream", run);',
    'it.effect("rejects missing and empty delegate_task userWords", run);',
    "it.effect.each([",
    "  [1], [2],",
    '])("replays %s", run);',
    'const fixture = `it("fixture", run);`;',
    "const helper = (test) => test(state).pipe(provide);",
    'it("upstream too", run);',
    'realTest(it.effect)("spawns", run);',
    "realTest(it.effect.each([",
    "  [1],",
    ']))("spawns %s", run);',
    'realTest(it.effect)("upstream spawn", run);',
  ].join("\n");
  const diff = [
    "+++ b/McpHttpServer.test.ts",
    "@@ -1,0 +2,6 @@",
    "@@ -2,0 +9,4 @@",
    "+++ b/apps/web/src/Chat.browser.test.tsx",
    "@@ -0,0 +3 @@",
    "+++ b/apps/web/src/parser.browser.unit.test.ts",
    "@@ -0,0 +2 @@",
    "+++ b/apps/mobile/src/stream.browser.test.ts",
    "@@ -0,0 +2 @@",
    "+++ b/tool.contract.test.ts",
    "@@ -1,0 +2 @@",
  ].join("\n");
  assert.deepEqual(
    sharedForkTests(diff, () => source),
    {
      locations: [
        ...[2, 5, 9, 12].map((line) => `McpHttpServer.test.ts:${line}`),
        "apps/web/src/parser.browser.unit.test.ts:2",
        "apps/mobile/src/stream.browser.test.ts:2",
      ],
      browserFiles: ["apps/web/src/Chat.browser.test.tsx"],
      browserPatterns: ["replays .*"],
    },
  );
});

describe("gateSelections", () => {
  const files = ["apps/server/src/a.test.ts", "apps/web/src/b.browser.test.tsx"];
  const shared = {
    locations: ["apps/server/src/c.test.ts:4"],
    browserFiles: ["apps/web/src/d.browser.test.tsx"],
    browserPatterns: ["opens", "closes"],
  };

  it("runs no browser test before a push", () => {
    assert.deepEqual(gateSelections(false, files, shared), [
      ["--tagsFilter=!real", "apps/server/src/a.test.ts", "apps/server/src/c.test.ts:4"],
    ]);
  });

  it("runs every browser test after landing, whatever its tags", () => {
    assert.deepEqual(gateSelections(true, files, shared), [
      ["--tagsFilter=real", "apps/server/src/a.test.ts", "apps/server/src/c.test.ts:4"],
      ["apps/web/src/b.browser.test.tsx"],
      ["apps/web/src/d.browser.test.tsx", "-t", "opens|closes"],
    ]);
  });
});

describe("forkTestFiles", () => {
  it("keeps added and renamed test files and drops contract tests and other changes", () => {
    const nameStatus = [
      ["A", "apps/server/src/fork/b.test.ts"],
      ["A", "apps/server/src/fork/helper.ts"],
      ["R100", "apps/web/old.test.tsx", "apps/web/src/new.browser.test.tsx"],
      ["A", "apps/server/src/fork/a.integration.test.ts"],
      ["A", "packages/provider-pi/src/server/adapter.contract.test.ts"],
    ]
      .flat()
      .map((field) => `${field}\0`)
      .join("");
    assert.deepEqual(forkTestFiles(nameStatus), [
      "apps/server/src/fork/a.integration.test.ts",
      "apps/server/src/fork/b.test.ts",
      "apps/web/src/new.browser.test.tsx",
    ]);
  });

  it("fails on a truncated rename entry", () => {
    assert.throws(() => forkTestFiles("R100\0apps/web/old.test.tsx\0"), "Truncated");
  });
});

describe("upstreamTestFilesForChanges", () => {
  const upstream = [
    "apps/server/src/Foo.ts",
    "apps/server/src/Foo.test.ts",
    "apps/server/src/Foo.integration.test.ts",
    "apps/server/src/FooBar.test.ts",
    "apps/server/src/Foo.contract.test.ts",
    "apps/server/src/nested/Foo.test.ts",
    "apps/web/src/Bar.test.tsx",
    "apps/web/src/Baz.browser.test.tsx",
  ];

  it("selects upstream tests beside each modified source and modified upstream tests", () => {
    assert.deepEqual(
      upstreamTestFilesForChanges(
        ["apps/server/src/Foo.ts", "apps/web/src/Baz.browser.test.tsx", "README.md"],
        upstream,
      ),
      [
        "apps/server/src/Foo.integration.test.ts",
        "apps/server/src/Foo.test.ts",
        "apps/web/src/Baz.browser.test.tsx",
      ],
    );
  });

  it("leaves out contract tests even when the fork modified them", () => {
    assert.deepEqual(
      upstreamTestFilesForChanges(["apps/server/src/Foo.contract.test.ts"], upstream),
      [],
    );
  });
});

describe("skipPattern", () => {
  it("matches every test name except the skipped ones", () => {
    const pattern = new RegExp(
      skipPattern([{ file: "a.test.ts", test: "fails (on macOS)", reason: "upstream" }]),
    );
    assert.isFalse(pattern.test("suite fails (on macOS)"));
    assert.isFalse(pattern.test("suite\nwith a multiline name fails (on macOS)"));
    assert.isTrue(pattern.test("suite passes"));
    assert.isTrue(pattern.test("suite\nwith a multiline name passes"));
  });
});

describe("readSlowTests", () => {
  const raw = '[{"file":"a.test.ts","tests":["keeps (this) one"]}]';

  it("selects only the listed tests", () => {
    const pattern = new RegExp(onlyPattern(readSlowTests(raw, () => 'it("keeps (this) one")')));
    assert.isTrue(pattern.test("suite keeps (this) one"));
    assert.isFalse(pattern.test("suite another"));
  });

  it("fails when a listed test is gone", () => {
    assert.throws(() => readSlowTests(raw, () => 'it("renamed")'), "keeps (this) one");
  });

  it("accepts a file that is skipped whole", () => {
    assert.deepEqual(
      readSlowTests('[{"file":"a.test.ts","tests":[]}]', () => ""),
      [{ file: "a.test.ts", tests: [] }],
    );
  });

  it("fails on a malformed list", () => {
    assert.throws(() => readSlowTests('[{"file":"a.test.ts"}]', () => ""), "must be an array");
  });
});

describe("readSyncSkips", () => {
  it("rejects an entry without a reason", () => {
    assert.throws(() => readSyncSkips('[{"file":"a.test.ts","test":"x"}]'));
  });
});
