import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { OrchestrationV2ProviderRef } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { ServerConfig } from "../config.ts";
import { ProjectStoreV2, ProjectStoreV2Error } from "../orchestration-v2/ProjectStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  type DeletedThreadStore,
  makeDeletedThreadFiles,
  providerSessionId,
} from "./threadDeleteCleanup.ts";

const threadId = ThreadId.make("thread:deleted");
const claudeId = "ba6966d5-754e-4bec-8682-d94f9e870702";
const piId = "01a28f79-cebf-70ba-ab5a-d3acddb92c6a";
const structuredStackId = "t3-ad30602e4238e8375d531b81839eba96d8c911e4ca7c95ae55a161a9bd002c19";
const ref = (driver: string, nativeId: string | null) =>
  ({ driver: ProviderDriverKind.make(driver), nativeId }) as OrchestrationV2ProviderRef;
const refs = [
  ref("claudeAgent", claudeId),
  ref("pi", `/home/sessions/--project--/2026-12-19T18-04-14-399Z_${piId}.jsonl`),
  ref("codex", "codex-thread"),
];

interface StoredThread {
  readonly providerInstanceId?: string;
  readonly deletedThreadId?: ThreadId;
  readonly turnRefs?: ReadonlyArray<OrchestrationV2ProviderRef>;
  readonly worktreePath?: string | null;
  readonly liveWorktreePaths?: ReadonlyArray<string>;
  readonly movedWorktreePaths?: ReadonlyArray<string>;
}

const store = (
  threadRefs: ReadonlyArray<OrchestrationV2ProviderRef>,
  {
    providerInstanceId = "codex",
    turnRefs = [],
    worktreePath = null,
    liveWorktreePaths = [],
    movedWorktreePaths = [],
  }: StoredThread,
  moved: Effect.Effect<boolean>,
): DeletedThreadStore => ({
  getThreadWorktreePaths: (options) =>
    moved.pipe(
      Effect.map((isMoved) =>
        (options?.includeArchived === true
          ? [...liveWorktreePaths, ...(isMoved ? movedWorktreePaths : [])]
          : []
        ).map((path) => ({
          threadId: ThreadId.make("thread:live"),
          worktreePath: path,
        })),
      ),
    ),
  getThreadRecords: (() =>
    Effect.succeed({
      thread: { worktreePath },
      providerThreads: threadRefs.map((nativeThreadRef) => ({
        providerInstanceId: nativeThreadRef.driver === "codex" ? providerInstanceId : "other",
        nativeThreadRef,
      })),
      providerTurns: turnRefs.map((nativeThreadRef) => ({ nativeThreadRef })),
    })) as never,
});

const layer = ServerSettingsService.layerTest({
  threadDeleteFolders: ["~/notes.md/{sessionId}", "~/tmp/{sessionId}"],
}).pipe(Layer.provideMerge(NodeServices.layer));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-delete-home-" });
  const folder = (target: string) =>
    fs
      .makeDirectory(target, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(target, "notes.md"), "notes")));
  yield* folder(home);
  const scratch = path.join(home, ".t3", "scratch");
  const projects = {
    rows: [] as Array<{ workspaceRoot: string; trackedFolders: Array<{ path: string }> }>,
    available: true,
    availableUntilMoved: undefined as string | undefined,
  };
  const renames = { after: Effect.void as Effect.Effect<void> };
  const missing = (target: string | null | undefined) =>
    target == null
      ? Effect.succeed(false)
      : fs.exists(target).pipe(
          Effect.map((exists) => !exists),
          Effect.orDie,
        );
  const cleanup = yield* makeDeletedThreadFiles.pipe(
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      rename: (from, to) =>
        fs.rename(from, to).pipe(Effect.andThen(Effect.suspend(() => renames.after))),
    }),
    Effect.provideService(ServerConfig, {
      baseDir: path.join(home, ".t3"),
    } as ServerConfig["Service"]),
    Effect.provideService(ProjectStoreV2, {
      list: () =>
        missing(projects.availableUntilMoved).pipe(
          Effect.flatMap((isMoved) =>
            projects.available && !isMoved
              ? Effect.succeed(projects.rows)
              : Effect.fail(new ProjectStoreV2Error({ operation: "list", cause: "unavailable" })),
          ),
        ),
    } as unknown as ProjectStoreV2["Service"]),
  );
  const run = (
    threadRefs: ReadonlyArray<OrchestrationV2ProviderRef>,
    stored: StoredThread = {},
  ) => {
    let movedOnce = false;
    const moved = missing(stored.worktreePath).pipe(
      Effect.map((isMoved) => (movedOnce ||= isMoved)),
    );
    return cleanup(stored.deletedThreadId ?? threadId, store(threadRefs, stored, moved)).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  };
  return { fs, path, home, folder, run, scratch, projects, renames };
});

const scoped = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer> | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(layer));

