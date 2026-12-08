import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as CheckpointDiffs from "./checkpointDiffs.ts";

const layerGitContract = Layer.merge(VcsProcess.layer, CheckpointDiffs.layer).pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "diffs each moved nested repository of a folder of repositories in its own repository",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test", cwd, args });
      const commitFiles = Effect.fn("commitFiles")(function* (
        cwd: string,
        files: Record<string, string>,
        message: string,
      ) {
        for (const [file, contents] of Object.entries(files)) {
          yield* fileSystem.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fileSystem.writeFileString(path.join(cwd, file), contents);
        }
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", message]);
      });
      const makeRepository = Effect.fn("makeRepository")(function* (cwd: string) {
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
      });
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nested-repositories-" });
      const app = path.join(root, "app");
      yield* makeRepository(app);
      yield* commitFiles(app, { "base.txt": "base\n", "src/old.txt": "old\n" }, "initial");
      const bulk = path.join(root, "bulk");
      yield* makeRepository(bulk);
      yield* commitFiles(bulk, { "seed.txt": "seed\n" }, "initial");
      const bulkBefore = (yield* git(bulk, ["rev-parse", "--short=12", "HEAD"])).stdout.trim();
      yield* git(app, ["worktree", "add", "-q", "--detach", "../app.worktrees/3"]);
      yield* git(app, ["worktree", "add", "-q", "--detach", "../app.worktrees/4"]);
      yield* makeRepository(root);
      yield* commitFiles(root, { "notes.txt": "notes\n" }, "track checkouts");
      const [before, after] = ["before", "after"].map((name) =>
        CheckpointRef.make(`refs/t3/checkpoints/nested/${name}`),
      ) as [CheckpointRef, CheckpointRef];
      yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef: before });

      yield* git(app, ["worktree", "add", "-q", "-b", "feature", "../app.worktrees/1"]);
      yield* commitFiles(
        path.join(root, "app.worktrees/1"),
        { "feature.txt": "feature\n" },
        "feature",
      );
      yield* git(app, ["worktree", "add", "-q", "-b", "untouched", "../app.worktrees/2"]);
      yield* git(app, ["mv", "src/old.txt", "src/new.txt"]);
      yield* git(app, ["commit", "-m", "rename"]);
      yield* git(path.join(root, "app.worktrees/4"), ["checkout", "-q", "--detach", "main"]);
      const reused = path.join(root, "app.worktrees/3");
      yield* git(reused, ["checkout", "-q", "-b", "reuse", "main"]);
      yield* commitFiles(reused, { "reuse.txt": "reuse\n" }, "reuse");
      yield* commitFiles(
        bulk,
        Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`file-${index}.txt`, "x\n"])),
        "bulk",
      );
      const atLimit = CheckpointRef.make("refs/t3/checkpoints/nested/at-limit");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: root,
        checkpointRef: atLimit,
        previousCheckpointRef: before,
      });
      const atLimitPatch = yield* driver.checkpoints.diffCheckpoints({
        cwd: root,
        fromCheckpointRef: before,
        toCheckpointRef: atLimit,
        ignoreWhitespace: false,
        filePaths: ["bulk"],
      });
      assert.lengthOf(atLimitPatch.match(/^\+\+\+ b\/bulk\/file-\d+\.txt$/gm) ?? [], 50);
      assert.notInclude(atLimitPatch, "Checkout bulk");

      yield* commitFiles(bulk, { "seed.txt": "replacement\nsecond line\n" }, "replace seed");
      const bulkAfter = (yield* git(bulk, ["rev-parse", "--short=12", "HEAD"])).stdout.trim();
      yield* fileSystem.writeFileString(path.join(root, "notes.txt"), "notes\nmore\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: root,
        checkpointRef: after,
        previousCheckpointRef: before,
      });

      const refs = { cwd: root, fromCheckpointRef: before, toCheckpointRef: after };
      const numstat = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.deepStrictEqual(
        numstat.split("\0").filter((record) => record !== ""),
        [
          "1\t0\tnotes.txt",
          "1\t0\tapp/src/new.txt",
          "0\t1\tapp/src/old.txt",
          "1\t0\tapp [feature #1]/feature.txt",
          "1\t0\tapp [reuse #3]/reuse.txt",
          "0\t0\tbulk",
        ],
      );

      const patch = yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false });
      assert.include(
        patch,
        "diff --git a/app [feature #1]/feature.txt b/app [feature #1]/feature.txt",
      );
      assert.include(patch, "+++ b/app [reuse #3]/reuse.txt");
      assert.include(
        patch,
        `Checkout bulk (branch main): ${bulkBefore} → ${bulkAfter}; 2 new commits`,
      );
      assert.include(patch, "+  +2 -1  seed.txt\n");
      assert.lengthOf(patch.match(/^\+  \+1 -0  file-\d+\.txt$/gm) ?? [], 50);
      assert.notInclude(patch, "diff --git a/bulk/");
      assert.notInclude(patch, "Subproject commit");

      const filteredBulk = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        filePaths: ["bulk/seed.txt"],
      });
      assert.include(filteredBulk, "+  +2 -1  seed.txt\n");
      assert.notInclude(filteredBulk, "file-49.txt");
      assert.notInclude(filteredBulk, "notes.txt");
      assert.notInclude(patch, "app.worktrees/2");
      assert.notInclude(patch, "app [#2]");
      assert.notInclude(patch, "app.worktrees/4");
      assert.notInclude(patch, "app [#4]");
      assert.include(patch, "+++ b/app/src/new.txt");
      assert.notInclude(patch, "base.txt");

      const scopedPatch = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        excludePaths: ["app", "app.worktrees/1"],
      });
      assert.notInclude(scopedPatch, "app/src/new.txt");
      assert.notInclude(scopedPatch, "feature.txt");
      assert.include(scopedPatch, "app [reuse #3]/reuse.txt");
      assert.include(scopedPatch, "notes.txt");

      for (const requestedPath of ["app [feature #1]/feature.txt", "app.worktrees/1/feature.txt"]) {
        const filtered = yield* driver.checkpoints.diffCheckpoints({
          ...refs,
          ignoreWhitespace: false,
          filePaths: [requestedPath],
        });
        assert.match(filtered, /^diff --git a\/app \[feature #1\]\/feature\.txt /);
        assert.notInclude(filtered, "notes.txt");
        assert.notInclude(filtered, "reuse.txt");
      }

      // Reusing slot 1 for a different branch and deleting the landed branch keeps the recorded
      // checkpoint branch label (never showing the unrelated reused branch name or losing the label).
      const slot1 = path.join(root, "app.worktrees/1");
      yield* git(slot1, ["checkout", "-q", "-b", "later-unrelated", "main"]);
      const afterReuseNumstat = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.include(afterReuseNumstat, "1\t0\tapp [feature #1]/feature.txt");
      assert.notInclude(afterReuseNumstat, "later-unrelated");

      yield* git(app, ["branch", "-D", "feature"]);
      const afterDeleteNumstat = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.include(afterDeleteNumstat, "1\t0\tapp [feature #1]/feature.txt");
      assert.notInclude(afterDeleteNumstat, "later-unrelated");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["rewritten", "unreadable", "submodule"] as const)(
  "summarizes a %s gitlink move",
  (scenario) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test", cwd, args });
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitlink-move-" });
      const nested = path.join(root, "app.worktrees", "2");
      yield* fileSystem.makeDirectory(nested, { recursive: true });
      for (const cwd of [root, nested]) {
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@test.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
      }
      yield* fileSystem.writeFileString(path.join(nested, "file.txt"), "original\n");
      yield* git(nested, ["add", "file.txt"]);
      yield* git(nested, ["commit", "-m", "original"]);
      const before = CheckpointRef.make("refs/t3/checkpoints/before");
      const after = CheckpointRef.make("refs/t3/checkpoints/after");
      const initialCommit = (yield* git(nested, ["rev-parse", "HEAD"])).stdout.trim();
      const oldCommit =
        scenario === "unreadable" ? "1".repeat(initialCommit.length) : initialCommit;
      if (scenario === "submodule") {
        yield* git(root, ["submodule", "add", "./app.worktrees/2", "app.worktrees/2"]);
        yield* git(root, ["submodule", "absorbgitdirs"]);
      } else {
        yield* git(root, [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${oldCommit},app.worktrees/2`,
        ]);
      }
      yield* git(root, ["commit", "-m", "old checkout"]);
      yield* git(root, ["update-ref", before, "HEAD"]);

      if (scenario === "rewritten") yield* git(nested, ["switch", "--orphan", "feature"]);
      yield* fileSystem.writeFileString(path.join(nested, "file.txt"), "updated\n");
      yield* git(nested, ["add", "file.txt"]);
      yield* git(nested, ["commit", "-m", "updated"]);
      const newCommit = (yield* git(nested, ["rev-parse", "--short=12", "HEAD"])).stdout.trim();
      yield* git(root, ["add", "app.worktrees/2"]);
      yield* git(root, ["commit", "-m", "new checkout"]);
      yield* git(root, ["update-ref", after, "HEAD"]);
      const patch = yield* driver.checkpoints.diffCheckpoints({
        cwd: root,
        fromCheckpointRef: before,
        toCheckpointRef: after,
        ignoreWhitespace: false,
      });

      const branch = scenario === "rewritten" ? "feature" : "main";
      const reason = {
        rewritten: "history rewritten (rebased or reset)",
        unreadable: "commit not readable",
        submodule: "1 new commit",
      }[scenario];
      assert.include(
        patch,
        `Checkout app.worktrees/2 (branch ${branch}): ${oldCommit.slice(0, 12)} → ${newCommit}; ${reason}`,
      );
      assert.notInclude(patch, "Subproject commit");
      if (scenario === "rewritten") assert.include(patch, "+  +1 -1  file.txt\n");
      else assert.notInclude(patch, "file.txt");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
