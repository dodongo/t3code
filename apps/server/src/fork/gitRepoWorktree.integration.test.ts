import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProcessRunner, ProcessSpawnError, layer as processRunnerLayer } from "../processRunner.ts";
import { makePrepareDelegationWorkspace } from "./gitRepoWorktree.ts";

const parentThreadId = ThreadId.make("parent");
const environmentId = EnvironmentId.make("environment");
const profile = {
  model: "openai:test",
  checkout: "shared",
  deniedSkills: [],
  gitRepoWorktree: true,
} as const;

function exercise(
  scenario:
    | "disabled"
    | "missing"
    | "unlocked"
    | "dirty"
    | "failure"
    | "parent-symlink"
    | "wrong-owner"
    | "success"
    | "runner-error"
    | "no-exit"
    | "unusable"
    | "collision",
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { run } = yield* ProcessRunner;
      const root = yield* fs.makeTempDirectoryScoped();
      const parent = yield* fs.realPath(root);
      const bin = path.join(parent, "bin");
      const log = path.join(parent, "commands");
      const state = path.join(parent, "state");
      const cwd = path.join(parent, "checkout");
      const child = path.join(parent, "child");
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(cwd);
      const script = path.join(bin, "git-repo");
      yield* fs.writeFileString(
        script,
        `#!/bin/sh
[ "\${T3CODE_THREAD_ID+x}" != x ] || exit 2
printf '%s\\n' "$GIT_REPO_OWNER" "$@" >> "$TEST_REPO_LOG"
if [ "$1" = start ]; then
  [ "$(cat "$TEST_REPO_OWNERS/$GIT_REPO_OWNER")" = "$(printf 'parent\\nenvironment')" ] || { echo 'owner mapping missing before start' >&2; exit 4; }
  [ "$TEST_REPO_SCENARIO" != failure ] || { echo 'start refused' >&2; exit 3; }
  [ "$TEST_REPO_SCENARIO" != unusable ] || { echo 'not a path'; exit 0; }
  if [ "$TEST_REPO_SCENARIO" = parent-symlink ]; then
    ln -s "$TEST_REPO_PARENT" "$TEST_REPO_CHILD" || exit 5
  else
    git worktree add --quiet --detach "$TEST_REPO_CHILD" HEAD || exit 6
    owner="$GIT_REPO_OWNER"
    [ "$TEST_REPO_SCENARIO" != wrong-owner ] || owner="$GIT_REPO_OWNER-other"
    git worktree lock --reason "owner=$owner claimed=42 change=test" "$TEST_REPO_CHILD" || exit 7
  fi
  printf '%s\n' 'created child' "$TEST_REPO_CHILD"
fi
`,
      );
      yield* fs.chmod(script, 0o755);
      const host = yield* HostProcess.Environment;
      const ownerDirectory = path.join(state, "t3-code", "git-repo-owners");
      const env = {
        PATH: `${bin}:${host.PATH ?? ""}`,
        T3CODE_THREAD_ID: "do-not-inherit",
        XDG_STATE_HOME: state,
        TEST_REPO_LOG: log,
        TEST_REPO_SCENARIO: scenario,
        TEST_REPO_CHILD: child,
        TEST_REPO_PARENT: cwd,
        TEST_REPO_OWNERS: ownerDirectory,
      };
      for (const args of [
        ["init", "--quiet"],
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "base",
        ],
        ["worktree", "add", "--quiet", "--detach", cwd],
        ...(scenario === "unlocked"
          ? []
          : [["worktree", "lock", "--reason", "owner=parent-owner claimed=42 change=test", cwd]]),
      ]) {
        const result = yield* run({ command: "git", args, cwd: parent });
        expect(result.code, result.stderr).toBe(0);
      }
      if (scenario === "dirty") yield* fs.writeFileString(path.join(cwd, "dirty"), "untracked");
      const id = yield* Random.nextIntBetween(0, 0xffffffff).pipe(
        Random.withSeed("worktree-owner"),
      );
      const mappedOwner = `child-${id.toString(16).padStart(8, "0")}`;
      const ownerFile = path.join(ownerDirectory, mappedOwner);
      if (scenario === "collision") {
        yield* fs.makeDirectory(ownerDirectory, { recursive: true });
        yield* fs.writeFileString(ownerFile, "existing mapping");
      }
      const prepare = yield* makePrepareDelegationWorkspace.pipe(
        Effect.provideService(ProcessRunner, {
          run: (input) => {
            if (input.command !== "env") return run({ ...input, env });
            if (scenario === "runner-error") {
              return Effect.fail(
                new ProcessSpawnError({ command: "env", argumentCount: 0, cause: "test" }),
              );
            }
            if (scenario === "no-exit") {
              return run({ ...input, env }).pipe(
                Effect.map((result) => ({ ...result, code: null })),
              );
            }
            return run({ ...input, env });
          },
        }),
      );
      const outcome = yield* Effect.result(
        prepare({
          profile: scenario === "disabled" ? undefined : profile,
          cwd: scenario === "missing" || scenario === "disabled" ? undefined : cwd,
          parentThreadId,
        }).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Random.withSeed("worktree-owner"),
        ),
      );
      if (outcome._tag === "Failure") {
        expect(yield* fs.exists(log)).toBe(
          ["failure", "no-exit", "unusable", "parent-symlink", "wrong-owner"].includes(scenario),
        );
        if (
          [
            "failure",
            "runner-error",
            "no-exit",
            "unusable",
            "parent-symlink",
            "wrong-owner",
          ].includes(scenario)
        ) {
          expect(yield* fs.readFileString(ownerFile)).toBe("parent\nenvironment\n");
        }
        if (scenario === "collision")
          expect(yield* fs.readFileString(ownerFile)).toBe("existing mapping");
        return outcome.failure.message;
      }
      if (scenario === "disabled") {
        expect(outcome.success).toBeUndefined();
        expect(yield* fs.exists(log)).toBe(false);
        return;
      }
      const prepared = outcome.success;
      if (prepared === undefined) throw new Error("Expected a prepared worktree");
      expect(prepared.cwd).toBe(child);
      const before = yield* fs.readFileString(log);
      const owner = before.split("\n")[0]!;
      expect(owner).toMatch(/^child-[0-9a-f]{8}$/);
      const head = (yield* run({
        command: "git",
        args: ["rev-parse", "HEAD"],
        cwd,
      })).stdout.trim();
      expect(before.trimEnd().split("\n")).toEqual([
        owner,
        "start",
        `agent/${owner}`,
        "--repo",
        cwd,
        "--from",
        head,
        "--parent",
        "parent-owner",
      ]);
      expect(yield* fs.readDirectory(ownerDirectory)).toEqual([owner]);
      expect(yield* fs.readFileString(path.join(ownerDirectory, owner))).toBe(
        "parent\nenvironment\n",
      );
    }),
  ).pipe(
    Effect.provideService(ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    Effect.provide(processRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
}

describe("makePrepareDelegationWorkspace", () => {
  it.live("does not change the workspace without opt-in", () =>
    exercise("disabled").pipe(
      Effect.tap((message) => Effect.sync(() => expect(message).toBeUndefined())),
    ),
  );
  it.live.each([
    ["missing", /requires the parent worktree/],
    ["unlocked", /locked git-repo worktree/],
    ["dirty", /parent worktree is dirty/],
    ["failure", /start refused/],
    ["runner-error", /Failed to spawn/],
    ["no-exit", /start failed \(null\)/],
    ["unusable", /did not return an absolute child/],
    ["parent-symlink", /returned the parent worktree/],
    ["wrong-owner", /not locked by its assigned owner/],
    ["collision", /Unable to update git-repo owner file/],
  ] as const)("refuses a %s workspace", ([scenario, pattern]) =>
    Effect.gen(function* () {
      const message = yield* exercise(scenario);
      expect(message ?? "delegation unexpectedly succeeded").toMatch(pattern);
    }),
  );
  it.live("starts the child from the parent's HEAD and registers its owner", () =>
    Effect.gen(function* () {
      expect(yield* exercise("success")).toBeUndefined();
    }),
  );
});
