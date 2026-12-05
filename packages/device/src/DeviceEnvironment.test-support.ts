import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { DeviceEnvironment, type DeviceSettings } from "./DeviceEnvironment.ts";

export const layerSettings = (overrides: Partial<DeviceSettings> = {}) =>
  Layer.effect(
    DeviceEnvironment,
    Effect.gen(function* () {
      const settings = yield* Ref.make<DeviceSettings>({
        ...DEFAULT_SERVER_SETTINGS,
        ...overrides,
      });
      return {
        baseDir: "",
        stateDir: "",
        environmentIdPath: "",
        getSettings: Ref.get(settings),
        updateSettings: Effect.fn("DeviceEnvironment.updateSettings")((patch) =>
          Ref.updateAndGet(settings, (value) => ({ ...value, ...patch })),
        ),
        subscribeChanges: Effect.succeed(Stream.empty),
      };
    }),
  );

export const layerTest = (
  baseDirOrPrefix: string | { readonly prefix: string },
  overrides: Partial<DeviceSettings> = {},
) =>
  Layer.effect(
    DeviceEnvironment,
    Effect.gen(function* () {
      const settings = yield* DeviceEnvironment;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir =
        typeof baseDirOrPrefix === "string"
          ? baseDirOrPrefix
          : yield* fs.realPath(yield* fs.makeTempDirectoryScoped(baseDirOrPrefix));
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      return {
        ...settings,
        baseDir,
        stateDir,
        environmentIdPath: path.join(stateDir, "environment-id"),
      };
    }),
  ).pipe(Layer.provide(layerSettings(overrides)));
