import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { materializeStoredSecrets } from "../fork/settings/materializeStoredSecrets.ts";
import { readSettingsFileFromDisk } from "../fork/settings/settingsFileReader.ts";
import { watchSettingsFile } from "../fork/settings/watchSettingsFile.ts";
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
    const services = yield* Effect.context<
      Effect.Services<typeof read> | Stream.Services<ReturnType<typeof watchSettingsFile>>
    >();
    return {
      read: read.pipe(Effect.provideContext(services)),
      watch: Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const queue = yield* Queue.sliding<void>(1);
        yield* watchSettingsFile(settingsPath, ready).pipe(
          Stream.runForEach(() => Queue.offer(queue, undefined)),
          Effect.provideContext(services),
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(Deferred.succeed(ready, undefined)),
          Effect.forkScoped,
        );
        yield* Deferred.await(ready);
        return Stream.fromQueue(queue);
      }),
    };
  }),
).pipe(Layer.provide(ServerSecretStore.layer));
