import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Schema from "effect/Schema";
import { describeIssues } from "./decodeSettingsFile.ts";

export interface SettingsFileProblem {
  readonly path: string;
  readonly issues: string;
  readonly runningOn: "defaults" | "kept-settings";
}

type ParseFailure = SettingsFileProblem & { readonly cause: unknown };

interface LoadedSettings {
  readonly settings: ServerSettings;
  readonly parseFailure: Option.Option<ParseFailure>;
}

export const reportSettingsParseFailure = Effect.fn("serverSettings.reportSettingsParseFailure")(
  function* (
    settingsPath: string,
    failure: Cause.Cause<Schema.SchemaError>,
    previousValidSettings: ServerSettings | undefined,
  ) {
    const problem = {
      path: settingsPath,
      issues: describeIssues(failure),
      runningOn: previousValidSettings === undefined ? "defaults" : "kept-settings",
    } as const;
    yield* Effect.logWarning(
      previousValidSettings === undefined
        ? "failed to parse settings.json, using defaults"
        : "failed to parse settings.json, keeping the last valid settings",
      problem,
    );
    return Option.some({ ...problem, cause: Cause.squash(failure) });
  },
);

export const reloadSettingsFile = Effect.fn("serverSettings.reloadSettings")(function* <Key, E>(
  settingsCache: Cache.Cache<Key, LoadedSettings, E>,
  cacheKey: Key,
  loadSettingsFromDisk: (
    previousValidSettings?: ServerSettings,
  ) => Effect.Effect<LoadedSettings, E>,
) {
  const previous = yield* Cache.getOption(settingsCache, cacheKey);
  if (Option.isNone(previous)) return yield* Cache.get(settingsCache, cacheKey);
  const previousValidSettings =
    Option.isNone(previous.value.parseFailure) ||
    previous.value.parseFailure.value.runningOn === "kept-settings"
      ? previous.value.settings
      : undefined;
  const loaded = yield* loadSettingsFromDisk(previousValidSettings);
  yield* Cache.set(settingsCache, cacheKey, loaded);
  return loaded;
});

export function settingsReloadEffects<Key, E>(
  settingsCache: Cache.Cache<Key, LoadedSettings, E>,
  cacheKey: Key,
  reloadSettings: Effect.Effect<LoadedSettings, E>,
  getMaterializedSettings: Effect.Effect<ServerSettings, ServerSettingsError>,
  toEffective: (settings: ServerSettings) => ServerSettings,
  published: Ref.Ref<Option.Option<ServerSettings>>,
  emitChange: (settings: ServerSettings) => Effect.Effect<void>,
) {
  const materialize = (settings: ServerSettings) =>
    getMaterializedSettings.pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to materialize settings secrets", {
          operation: error.operation,
          providerInstanceId: error.providerInstanceId,
          environmentVariable: error.environmentVariable,
          cause: error.cause,
        }).pipe(Effect.as(toEffective(settings))),
      ),
    );

  return {
    revalidateAndEmit: Effect.gen(function* () {
      const { settings, parseFailure } = yield* reloadSettings;
      const value = yield* materialize(settings);
      const last = yield* Ref.get(published);
      if (
        Option.isNone(parseFailure) ||
        (parseFailure.value.runningOn === "defaults" &&
          (Option.isNone(last) || !Equal.equals(last.value, value)))
      ) {
        yield* emitChange(value);
      }
    }),
    reloadAfterStarting: Effect.gen(function* () {
      const previous = yield* Cache.getOption(settingsCache, cacheKey);
      const loaded = yield* reloadSettings;
      const value = yield* materialize(loaded.settings);
      if (Option.isSome(previous) && !Equal.equals(previous.value.settings, loaded.settings)) {
        yield* emitChange(value);
      } else {
        yield* Ref.set(published, Option.some(value));
      }
    }),
    snapshot: Cache.get(settingsCache, cacheKey).pipe(
      Effect.flatMap(({ parseFailure }) =>
        getMaterializedSettings.pipe(
          Effect.map((settings) => ({
            settings,
            problem: Option.map(parseFailure, ({ path, issues, runningOn }) => ({
              path,
              issues,
              runningOn,
            })),
          })),
        ),
      ),
    ),
  };
}
