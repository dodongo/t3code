import { DeviceEnvironment } from "@dotfiles/device/DeviceEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const layer = Layer.effect(
  DeviceEnvironment,
  Effect.gen(function* () {
    const { baseDir, stateDir, environmentIdPath } = yield* ServerConfig;
    const settings = yield* ServerSettingsService;
    return {
      baseDir,
      stateDir,
      environmentIdPath,
      getSettings: settings.getSettings,
      subscribeChanges: settings.subscribeChanges,
      updateSettings: settings.updateSettings,
    };
  }),
);
