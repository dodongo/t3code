import type { OrchestrationV2ProviderRef, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { codexStackSessionId } from "./codexStack.ts";

const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The id of the provider session behind a native thread, or undefined when the provider has none. */
export const providerSessionId = (ref: OrchestrationV2ProviderRef): string | undefined => {
  if (ref.nativeId === null) return undefined;
  const id =
    ref.driver === "claudeAgent"
      ? ref.nativeId
      : ref.driver === "pi"
        ? ref.nativeId
            .replace(/\.jsonl$/, "")
            .split(/[\\/_]/)
            .at(-1)
        : undefined;
  return id !== undefined && sessionIdPattern.test(id) ? id : undefined;
};

export type DeletedThreadStore = Pick<
  ProjectionStoreV2Shape,
  "getThreadRecords" | "getThreadWorktreePaths"
>;

/**
 * Removes a deleted thread's scratch folder once no other thread or project uses it, and the
 * `threadDeleteFolders` folders of every provider session the thread used.
 * Skips symbolic links and logs failures so the purge that follows still runs.
 */
export const makeDeletedThreadFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { getSettings } = yield* ServerSettingsService;
  const { baseDir } = yield* ServerConfig;
  const projectStore = yield* ProjectStoreV2;

  const realOrResolved = (target: string) => {
    const resolved = path.resolve(target);
    return fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };
  const within = (folder: string, target: string) =>
    target === folder || target.startsWith(folder + path.sep);

  const unusedScratchFolder = Effect.fn("deletedThreadFiles.unusedScratchFolder")(function* (
    worktreePath: string | null,
    store: DeletedThreadStore,
  ) {
    if (worktreePath === null) return [];
    const folder = path.resolve(worktreePath);
    const root = yield* realOrResolved(scratchFolderRoot(baseDir, path));
    if ((yield* realOrResolved(path.dirname(folder))) !== root) return [];
    const real = path.join(root, path.basename(folder));
    const users = [
      ...(yield* store.getThreadWorktreePaths({ includeArchived: true })).map(
        (thread) => thread.worktreePath,
      ),
      ...(yield* projectStore.list()).map((project) => project.workspaceRoot),
    ];
    for (const user of users) {
      const resolved = path.resolve(user);
      if (within(folder, resolved) || within(real, resolved)) return [];
      if (within(real, yield* realOrResolved(resolved))) return [];
    }
    return [folder];
  });

  const removeFolder = Effect.fn("deletedThreadFiles.removeFolder")(
    function* (threadId: ThreadId, folder: string) {
      const real = yield* fs.realPath(folder);
      const parent = yield* fs.realPath(path.dirname(folder));
      if (real !== path.join(parent, path.basename(folder))) return;
      if ((yield* fs.stat(real)).type !== "Directory") return;
      yield* fs.remove(real, { recursive: true, force: true });
      yield* Effect.logInfo("Removed a deleted thread's folder", { threadId, folder: real });
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
  );

  return (threadId: ThreadId, store: DeletedThreadStore) =>
    Effect.gen(function* () {
      const templates = (yield* getSettings).threadDeleteFolders;
      const home = yield* HostProcess.HomeDirectory;
      const { thread, providerThreads, providerTurns } = yield* store.getThreadRecords(threadId, [
        "providerThreads",
        "providerTurns",
      ]);
      const sessionIds = new Set(
        [
          ...providerThreads.map((providerThread) =>
            providerThread.providerInstanceId === "codex-stack"
              ? codexStackSessionId(threadId)
              : providerThread.nativeThreadRef && providerSessionId(providerThread.nativeThreadRef),
          ),
          ...providerTurns.map(
            (turn) => turn.nativeThreadRef && providerSessionId(turn.nativeThreadRef),
          ),
        ].filter((id) => typeof id === "string"),
      );
      const folders = [
        ...(yield* unusedScratchFolder(thread.worktreePath, store).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Could not check who uses a deleted thread's scratch folder",
              { threadId },
              cause,
            ).pipe(Effect.as([])),
          ),
        )),
        ...[...sessionIds].flatMap((id) =>
          templates.map((template) =>
            path.resolve(template.replace(/^~(?=\/)/, home).replace("{sessionId}", id)),
          ),
        ),
      ];
      for (const folder of folders)
        yield* removeFolder(threadId, folder).pipe(
          Effect.catch((cause) =>
            Effect.logWarning(
              "Could not remove a deleted thread's folder",
              { threadId, folder },
              cause,
            ),
          ),
        );
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not find a deleted thread's folders", { threadId }, cause),
      ),
      Effect.withSpan("deletedThreadFiles"),
    );
});
