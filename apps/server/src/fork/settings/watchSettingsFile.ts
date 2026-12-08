import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { watchDirectoryReplacements } from "../../watchDirectoryReplacements.ts";

/**
 * One tick for each settled change to the settings file, following a symlink to its target,
 * the link being repointed, and the target's directory being replaced. `ready` completes once
 * the watches are registered, or once they fail to be.
 */
export const watchSettingsFile = (settingsPath: string, ready: Deferred.Deferred<void>) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;

      const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
        const directory = pathService.dirname(filePath);
        const fileName = pathService.basename(filePath);
        const resolvedFilePath = pathService.resolve(filePath);
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        return fs.watch(directory, { onReady: markReady }).pipe(
          Stream.filter(
            (event) =>
              event.path === fileName ||
              event.path === filePath ||
              pathService.resolve(directory, event.path) === resolvedFilePath,
          ),
          Stream.as(undefined),
          Stream.ensuring(Effect.sync(markReady)),
        );
      };

      const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
        watchDirectoryReplacements(
          (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
          Stream.unwrap(
            Effect.gen(function* () {
              const registered = yield* Deferred.make<void>();
              return Stream.merge(
                watchFileChanges(linkTargetPath, registered).pipe(
                  Stream.ignoreCause({ log: true }),
                ),

                Stream.fromEffect(
                  Deferred.await(registered).pipe(
                    Effect.andThen(Deferred.succeed(ready, undefined)),
                  ),
                ).pipe(
                  Stream.filter((completedStartup) => !completedStartup),
                  Stream.as(undefined),
                ),
              );
            }),
          ),
        );

      const watchLinkTarget = Effect.gen(function* () {
        const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, pathService),
        );
        if (linkTargetPath === pathService.resolve(settingsPath)) {
          return Option.none<string>();
        }
        yield* fs
          .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
          .pipe(Effect.ignore({ log: true }));
        return Option.some(linkTargetPath);
      }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

      const settingsReady = yield* Deferred.make<void>();
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
      );

      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () => Stream.fromEffect(Deferred.succeed(ready, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, ready),
          }),
        ),
      );

      return Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
      );
    }),
  ).pipe(Stream.ensuring(Effect.asVoid(Deferred.succeed(ready, undefined))));
