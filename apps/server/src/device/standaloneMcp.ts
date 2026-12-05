import { DEFAULT_SERVER_SETTINGS, type ServerSettingsError } from "@t3tools/contracts";
import { DeviceEnvironment } from "@dotfiles/device/DeviceEnvironment";
import * as DeviceService from "@dotfiles/device/DeviceService";
import { DeviceToolkit } from "@dotfiles/device/tools";
import { Toolkit } from "effect/ai";
import * as DeviceNet from "@dotfiles/device/internal/Net";
import { layerDeviceSecrets } from "./deviceSecrets.ts";
import * as ProcessRunner from "@dotfiles/device/internal/processRunner";
import * as Context from "effect/Context";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../secrets/secretProviderDefinitions.ts";
import {
  DeviceConfiguration,
  deviceConfigurationFromSettings,
} from "@dotfiles/device/DeviceEnvironment";

const { device_list, device_open, device_close, device_screenshot } = DeviceToolkit.tools;
export const standardToolkit = Toolkit.make(device_list, device_open, device_close);
export const screenshotToolkit = Toolkit.make(device_screenshot);

export class DeviceConfigurationSource extends Context.Service<
  DeviceConfigurationSource,
  {
    readonly read: Effect.Effect<DeviceConfiguration, ServerSettingsError>;
    readonly watch: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/device/standaloneMcp/DeviceConfigurationSource") {}

export class StandaloneConfiguration extends Context.Service<
  StandaloneConfiguration,
  {
    readonly current: Effect.Effect<DeviceConfiguration | undefined>;
    readonly replace: (config: DeviceConfiguration) => Effect.Effect<void>;
    readonly lock: Semaphore.Semaphore;
    readonly sourceChanges: Stream.Stream<void>;
    readonly readSourceChange: (
      force?: boolean,
    ) => Effect.Effect<DeviceConfiguration | undefined, ServerSettingsError>;
  }
>()("t3/device/standaloneMcp/StandaloneConfiguration") {}

const sameConfig = Schema.toEquivalence(DeviceConfiguration);

export const standaloneConfigurationLayer = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = path.join(config.stateDir, "device", "runtime");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const source = Option.getOrUndefined(yield* Effect.serviceOption(DeviceConfigurationSource));
    const sourceChanges = source === undefined ? Stream.empty : yield* source.watch;
    let current = source === undefined ? undefined : yield* source.read;
    let lastSource = current;
    const defaults = deviceConfigurationFromSettings(DEFAULT_SERVER_SETTINGS);
    const changes = yield* PubSub.unbounded<DeviceConfiguration>();
    const lock = yield* Semaphore.make(1);
    const replace = Effect.fn("StandaloneConfiguration.replace")(function* (
      settings: DeviceConfiguration,
    ) {
      if (current !== undefined && sameConfig(current, settings)) return;
      current = settings;
      yield* PubSub.publish(changes, settings);
    }, Effect.uninterruptible);
    return Context.make(StandaloneConfiguration, {
      current: Effect.sync(() => current),
      replace,
      lock,
      sourceChanges,
      readSourceChange: (force = false) =>
        source?.read.pipe(
          Effect.map((settings) => {
            if (!force && lastSource !== undefined && sameConfig(lastSource, settings))
              return undefined;
            lastSource = settings;
            return settings;
          }),
        ) ?? Effect.undefined,
    }).pipe(
      Context.add(DeviceEnvironment, {
        baseDir: config.baseDir,
        stateDir,
        environmentIdPath: config.environmentIdPath,
        getSettings: Effect.sync(() => current ?? defaults),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        updateSettings: (patch) =>
          Effect.suspend(() => {
            const settings = current ?? defaults;
            const next = { ...settings, ...patch };
            return settings.enableDeviceSupport === next.enableDeviceSupport &&
              settings.enableAgentDeviceAccess === next.enableAgentDeviceAccess &&
              settings.deviceOnboardingCompleted === next.deviceOnboardingCompleted
              ? Effect.void
              : replace(next);
          }),
      }),
    );
  }),
);

export const devices = DeviceService.layer.pipe(
  Layer.provide(
    layerDeviceSecrets.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.map(StandaloneConfiguration, ({ current }) =>
            SecretResolverCore.layer({
              drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
              secretProviders: current.pipe(
                Effect.map((settings) => settings?.secretProviders ?? {}),
              ),
            }),
          ),
        ),
      ),
    ),
  ),
  Layer.provide(DeviceNet.layer),
  Layer.provide(ProcessRunner.layer),
);
