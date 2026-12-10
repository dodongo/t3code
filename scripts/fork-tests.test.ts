import { assert, describe, it } from "@effect/vitest";

import { forkTestFiles, testEnvironment } from "./fork-tests.ts";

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
