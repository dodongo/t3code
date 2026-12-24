import * as NodeAssert from "node:assert/strict";

import { CodexSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, it } from "vite-plus/test";

import {
  codexAppServerArgs,
  codexExecLaunchArgs,
  codexInstanceLaunchEnvironment,
  codexModelCatalogOverrides,
  resolveCodexLaunchArgs,
} from "./codexLaunchArgs.ts";

const decodeCodexSettings = Schema.decodeUnknownSync(CodexSettings);

describe("codexInstanceLaunchEnvironment", () => {
  it("keeps delegated environment out of the shared Stack app-server only", () => {
    const environment = {
      HOME: "/home/test",
      PI_SUBAGENT_PROFILE: "reviewer",
      PI_SUBAGENT_DENIED_SKILLS: '["test"]',
      GIT_REPO_DELEGATE: "1",
      T3CODE_CODEX_LAUNCH_ARGS: "--oss",
    };
    NodeAssert.deepEqual(codexInstanceLaunchEnvironment("codex-stack", environment), {
      HOME: environment.HOME,
      T3CODE_CODEX_LAUNCH_ARGS: "",
    });
    NodeAssert.equal(codexInstanceLaunchEnvironment("codex", environment), environment);
  });
});

describe("codexAppServerArgs", () => {
  it.each([
    {
      name: "preserves escaped TOML quotes in config values",
      launchArgs: String.raw`--config model=\"gpt-6.1-sol\" --strict-config`,
      version: "0.167.0",
      expected: ["--config", 'model="gpt-6.1-sol"', "--strict-config"],
    },
    {
      name: "lets launch args override the unload delay",
      launchArgs: "-c thread_unload_delay_secs=1800",
      expected: ["-c", "thread_unload_delay_secs=1800"],
    },
    {
      name: "preserves an escaped trailing space in saved launch arguments",
      launchArgs: "--cloud-skills-snapshot /tmp/skills.json\\ ",
      expected: ["--cloud-skills-snapshot", "/tmp/skills.json "],
    },
    {
      name: "drops unescaped Unicode padding around saved launch arguments",
      launchArgs: "\u00a0--strict-config\u00a0",
      version: "0.167.0",
      expected: ["--strict-config"],
    },
    {
      name: "preserves an escaped trailing space in the environment override",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: "--cloud-skills-snapshot skills.json\\ " },
      expected: ["--cloud-skills-snapshot", "skills.json "],
    },
    {
      name: "uses configured arguments when the environment override is blank",
      launchArgs: "--strict-config",
      environment: { T3CODE_CODEX_LAUNCH_ARGS: " \t " },
      version: "0.167.0",
      expected: ["--strict-config"],
    },
  ])("asks Codex to unload unsubscribed threads immediately and $name", (row) => {
    const settings = decodeCodexSettings({ launchArgs: row.launchArgs });
    const launchArgs = resolveCodexLaunchArgs(settings.launchArgs, row.environment ?? {});
    NodeAssert.deepStrictEqual(codexAppServerArgs(launchArgs, row.version), [
      "app-server",
      "-c",
      "thread_unload_delay_secs=0",
      ...row.expected,
    ]);
  });
});

describe("codexModelCatalogOverrides", () => {
  it("finds static catalog overrides without collapsing duplicates", () => {
    NodeAssert.deepStrictEqual(
      codexModelCatalogOverrides(
        `-c model=gpt-5 --config='model_catalog_json="/tmp/Stack A.json"' -c'model_catalog_json="/tmp/Stack B.json"'`,
      ),
      ['model_catalog_json="/tmp/Stack A.json"', 'model_catalog_json="/tmp/Stack B.json"'],
    );
  });

  it("ignores catalog names that are not configuration overrides", () => {
    NodeAssert.deepStrictEqual(
      codexModelCatalogOverrides("--enable model_catalog_json -c model_catalog_json_backup=true"),
      [],
    );
  });
});

describe("codexExecLaunchArgs", () => {
  it("keeps shared codex flags and omits app-server-only flags", () => {
    NodeAssert.deepStrictEqual(
      codexExecLaunchArgs('--strict-config --enable foo --listen off --config model="gpt 5"'),
      ["--strict-config", "--enable", "foo", "--config", "model=gpt 5"],
    );
  });
});
