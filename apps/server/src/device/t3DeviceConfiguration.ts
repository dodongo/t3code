import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { materializeStoredSecrets } from "../fork/settings/materializeStoredSecrets.ts";
import { readSettingsFileFromDisk } from "../fork/settings/settingsFileReader.ts";
import { deviceConfigurationFromSettings } from "@dotfiles/device/DeviceEnvironment";
import { DeviceConfigurationSource } from "@dotfiles/device/DeviceServer";

export const t3DeviceConfigurationLayer = Layer.effect(
  DeviceConfigurationSource,
  Effect.gen(function* () {
    const { settingsPath } = yield* ServerConfig;
    let readValid = false;
    const read = readSettingsFileFromDisk.pipe(
      Effect.flatMap(({ settings, valid }) =>
        !valid && readValid
          ? Effect.undefined
          : materializeStoredSecrets(settingsPath, {
              ...DEFAULT_SERVER_SETTINGS,
              deviceHosts: settings.deviceHosts,
              easDeviceHosts: settings.easDeviceHosts,
              simlockDeviceHosts: settings.simlockDeviceHosts,
              secretProviders: settings.secretProviders,
            }).pipe(
              Effect.map((materialized) => ({
                ...deviceConfigurationFromSettings({
                  ...settings,
                  deviceHosts: materialized.deviceHosts,
                  easDeviceHosts: materialized.easDeviceHosts,
                  simlockDeviceHosts: materialized.simlockDeviceHosts,
                  secretProviders: materialized.secretProviders,
                }),
                enableAgentDeviceAccess: valid && settings.enableAgentDeviceAccess,
              })),
              Effect.tap(() =>
                Effect.sync(() => {
                  if (valid) readValid = true;
                }),
              ),
            ),
      ),
    );
    const services = yield* Effect.context<Effect.Services<typeof read>>();
    const fs = yield* FileSystem.FileSystem;
    const revision = fs.stat(settingsPath).pipe(
      Effect.map((info) =>
        [
          info.dev,
          Option.getOrNull(info.ino),
          info.size,
          Option.getOrNull(info.mtime)?.getTime(),
          info.mode,
        ].join(":"),
      ),
      Effect.orElseSucceed(() => null),
    );
    return {
      read: read.pipe(Effect.provideContext(services)),
      watch: Effect.map(revision, (initial) =>
        Stream.make(initial).pipe(
          Stream.concat(Stream.tick("500 millis").pipe(Stream.mapEffect(() => revision))),
          Stream.changes,
          Stream.drop(1),
          Stream.as(undefined),
        ),
      ),
    };
  }),
).pipe(Layer.provide(ServerSecretStore.layer));
