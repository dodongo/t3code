import type { OrchestrationV2ProviderRef } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { canonicalize, withWorkspaceLease } from "../workspace/workspaceLease.ts";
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
 * Removes the scratch folder that holds a deleted thread's folder once no other thread or project
 * uses it, putting it back if a new user appears while it is moved aside, and the
 * `threadDeleteFolders` folders of every provider session the thread used. Skips symbolic links
 * and logs failures so the purge still runs.
 */
export const makeDeletedThreadFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { getSettings } = yield* ServerSettingsService;
  const { baseDir } = yield* ServerConfig;
  const projectStore = yield* ProjectStoreV2;

  const realOrResolved = (target: string) => canonicalize(fs, path, path.resolve(target));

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

  const scratchFolderName = (root: string, target: string) => {
    const [name = ""] = path.relative(root, target).split(path.sep);
    return name === "" || name === ".." || path.isAbsolute(name) ? null : name;
  };

  const removeUnusedScratchFolder = Effect.fn("deletedThreadFiles.removeUnusedScratchFolder")(
    function* (threadId: ThreadId, worktreePath: string | null, store: DeletedThreadStore) {
      if (worktreePath === null) return;
      const root = path.resolve(scratchFolderRoot(baseDir, path));
      const realRoot = yield* realOrResolved(root);
      const target = path.resolve(worktreePath);
      const realTarget = path.join(
        yield* realOrResolved(path.dirname(target)),
        path.basename(target),
      );
      const name = scratchFolderName(root, target) ?? scratchFolderName(realRoot, realTarget);
      if (name === null) return;
      const folder = path.join(root, name);
      const caseless = (target: string) => target.normalize("NFC").toLowerCase();
      const aliases = [folder, path.join(realRoot, name)].map(caseless);
      const usedBy = (user: string) =>
        aliases.some((alias) => {
          const key = caseless(user);
          return key === alias || key.startsWith(alias + path.sep);
        });
      const readUsers = Effect.gen(function* () {
        return new Set([
          ...(yield* store.getThreadWorktreePaths({ includeArchived: true })).map((thread) =>
            path.resolve(thread.worktreePath),
          ),
          ...(yield* projectStore.list()).flatMap((project) =>
            [project.workspaceRoot, ...project.trackedFolders.map((tracked) => tracked.path)].map(
              (folder) => path.resolve(folder),
            ),
          ),
        ]);
      });
      const attempt = withWorkspaceLease(
        folder,
        Effect.gen(function* () {
          const users = yield* readUsers;
          if ([...users].some(usedBy)) return false;
          const realUsers = yield* Effect.forEach(users, realOrResolved, { concurrency: 16 });
          if (realUsers.some(usedBy)) return false;
          const real = yield* fs.realPath(folder);
          if (real !== path.join(realRoot, name)) return false;
          if ((yield* fs.stat(real)).type !== "Directory") return false;
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const trash = yield* fs.makeTempDirectory({
                directory: path.dirname(realRoot),
                prefix: ".deleting-scratch-",
              });
              const moved = path.join(trash, name);
              yield* fs
                .rename(real, moved)
                .pipe(Effect.onError(() => Effect.ignore(fs.remove(trash))));
              const restore = fs.rename(moved, real).pipe(Effect.andThen(fs.remove(trash)));
              const usersNow = yield* readUsers.pipe(Effect.onError(() => Effect.ignore(restore)));
              if ([...usersNow].some((user) => !users.has(user))) {
                yield* restore;
                return true;
              }
              yield* fs.remove(trash, { recursive: true, force: true });
              yield* Effect.logInfo("Removed a deleted thread's folder", {
                threadId,
                folder: real,
              });
              return false;
            }),
          );
        }),
      );
      for (let tries = 0; tries < 3 && (yield* attempt); tries++);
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
      yield* removeUnusedScratchFolder(threadId, thread.worktreePath, store).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "Could not remove a deleted thread's scratch folder",
            { threadId },
            cause,
          ),
        ),
      );
      const folders = [...sessionIds].flatMap((id) =>
        templates.map((template) =>
          path.resolve(template.replace(/^~(?=\/)/, home).replace("{sessionId}", id)),
        ),
      );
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
