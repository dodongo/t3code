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
}

const store = (
  threadRefs: ReadonlyArray<OrchestrationV2ProviderRef>,
  { providerInstanceId = "codex", turnRefs = [] }: StoredThread,
): DeletedThreadStore => ({
  getThreadRecords: (() =>
    Effect.succeed({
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
  const cleanup = yield* makeDeletedThreadFiles;
  const run = (threadRefs: ReadonlyArray<OrchestrationV2ProviderRef>, stored: StoredThread = {}) =>
    cleanup(stored.deletedThreadId ?? threadId, store(threadRefs, stored)).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
  return { fs, path, home, folder, run };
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
