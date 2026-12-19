import type { OrchestrationV2ProviderRef, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";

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
  "findThread" | "getThreadRecords" | "getThreadWorktreePaths"
>;

/**
 * Removes a deleted thread's scratch folder, unless another thread works in it, and the session
 * folders that the `threadDeleteFolders` setting names. It never removes a folder that is itself a
 * symbolic link and logs failures instead of failing, so the purge that follows still runs.
 */
export const makeDeletedThreadFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig;
  const { getSettings } = yield* ServerSettingsService;

  const inside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  const realDirectory = Effect.fn("deletedThreadFiles.realDirectory")(
    function* (folder: string) {
      const real = yield* fs.realPath(folder);
      const parent = yield* fs.realPath(path.dirname(folder));
      if (real !== path.join(parent, path.basename(folder))) return null;
      return (yield* fs.stat(real)).type === "Directory" ? real : null;
    },
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
  );

  const scratchFolder = Effect.fn("deletedThreadFiles.scratchFolder")(function* (
    threadId: ThreadId,
    store: DeletedThreadStore,
  ) {
    const worktreePath = (yield* store.findThread(threadId))?.worktreePath;
    if (!worktreePath) return [];
    const root = yield* fs
      .realPath(scratchFolderRoot(baseDir, path))
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    const folder = yield* realDirectory(worktreePath);
    if (root === null || folder === null || path.dirname(folder) !== root) return [];
    const others = yield* store.getThreadWorktreePaths({ includeArchived: true });
    const shared = others.some(
      (other) =>
        other.threadId !== threadId &&
        (inside(folder, other.worktreePath) || inside(worktreePath, other.worktreePath)),
    );
    return shared ? [] : [folder];
  });

  const sessionFolders = Effect.fn("deletedThreadFiles.sessionFolders")(function* (
    threadId: ThreadId,
    store: DeletedThreadStore,
  ) {
    const templates = (yield* getSettings).threadDeleteFolders;
    if (templates.length === 0) return [];
    const home = yield* HostProcess.HomeDirectory;
    const { providerThreads } = yield* store.getThreadRecords(threadId, ["providerThreads"]);
    const sessionIds = new Set(
      providerThreads.flatMap((providerThread) => {
        const id =
          providerThread.nativeThreadRef && providerSessionId(providerThread.nativeThreadRef);
        return id ? [id] : [];
      }),
    );
    return [...sessionIds].flatMap((id) =>
      templates.flatMap((template) => {
        const folder = path.resolve(
          template.replace(/^~(?=\/)/, home).replaceAll("{sessionId}", id),
        );
        return folder.split(path.sep).includes(id) ? [folder] : [];
      }),
    );
  });

  return (threadId: ThreadId, store: DeletedThreadStore) =>
    Effect.gen(function* () {
      const folders = [
        ...(yield* scratchFolder(threadId, store)),
        ...(yield* sessionFolders(threadId, store)),
      ];
      for (const folder of folders) {
        yield* realDirectory(folder).pipe(
          Effect.flatMap((real) =>
            real === null
              ? Effect.void
              : fs.remove(real, { recursive: true, force: true }).pipe(
                  Effect.andThen(
                    Effect.logInfo("Removed a deleted thread's folder", {
                      threadId,
                      folder: real,
                    }),
                  ),
                ),
          ),
          Effect.catch((cause) =>
            Effect.logWarning(
              "Could not remove a deleted thread's folder",
              { threadId, folder },
              cause,
            ),
          ),
        );
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not find a deleted thread's folders", { threadId }, cause),
      ),
      Effect.withSpan("deletedThreadFiles"),
    );
});
