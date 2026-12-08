import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ServerConfig } from "../../config.ts";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";

import { decodeSettingsFile } from "./decodeSettingsFile.ts";

/** Reads settings without migrations or writes and reports if the file could be decoded. */
export const readSettingsFileFromDisk = Effect.gen(function* () {
  const { settingsPath } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy;
  const file = yield* fs.readFileString(settingsPath).pipe(
    Effect.map((raw) => {
      const { settings, failure } = decodeSettingsFile(raw, managed);
      return { settings, valid: failure === undefined };
    }),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ settings: managed.defaults, valid: true }),
    ),
    Effect.orElseSucceed(() => ({ settings: managed.defaults, valid: false })),
  );
  return { settings: managed.applyLocks(file.settings), valid: file.valid };
}).pipe(Effect.withSpan("ServerSettings.readSettingsFileFromDisk"));
