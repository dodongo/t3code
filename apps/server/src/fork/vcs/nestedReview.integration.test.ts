import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { realTest } from "../../../testkit/realTest.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-nested-review-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTmpDir = (prefix = "git-vcs-driver-test-") =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped({ prefix }));
  });

const writeTextFile = (cwd: string, relativePath: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const filePath = pathService.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(pathService.dirname(filePath), { recursive: true });
    yield* fileSystem.writeFileString(filePath, contents);
  });

const git = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const result = yield* driver.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });
const initRepoWithCommit = (cwd: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* git(cwd, ["init", "-b", "main"]);
    yield* fileSystem.writeFileString(
      pathService.join(cwd, ".git", "config"),
      "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });

it.layer(layerTest)((it) => {
  realTest(it.effect)(
    "counts nested edits but not gitlink moves when the parent has no untracked files",
    () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nested = path.join(cwd, "app");
        yield* initRepoWithCommit(cwd);
        yield* fs.makeDirectory(nested);
        yield* initRepoWithCommit(nested);
        yield* git(cwd, ["add", "app"]);
        yield* git(cwd, ["commit", "-m", "track app"]);
        yield* writeTextFile(nested, "README.md", "one\ntwo\nthree\n");
        const edited = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        yield* git(nested, ["commit", "-am", "advance app"]);
        const moved = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(
          [edited.branchChanges, moved.branchChanges],
          [
            { baseRef: null, insertions: 3, deletions: 1 },
            { baseRef: null, insertions: 0, deletions: 0 },
          ],
        );
      }),
  );
});

class NestedReviewFixture extends Context.Service<NestedReviewFixture, { readonly cwd: string }>()(
  "t3/fork/vcs/nestedReview.integration.test/NestedReviewFixture",
) {}

const layerFixture = Layer.effect(
  NestedReviewFixture,
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir();
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* initRepoWithCommit(cwd);

    const movedClean = pathService.join(cwd, "moved-clean");
    yield* fs.makeDirectory(movedClean);
    yield* initRepoWithCommit(movedClean);

    const trackedDirty = pathService.join(cwd, "repos", "app");
    yield* fs.makeDirectory(trackedDirty, { recursive: true });
    yield* initRepoWithCommit(trackedDirty);
    yield* writeTextFile(trackedDirty, "delete-me.txt", "bye\n");
    yield* git(trackedDirty, ["add", "delete-me.txt"]);
    yield* git(trackedDirty, ["commit", "-m", "add delete-me"]);

    yield* git(cwd, ["add", "moved-clean", "repos/app"]);
    yield* git(cwd, ["commit", "-m", "track nested repos"]);
    yield* git(cwd, ["config", "diff.ignoresubmodules", "dirty"]);

    yield* writeTextFile(movedClean, "README.md", "# committed move\n");
    yield* git(movedClean, ["add", "README.md"]);
    yield* git(movedClean, ["commit", "-m", "advance head cleanly"]);

    yield* writeTextFile(trackedDirty, "README.md", "# edited in nested repo\n");
    yield* fs.remove(pathService.join(trackedDirty, "delete-me.txt"));
    yield* writeTextFile(trackedDirty, "notes.txt", "untracked nested\n");

    const dirtyWorktree = pathService.join(cwd, "repos", "app.worktrees", "1");
    yield* fs.makeDirectory(pathService.dirname(dirtyWorktree), { recursive: true });
    yield* git(trackedDirty, ["worktree", "add", "--detach", dirtyWorktree, "HEAD"]);
    yield* writeTextFile(dirtyWorktree, "worktree.txt", "dirty worktree file\n");

    const cleanWorktree = pathService.join(cwd, "repos", "app.worktrees", "2");
    yield* git(trackedDirty, ["worktree", "add", "--detach", cleanWorktree, "HEAD"]);

    const branchWorktree = pathService.join(cwd, "repos", "app.worktrees", "3");
    yield* git(trackedDirty, [
      "worktree",
      "add",
      "-b",
      "feat/worktree-label",
      branchWorktree,
      "HEAD",
    ]);
    yield* writeTextFile(branchWorktree, "branch.txt", "branch worktree file\n");

    const unborn = pathService.join(cwd, "unborn");
    yield* fs.makeDirectory(unborn);
    yield* git(unborn, ["init"]);
    yield* writeTextFile(unborn, "draft.txt", "unborn draft\n");

    yield* writeTextFile(cwd, "README.md", "# outer edit\n");
    return { cwd };
  }),
);

