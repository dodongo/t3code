import type { OrchestrationV2ProviderRef, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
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

export type DeletedThreadStore = Pick<ProjectionStoreV2Shape, "getThreadRecords">;

/**
 * Removes the `threadDeleteFolders` folders of every provider session a deleted thread used.
 * Skips symbolic links and logs failures so the purge that follows still runs.
 * Storage cleanup owns the thread's scratch folder and worktree.
 */
export const makeDeletedThreadFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { getSettings } = yield* ServerSettingsService;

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
      if (templates.length === 0) return;
      const home = yield* HostProcess.HomeDirectory;
      const { providerThreads, providerTurns } = yield* store.getThreadRecords(threadId, [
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
      for (const id of sessionIds) {
        for (const template of templates) {
          const folder = path.resolve(
            template.replace(/^~(?=\/)/, home).replace("{sessionId}", id),
          );
          yield* removeFolder(threadId, folder).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not remove a deleted thread's folder",
                { threadId, folder },
                cause,
              ),
            ),
          );
        }
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not find a deleted thread's folders", { threadId }, cause),
      ),
      Effect.withSpan("deletedThreadFiles"),
    );
});