describe("deleted thread files", () => {
  it.effect("removes each provider session's folder after a folder it cannot read", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run } = yield* setup;
        for (const id of [claudeId, piId, "codex-thread", structuredStackId])
          yield* folder(path.join(home, "tmp", id));

        yield* run(refs);

        expect(yield* fs.exists(path.join(home, "tmp", claudeId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", piId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", "codex-thread", "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(home, "tmp", structuredStackId, "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(home, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("removes the Codex Stack session folder named after the thread", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run } = yield* setup;
        const plainId = ThreadId.make("plain-stack-thread");
        for (const id of [structuredStackId, plainId, "codex-thread"])
          yield* folder(path.join(home, "tmp", id));

        yield* run([ref("codex", "codex-thread")], { providerInstanceId: "codex-stack" });
        yield* run([ref("codex", "codex-thread")], {
          providerInstanceId: "codex-stack",
          deletedThreadId: plainId,
        });

        expect(yield* fs.exists(path.join(home, "tmp", structuredStackId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", plainId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", "codex-thread", "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("removes the earlier session folders the thread's turns ran in", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run } = yield* setup;
        const earlierId = "01a28f79-cebf-70ba-ab5a-000000000001";
        const unrelatedId = "01a28f79-cebf-70ba-ab5a-000000000002";
        const piRef = (id: string) =>
          ref("pi", `/home/sessions/--project--/2026-12-19T18-04-14-399Z_${id}.jsonl`);
        for (const id of [earlierId, piId, unrelatedId]) yield* folder(path.join(home, "tmp", id));

        yield* run([piRef(piId)], { turnRefs: [piRef(earlierId), piRef(piId)] });

        expect(yield* fs.exists(path.join(home, "tmp", earlierId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", piId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", unrelatedId, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a session folder that is a symbolic link and its target", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run } = yield* setup;
        const project = path.join(home, "project");
        yield* folder(project);
        yield* fs.makeDirectory(path.join(home, "tmp"), { recursive: true });
        yield* fs.symlink(project, path.join(home, "tmp", claudeId));

        yield* run([ref("claudeAgent", claudeId)]);

        expect(yield* fs.exists(path.join(project, "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(home, "tmp", claudeId))).toBe(true);
      }),
    ),
  );

  it.effect("removes the scratch folder that no other thread or project uses", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        const sibling = path.join(scratch, "2026-12-19-task-2");
        yield* folder(task);
        yield* folder(sibling);

        yield* run([], { worktreePath: task, liveWorktreePaths: [sibling, scratch] });

        expect(yield* fs.exists(task)).toBe(false);
        expect(yield* fs.exists(path.join(sibling, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a thread starts using while it is being removed", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);

        yield* run([], { worktreePath: task, movedWorktreePaths: [path.join(task, "app")] });

        expect(yield* fs.readFileString(path.join(task, "notes.md"))).toBe("notes");
        expect(yield* fs.readDirectory(path.join(home, ".t3"))).toEqual(["scratch"]);
      }),
    ),
  );

  it.effect("puts the scratch folder back when its users cannot be checked again", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, projects } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        projects.availableUntilMoved = task;

        yield* run([], { worktreePath: task });

        expect(yield* fs.readFileString(path.join(task, "notes.md"))).toBe("notes");
        expect(yield* fs.readDirectory(path.join(home, ".t3"))).toEqual(["scratch"]);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a thread starts using through a link while it moves", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        yield* fs.symlink(task, path.join(home, "alias"));

        yield* run([], { worktreePath: task, movedWorktreePaths: [path.join(home, "alias")] });

        expect(yield* fs.readFileString(path.join(task, "notes.md"))).toBe("notes");
        expect(yield* fs.readDirectory(path.join(home, ".t3"))).toEqual(["scratch"]);
      }),
    ),
  );

  it.effect("finishes removing a moved scratch folder when interrupted", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, renames } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        const moved = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        renames.after = Deferred.succeed(moved, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        );

        const cleanup = yield* Effect.forkChild(run([], { worktreePath: task }));
        yield* Deferred.await(moved);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(cleanup));
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(interrupting);

        expect(yield* fs.exists(task)).toBe(false);
        expect(yield* fs.readDirectory(path.join(home, ".t3"))).toEqual(["scratch"]);
      }),
    ),
  );

  it.effect("removes the scratch folder after an unrelated thread starts while it moves", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        const other = path.join(scratch, "2026-12-19-other");
        yield* folder(task);
        yield* folder(other);

        yield* run([], { worktreePath: task, movedWorktreePaths: [other] });

        expect(yield* fs.exists(task)).toBe(false);
        expect(yield* fs.exists(path.join(other, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a project tracks under another letter case", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, projects } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(path.join(task, "app"));
        projects.rows.push({
          workspaceRoot: path.join(home, "project"),
          trackedFolders: [{ path: path.join(scratch, "2026-12-19-TASK", "app") }],
        });

        yield* run([], { worktreePath: task });

        expect(yield* fs.exists(path.join(task, "app", "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a project tracks as an added folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, projects } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(path.join(task, "app"));
        projects.rows.push({
          workspaceRoot: path.join(home, "project"),
          trackedFolders: [{ path: path.join(task, "app") }],
        });

        yield* run([], { worktreePath: task });

        expect(yield* fs.exists(path.join(task, "app", "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a thread reaches through a link to a missing folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        yield* fs.symlink(task, path.join(home, "alias"));

        yield* run([], {
          worktreePath: task,
          liveWorktreePaths: [path.join(home, "alias", "app")],
        });

        expect(yield* fs.exists(path.join(task, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that a project tracks through a link to a removed folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, projects } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        yield* fs.symlink(path.join(task, "app"), path.join(home, "alias"));
        projects.rows.push({
          workspaceRoot: path.join(home, "project"),
          trackedFolders: [{ path: path.join(home, "alias") }],
        });

        yield* run([], { worktreePath: task });

        expect(yield* fs.exists(path.join(task, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("removes the scratch folder that holds a nested thread folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(path.join(task, "app"));

        yield* run([], { worktreePath: path.join(task, "app"), liveWorktreePaths: [scratch] });

        expect(yield* fs.exists(task)).toBe(false);
        expect(yield* fs.exists(scratch)).toBe(true);
      }),
    ),
  );

  it.effect("removes a scratch folder reached through a linked parent folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch } = yield* setup;
        const task = path.join(scratch, "2026-12-19-task");
        yield* folder(task);
        yield* fs.symlink(path.join(home, ".t3"), path.join(home, "t3-link"));

        yield* run([], { worktreePath: path.join(home, "t3-link", "scratch", "2026-12-19-task") });

        expect(yield* fs.exists(task)).toBe(false);
      }),
    ),
  );

  it.effect("keeps a scratch folder that another thread or a project inside it uses", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch, projects } = yield* setup;
        const shared = path.join(scratch, "shared");
        const aliased = path.join(scratch, "aliased");
        const project = path.join(scratch, "project");
        for (const target of [shared, aliased, path.join(project, "app")]) yield* folder(target);
        yield* fs.symlink(aliased, path.join(home, "alias"));
        projects.rows.push({ workspaceRoot: path.join(project, "app"), trackedFolders: [] });

        yield* run([], { worktreePath: shared, liveWorktreePaths: [shared] });
        yield* run([], { worktreePath: aliased, liveWorktreePaths: [path.join(home, "alias")] });
        yield* run([], { worktreePath: project });

        expect(yield* fs.exists(path.join(shared, "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(aliased, "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(project, "app", "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect(
    "keeps the scratch folder but removes session folders when projects cannot be read",
    () =>
      scoped(
        Effect.gen(function* () {
          const { fs, path, home, folder, run, scratch, projects } = yield* setup;
          const task = path.join(scratch, "2026-12-19-task");
          yield* folder(task);
          yield* folder(path.join(home, "tmp", claudeId));
          projects.available = false;

          yield* run([ref("claudeAgent", claudeId)], { worktreePath: task });

          expect(yield* fs.exists(path.join(task, "notes.md"))).toBe(true);
          expect(yield* fs.exists(path.join(home, "tmp", claudeId))).toBe(false);
        }),
      ),
  );

  it.effect("keeps a thread folder outside the scratch root and a linked scratch folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, home, folder, run, scratch } = yield* setup;
        const project = path.join(home, "project");
        yield* folder(project);
        yield* fs.makeDirectory(scratch, { recursive: true });
        yield* fs.symlink(project, path.join(scratch, "linked"));

        yield* run([], { worktreePath: project });
        yield* run([], { worktreePath: path.join(scratch, "linked") });
        yield* run([], { worktreePath: scratch });

        expect(yield* fs.exists(path.join(project, "notes.md"))).toBe(true);
        expect(yield* fs.exists(path.join(scratch, "linked"))).toBe(true);
      }),
    ),
  );

  it.effect("succeeds when the folders are already gone", () =>
    scoped(
      Effect.gen(function* () {
        const { run } = yield* setup;
        yield* run(refs);
        yield* run([]);
      }),
    ),
  );
});

describe("providerSessionId", () => {
  it("reads Claude and Pi session ids and refuses anything that is not a plain name", () => {
    expect(refs.map(providerSessionId)).toEqual([claudeId, piId, undefined]);
    expect(providerSessionId(ref("claudeAgent", null))).toBeUndefined();
    expect(providerSessionId(ref("claudeAgent", "../escape"))).toBeUndefined();
    expect(providerSessionId(ref("claudeAgent", ".hidden"))).toBeUndefined();
    expect(providerSessionId(ref("pi", "/sessions/x_.."))).toBeUndefined();
  });
});

const decodeSettingsPatch = Schema.decodeExit(ServerSettingsPatch);

describe("threadDeleteFolders setting", () => {
  it("takes absolute or home paths that end with the session folder", () => {
    const decodes = (template: string) =>
      Exit.isSuccess(decodeSettingsPatch({ threadDeleteFolders: [template] }));
    expect(decodes("~/tmp/{sessionId}")).toBe(true);
    expect(decodes("/var/t3/{sessionId}")).toBe(true);
    for (const template of [
      "tmp/{sessionId}",
      "~/tmp",
      "~/tmp/{sessionId}/..",
      "~/tmp/{sessionId}/artifacts",
      "~/tmp/x{sessionId}",
      "~/tmp/{sessionId}/{sessionId}",
    ])
      expect(decodes(template)).toBe(false);
  });
});
