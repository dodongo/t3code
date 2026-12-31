import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";

export const DAY_MS = 86_400_000;

const PinnedRelease = Schema.Struct({
  version: Schema.String,
  installAt: Schema.Number,
  attempts: Schema.Number,
  failed: Schema.optionalKey(Schema.Boolean),
});
export type PinnedRelease = typeof PinnedRelease.Type;
const PinnedReleases = Schema.fromJsonString(Schema.Record(Schema.String, PinnedRelease));

export const encodeReleases = Schema.encodeEffect(PinnedReleases);
const decodeReleases = Schema.decodeEffect(PinnedReleases);

export const pinnedReleasesPath = Effect.gen(function* () {
  return (yield* Path.Path).join((yield* ServerConfig).stateDir, "provider-pin-releases.json");
});

export const readPinnedReleases = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = yield* pinnedReleasesPath;
  if (!(yield* fileSystem.exists(filePath))) return {};
  return yield* decodeReleases(yield* fileSystem.readFileString(filePath));
});

export type AutoUpdatePending = (
  driver: ProviderDriverKind,
  version: string,
) => Effect.Effect<boolean>;

/**
 * Whether the automatic pin sweep still has a release in hand. It no longer does once its command
 * failed, or a day after the release was due.
 */
export const makeAutoUpdatePending = Effect.gen(function* () {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | ServerConfig>();
  return (enabled: boolean): AutoUpdatePending =>
    (driver, version) =>
      enabled
        ? Effect.gen(function* () {
            const release = (yield* readPinnedReleases)[driver];
            if (release?.version !== version) return true;
            return (
              !release.failed && (yield* Clock.currentTimeMillis) <= release.installAt + DAY_MS
            );
          }).pipe(
            Effect.provide(context),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false);
});
