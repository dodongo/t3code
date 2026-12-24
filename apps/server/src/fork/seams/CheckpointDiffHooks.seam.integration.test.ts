import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { layerCheckpointDiffs } from "../live.ts";
import { CheckpointDiffHooks } from "../vcs/CheckpointDiffHooks.ts";

const layerTest = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect.each(["live", "noop"] as const)("uses %s checkpoint diff hooks", (mode) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-diff-seam-" });
    const path = yield* Path.Path;
    const nested = path.join(cwd, "app.worktrees", "1");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (repository: string, args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "checkpoint-test", cwd: repository, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const writeTextFile = (repository: string, file: string, contents: string) =>
      fileSystem.writeFileString(path.join(repository, file), contents);
    const initRepoWithCommit = Effect.fnUntraced(function* (repository: string) {
      yield* fileSystem.makeDirectory(repository, { recursive: true });
      yield* git(repository, ["init", "-b", "main"]);
      yield* fileSystem.writeFileString(
        path.join(repository, ".git", "config"),
        "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
        { flag: "a" },
      );
      yield* writeTextFile(repository, "README.md", "# test\n");
      yield* git(repository, ["add", "README.md"]);
      yield* git(repository, ["commit", "-m", "initial commit"]);
    });
    yield* initRepoWithCommit(cwd);
    const beforeSwitch = CheckpointRef.make("refs/t3/checkpoints/before-outer-switch");
    if (mode === "live") {
      yield* git(cwd, ["switch", "-c", "topic"]);
      yield* writeTextFile(cwd, "README.md", "topic\n");
      yield* git(cwd, ["commit", "-am", "topic change"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: beforeSwitch });
      yield* git(cwd, ["switch", "main"]);
    }
    yield* initRepoWithCommit(nested);
    yield* git(cwd, ["add", "app.worktrees/1"]);
    yield* git(cwd, ["commit", "-m", "track checkout"]);
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/before-nested-edit");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/after-nested-edit");
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: fromCheckpointRef,
      ...(mode === "live" ? { previousCheckpointRef: beforeSwitch } : {}),
    });
    if (mode === "live") {
      const afterSwitch = yield* git(cwd, ["show", "-s", "--format=%B", fromCheckpointRef]);
      assert.include(afterSwitch, 'T3-Worktree-Branch: ["app.worktrees/1","main"]');
    }
    yield* git(nested, ["switch", "-c", "feature"]);
    yield* writeTextFile(nested, "README.md", "# test\nedit in checkout\n");
    yield* git(nested, ["commit", "-am", "edit in checkout"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    const message = yield* git(cwd, ["show", "-s", "--format=%B", toCheckpointRef]);
    const patch = yield* driver.checkpoints.diffCheckpoints({
      cwd,
      fromCheckpointRef,
      toCheckpointRef,
      ignoreWhitespace: false,
    });
    if (mode === "live") {
      assert.include(message, 'T3-Worktree-Branch: ["app.worktrees/1","feature"]');
      assert.include(patch, "+++ b/app [feature #1]/README.md");
      assert.include(patch, "+edit in checkout");
      assert.notInclude(patch, "Subproject commit");
    } else {
      assert.notInclude(message, "T3-Worktree-Branch");
      assert.include(patch, "Subproject commit");
      assert.notInclude(patch, "edit in checkout");
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerTest.pipe(
        Layer.provideMerge(mode === "live" ? layerCheckpointDiffs : CheckpointDiffHooks.noop),
      ),
    ),
  ),
);
