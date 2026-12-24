import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as CheckpointDiffs from "./checkpointDiffs.ts";
import { createFakeGit } from "./fakeGit.test-support.ts";

const makeTestLayer = (fakeGit: ReturnType<typeof createFakeGit>) =>
  Layer.merge(fakeGit.layer, CheckpointDiffs.layer).pipe(
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect(
  "diffs each moved nested repository of a folder of repositories in its own repository",
  () => {
    const fakeGit = createFakeGit();
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const commitFiles = Effect.fn("commitFiles")(function* (
        cwd: string,
        files: Record<string, string>,
        message: string,
      ) {
        for (const [file, contents] of Object.entries(files)) {
          yield* fileSystem.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fileSystem.writeFileString(path.join(cwd, file), contents);
        }
        fakeGit.commit(cwd, message);
      });
      const makeRepository = Effect.fn("makeRepository")(function* (cwd: string) {
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        fakeGit.initRepo(cwd, "main");
      });
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-nested-repositories-" });
      const app = path.join(root, "app");
      yield* makeRepository(app);
      yield* commitFiles(app, { "base.txt": "base\n", "src/old.txt": "old\n" }, "initial");
      const bulk = path.join(root, "bulk");
      yield* makeRepository(bulk);
      yield* commitFiles(bulk, { "seed.txt": "seed\n" }, "initial");
      const bulkBefore = fakeGit.head(bulk, 12);
      fakeGit.addWorktree(app, path.join(root, "app.worktrees/3"), { detach: true });
      fakeGit.addWorktree(app, path.join(root, "app.worktrees/4"), { detach: true });
      yield* makeRepository(root);
      yield* commitFiles(root, { "notes.txt": "notes\n" }, "track checkouts");
      const [before, after] = ["before", "after"].map((name) =>
        CheckpointRef.make(`refs/t3/checkpoints/nested/${name}`),
      ) as [CheckpointRef, CheckpointRef];
      yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef: before });

      fakeGit.addWorktree(app, path.join(root, "app.worktrees/1"), { branch: "feature" });
      yield* commitFiles(
        path.join(root, "app.worktrees/1"),
        { "feature.txt": "feature\n" },
        "feature",
      );
      fakeGit.addWorktree(app, path.join(root, "app.worktrees/2"), { branch: "untouched" });
      yield* fileSystem.rename(path.join(app, "src/old.txt"), path.join(app, "src/new.txt"));
      fakeGit.commit(app, "rename");
      fakeGit.checkout(path.join(root, "app.worktrees/4"), "main", { detach: true });
      const reused = path.join(root, "app.worktrees/3");
      fakeGit.checkout(reused, "main", { newBranch: "reuse" });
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
      const bulkAfter = fakeGit.head(bulk, 12);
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

      const slot1 = path.join(root, "app.worktrees/1");
      fakeGit.checkout(slot1, "main", { newBranch: "later-unrelated" });
      const afterReuseNumstat = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.include(afterReuseNumstat, "1\t0\tapp [feature #1]/feature.txt");
      assert.notInclude(afterReuseNumstat, "later-unrelated");

      fakeGit.deleteBranch(app, "feature");
      const afterDeleteNumstat = yield* driver.checkpoints.diffCheckpoints({
        ...refs,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.include(afterDeleteNumstat, "1\t0\tapp [feature #1]/feature.txt");
      assert.notInclude(afterDeleteNumstat, "later-unrelated");
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer(fakeGit)));
  },
);

it.effect.each(["rewritten", "unreadable", "submodule"] as const)(
  "summarizes a %s gitlink move",
  (scenario) => {
    const fakeGit = createFakeGit();
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitlink-move-" });
      const nested = path.join(root, "app.worktrees", "2");
      yield* fileSystem.makeDirectory(nested, { recursive: true });
      for (const cwd of [root, nested]) {
        fakeGit.initRepo(cwd, "main");
      }
      yield* fileSystem.writeFileString(path.join(nested, "file.txt"), "original\n");
      fakeGit.commit(nested, "original");
      const before = CheckpointRef.make("refs/t3/checkpoints/before");
      const after = CheckpointRef.make("refs/t3/checkpoints/after");
      const initialCommit = fakeGit.head(nested);
      const oldCommit =
        scenario === "unreadable" ? "1".repeat(initialCommit.length) : initialCommit;
      if (scenario === "submodule") {
        fakeGit.addSubmodule(root, "app.worktrees/2");
      } else {
        fakeGit.setGitlink(root, "app.worktrees/2", oldCommit);
      }
      fakeGit.commit(root, "old checkout", { scan: false });
      fakeGit.updateRef(root, before, "HEAD");

      if (scenario === "rewritten") fakeGit.checkout(nested, "feature", { orphan: true });
      yield* fileSystem.writeFileString(path.join(nested, "file.txt"), "updated\n");
      fakeGit.commit(nested, "updated");
      const newCommit = fakeGit.head(nested, 12);
      fakeGit.setGitlink(root, "app.worktrees/2", fakeGit.head(nested));
      fakeGit.commit(root, "new checkout", { scan: false });
      fakeGit.updateRef(root, after, "HEAD");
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
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer(fakeGit)));
  },
);
