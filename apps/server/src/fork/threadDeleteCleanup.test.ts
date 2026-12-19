import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ProviderRef,
  ProviderDriverKind,
  ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { ServerConfig } from "../config.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  type DeletedThreadStore,
  makeDeletedThreadFiles,
  providerSessionId,
} from "./threadDeleteCleanup.ts";

const threadId = ThreadId.make("thread:deleted");
const claudeId = "ba6966d5-754e-4bec-8682-d94f9e870702";
const piId = "01a28f79-cebf-70ba-ab5a-d3acddb92c6a";
const ref = (driver: string, nativeId: string | null) =>
  ({ driver: ProviderDriverKind.make(driver), nativeId }) as OrchestrationV2ProviderRef;
const refs = [
  ref("claudeAgent", claudeId),
  ref("pi", `/home/sessions/--project--/2026-12-19T18-04-14-399Z_${piId}.jsonl`),
  ref("codex", "codex-thread"),
];

const store = (input: {
  readonly worktreePath: string | null;
  readonly others?: ReadonlyArray<string>;
  readonly refs?: ReadonlyArray<OrchestrationV2ProviderRef>;
}): DeletedThreadStore => ({
  findThread: () => Effect.succeed({ worktreePath: input.worktreePath } as never),
  getThreadWorktreePaths: () =>
    Effect.succeed(
      (input.others ?? []).map((worktreePath, index) => ({
        threadId: ThreadId.make(`thread:other-${index}`),
        worktreePath,
      })),
    ),
  getThreadRecords: (() =>
    Effect.succeed({
      providerThreads: (input.refs ?? []).map((nativeThreadRef) => ({ nativeThreadRef })),
    })) as never,
});

const layer = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-delete-" }),
  ServerSettingsService.layerTest({
    threadDeleteFolders: ["~/tmp/{sessionId}", "~/tmp/{sessionId}/.."],
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig;
  const scratch = scratchFolderRoot(baseDir, path);
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-delete-home-" });
  const folder = (target: string) =>
    fs
      .makeDirectory(target, { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(path.join(target, "notes.md"), "notes")));
  const cleanup = yield* makeDeletedThreadFiles;
  const run = (input: Parameters<typeof store>[0]) =>
    cleanup(threadId, store(input)).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
  return { fs, path, scratch, home, folder, run };
});

const scoped = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer> | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(layer));

describe("deleted thread files", () => {
  it.effect("removes the scratch folder and each provider session's folder", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, scratch, home, folder, run } = yield* setup;
        const worktreePath = path.join(scratch, "2026-12-19-thread");
        yield* folder(worktreePath);
        for (const id of [claudeId, piId, "codex-thread"])
          yield* folder(path.join(home, "tmp", id));

        yield* run({ worktreePath, refs });

        expect(yield* fs.exists(worktreePath)).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", claudeId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", piId))).toBe(false);
        expect(yield* fs.exists(path.join(home, "tmp", "codex-thread"))).toBe(true);
        expect(yield* fs.exists(scratch)).toBe(true);
      }),
    ),
  );

  it.effect("keeps a scratch folder that another thread works in", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, scratch, folder, run } = yield* setup;
        const worktreePath = path.join(scratch, "shared");
        yield* folder(worktreePath);

        yield* run({ worktreePath, others: [worktreePath] });
        yield* run({ worktreePath, others: [path.join(worktreePath, "nested")] });

        expect(yield* fs.exists(path.join(worktreePath, "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("keeps folders outside the scratch root and symbolic links", () =>
    scoped(
      Effect.gen(function* () {
        const { fs, path, scratch, home, folder, run } = yield* setup;
        const outside = path.join(home, "project");
        yield* folder(outside);
        yield* folder(path.join(scratch, "owner", "nested"));
        const linked = path.join(scratch, "linked");
        yield* fs.symlink(outside, linked);
        yield* fs.makeDirectory(path.join(home, "tmp"), { recursive: true });
        yield* fs.symlink(outside, path.join(home, "tmp", claudeId));

        yield* run({ worktreePath: outside });
        yield* run({ worktreePath: linked, refs: [ref("claudeAgent", claudeId)] });
        yield* run({ worktreePath: path.join(scratch, "owner", "nested") });

        expect(yield* fs.exists(path.join(outside, "notes.md"))).toBe(true);
        expect(yield* fs.exists(linked)).toBe(true);
        expect(yield* fs.exists(path.join(home, "tmp", claudeId))).toBe(true);
        expect(yield* fs.exists(path.join(scratch, "owner", "nested", "notes.md"))).toBe(true);
      }),
    ),
  );

  it.effect("succeeds when the folders are already gone", () =>
    scoped(
      Effect.gen(function* () {
        const { path, scratch, run } = yield* setup;
        yield* run({ worktreePath: path.join(scratch, "gone"), refs });
        yield* run({ worktreePath: null });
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

describe("threadDeleteFolders setting", () => {
  it("takes absolute or home paths that name the session", () => {
    const decode = Schema.decodeUnknownExit(ServerSettingsPatch);
    expect(Exit.isSuccess(decode({ threadDeleteFolders: ["~/tmp/{sessionId}"] }))).toBe(true);
    expect(Exit.isSuccess(decode({ threadDeleteFolders: ["/var/t3/{sessionId}"] }))).toBe(true);
    expect(Exit.isSuccess(decode({ threadDeleteFolders: ["tmp/{sessionId}"] }))).toBe(false);
    expect(Exit.isSuccess(decode({ threadDeleteFolders: ["~/tmp"] }))).toBe(false);
  });
});
