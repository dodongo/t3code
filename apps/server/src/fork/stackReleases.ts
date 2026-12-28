import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as References from "effect/References";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import { projectLocationFlags, resolveCliAuthConfig } from "../cli/config.ts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import { readServerSettingsFromDisk } from "../serverSettings.ts";
import { makeProviderPins } from "./providerPinCommand.ts";

const encodeReleases = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

export const stackReleasesCommand = Command.make("stack-releases", projectLocationFlags).pipe(
  Command.withDescription("Print the newest supported Mise release of each agent stack as JSON."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        offline: true,
        prepareDirectories: false,
      });
      const releases = yield* Effect.gen(function* () {
        const settings = yield* readServerSettingsFromDisk;
        const manifest = yield* ModelManifest.makeWithSettings(Effect.succeed(settings));
        const pins = yield* makeProviderPins().pipe(
          Effect.provideService(ModelManifest.ModelManifest, manifest),
        );
        return yield* pins.stackReleases(yield* expandHomePath("~/.local/bin"));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ProviderLatestVersions.layer,
            ManagedPolicy.layer,
            ServerConfig.layer(config),
          ),
        ),
        Effect.provideService(References.MinimumLogLevel, "Error"),
        Effect.scoped,
      );
      yield* Console.log(yield* encodeReleases(releases));
    }),
  ),
);
