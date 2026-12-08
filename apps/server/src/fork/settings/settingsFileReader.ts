import type { ServerSettings } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Schema from "effect/Schema";
import { ServerConfig } from "../../config.ts";
import { ManagedPolicy } from "../../policy/ManagedPolicy.ts";

export const settingsFileReader = Effect.fn("ServerSettings.readSettingsFileFromDisk")(function* (
  decode: (
    raw: string,
    managed: ManagedPolicy["Service"]["settings"],
  ) => {
    readonly settings: ServerSettings;
    readonly failure: Cause.Cause<Schema.SchemaError> | undefined;
  },
) {
  const { settingsPath } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const { settings: managed } = yield* ManagedPolicy;
  const file = yield* fs.readFileString(settingsPath).pipe(
    Effect.map((raw) => {
      const { settings, failure } = decode(raw, managed);
      return { settings, valid: failure === undefined };
    }),
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed({ settings: managed.defaults, valid: true }),
    ),
    Effect.orElseSucceed(() => ({ settings: managed.defaults, valid: false })),
  );
  return { settings: managed.applyLocks(file.settings), valid: file.valid };
});
