import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as References from "effect/References";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as CliError from "effect/cli/CliError";

import { refreshProvidersCommand } from "../fork/refreshProviders.ts";
import { stackReleasesCommand } from "../fork/stackReleases.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { decodeSettingsFile, describeIssues } from "../fork/settings/decodeSettingsFile.ts";

const checkCommand = Command.make("check", {
  file: Argument.String("file").pipe(Argument.withDescription("Settings file to validate.")),
}).pipe(
  Command.withDescription("Validate a settings file before installing it."),
  Command.withHandler(
    Effect.fn("cli.settings.check")(function* ({ file }) {
      const path = yield* expandHomePath(file);
      const fs = yield* FileSystem.FileSystem;
      const raw = yield* fs.readFileString(path).pipe(
        Effect.mapError(
          (error) =>
            new CliError.UserError({
              cause: error,
              userMessage: `Cannot read settings file at ${path}: ${error.message}`,
            }),
        ),
      );
      const { settings } = yield* ManagedPolicy.ManagedPolicy.pipe(
        Effect.provide(ManagedPolicy.layer),
        Effect.provideService(References.MinimumLogLevel, "Warn"),
      );
      const { failure } = decodeSettingsFile(raw, settings);
      if (failure !== undefined) {
        const details = describeIssues(failure);
        return yield* new CliError.UserError({
          cause: path,
          userMessage: `Invalid settings file at ${path}: ${details}`,
        });
      }
      yield* Console.log(`Settings file is valid: ${path}`);
    }),
  ),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Check settings, resolve stack releases and refresh providers."),
  Command.withSubcommands([checkCommand, stackReleasesCommand, refreshProvidersCommand]),
);