it.layer(layerFixture.pipe(Layer.provideMerge(layerTest)))(
  "nested review production wiring",
  (it) => {
    realTest(it.effect)(
      "expands uncommitted files across tracked gitlinks, nested repos, and worktrees",
      () =>
        Effect.gen(function* () {
          const { cwd } = yield* NestedReviewFixture;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const fullPreview = yield* driver.getReviewDiffPreview({ cwd, ignoreWhitespace: false });
          for (const kind of ["working-tree", "branch-range"] as const) {
            const source = fullPreview.sources.find((entry) => entry.kind === kind)!;
            assert.deepStrictEqual(
              source.files?.map((file) => ({
                path: file.path,
                changeType: file.changeType,
                additions: file.additions,
                deletions: file.deletions,
              })),
              [
                { path: "README.md", changeType: "change", additions: 1, deletions: 1 },
                {
                  path: "repos/app [#1]/worktree.txt",
                  changeType: "new",
                  additions: 1,
                  deletions: 0,
                },
                {
                  path: "repos/app [feat-worktree-label #3]/branch.txt",
                  changeType: "new",
                  additions: 1,
                  deletions: 0,
                },
                {
                  path: "repos/app/delete-me.txt",
                  changeType: "deleted",
                  additions: 0,
                  deletions: 1,
                },
                { path: "repos/app/notes.txt", changeType: "new", additions: 1, deletions: 0 },
                { path: "repos/app/README.md", changeType: "change", additions: 1, deletions: 1 },
                { path: "unborn/draft.txt", changeType: "new", additions: 1, deletions: 0 },
              ],
            );
            assert.notInclude(source.diff, "Subproject commit");
            assert.notInclude(source.diff, "moved-clean");
            assert.notInclude(source.diff, "app.worktrees/2");
            assert.notInclude(source.diff, "app [#2]");
            assert.include(source.diff, "diff --git a/README.md b/README.md");
            assert.include(source.diff, "diff --git a/repos/app/README.md b/repos/app/README.md");
            assert.include(
              source.diff,
              "diff --git a/repos/app [#1]/worktree.txt b/repos/app [#1]/worktree.txt",
            );
            assert.include(
              source.diff,
              "diff --git a/repos/app [feat-worktree-label #3]/branch.txt b/repos/app [feat-worktree-label #3]/branch.txt",
            );
            assert.include(source.diff, "diff --git a/unborn/draft.txt b/unborn/draft.txt");
          }
        }),
    );

    realTest(it.effect)(
      "reads metadata and single nested files, including an aliased worktree",
      () =>
        Effect.gen(function* () {
          const { cwd } = yield* NestedReviewFixture;
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const metadataPreview = yield* driver.getReviewDiffPreview({
            cwd,
            metadataOnly: true,
            sourceKind: "branch-range",
          });
          const metadataSource = metadataPreview.sources[0]!;
          assert.strictEqual(metadataSource.patchesDeferred, true);
          assert.strictEqual(metadataSource.diff, "");
          assert.strictEqual(metadataSource.files?.length, 7);

          const singleNestedFile = yield* driver.getReviewDiffPreview({
            cwd,
            file: {
              path: "repos/app/README.md",
              previousPath: null,
              sourceKind: "branch-range",
            },
          });
          const singleSource = singleNestedFile.sources.find(
            (entry) => entry.kind === "branch-range",
          )!;
          assert.deepStrictEqual(singleSource.files, [
            {
              path: "repos/app/README.md",
              previousPath: null,
              changeType: "change",
              additions: 1,
              deletions: 1,
            },
          ]);
          assert.include(
            singleSource.diff,
            "diff --git a/repos/app/README.md b/repos/app/README.md",
          );
          assert.include(singleSource.diff, "+# edited in nested repo");

          const singleAliasedWorktreeFile = yield* driver.getReviewDiffPreview({
            cwd,
            file: {
              path: "repos/app [stale-branch #3]/branch.txt",
              previousPath: null,
              sourceKind: "working-tree",
            },
          });
          const singleAliasedSource = singleAliasedWorktreeFile.sources.find(
            (entry) => entry.kind === "working-tree",
          )!;
          assert.deepStrictEqual(singleAliasedSource.files, [
            {
              path: "repos/app [stale-branch #3]/branch.txt",
              previousPath: null,
              changeType: "new",
              additions: 1,
              deletions: 0,
            },
          ]);
          assert.include(
            singleAliasedSource.diff,
            "diff --git a/repos/app [stale-branch #3]/branch.txt b/repos/app [stale-branch #3]/branch.txt",
          );
          assert.include(singleAliasedSource.diff, "+branch worktree file");
        }),
    );

    realTest(it.effect)("reads nested file contents and counts nested branch changes", () =>
      Effect.gen(function* () {
        const { cwd } = yield* NestedReviewFixture;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const modifiedContents = yield* driver.getReviewDiffFileContents({
          cwd,
          sourceKind: "branch-range",
          baseRef: null,
          headRef: null,
          oldPath: "repos/app/README.md",
          newPath: "repos/app/README.md",
          changeType: "change",
        });
        assert.deepStrictEqual(modifiedContents, {
          oldContents: "# test\n",
          newContents: "# edited in nested repo\n",
        });

        const newContents = yield* driver.getReviewDiffFileContents({
          cwd,
          sourceKind: "working-tree",
          baseRef: "HEAD",
          headRef: null,
          oldPath: "repos/app [#1]/worktree.txt",
          newPath: "repos/app [#1]/worktree.txt",
          changeType: "new",
        });
        assert.deepStrictEqual(newContents, {
          oldContents: "",
          newContents: "dirty worktree file\n",
        });

        const branchContents = yield* driver.getReviewDiffFileContents({
          cwd,
          sourceKind: "working-tree",
          baseRef: "HEAD",
          headRef: null,
          oldPath: "repos/app [feat-worktree-label #3]/branch.txt",
          newPath: "repos/app [feat-worktree-label #3]/branch.txt",
          changeType: "new",
        });
        assert.deepStrictEqual(branchContents, {
          oldContents: "",
          newContents: "branch worktree file\n",
        });

        const rawWorktreeContents = yield* driver.getReviewDiffFileContents({
          cwd,
          sourceKind: "working-tree",
          baseRef: "HEAD",
          headRef: null,
          oldPath: "repos/app.worktrees/1/worktree.txt",
          newPath: "repos/app.worktrees/1/worktree.txt",
          changeType: "new",
        });
        assert.deepStrictEqual(rawWorktreeContents, {
          oldContents: "",
          newContents: "dirty worktree file\n",
        });

        const deletedContents = yield* driver.getReviewDiffFileContents({
          cwd,
          sourceKind: "branch-range",
          baseRef: null,
          headRef: null,
          oldPath: "repos/app/delete-me.txt",
          newPath: "repos/app/delete-me.txt",
          changeType: "deleted",
        });
        assert.deepStrictEqual(deletedContents, {
          oldContents: "bye\n",
          newContents: "",
        });

        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: null,
          insertions: 6,
          deletions: 3,
        });
      }),
    );
  },
);
