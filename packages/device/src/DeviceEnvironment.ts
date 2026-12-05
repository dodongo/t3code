import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

export type DeviceSettings = Pick<
  ServerSettings,
  | "enableDeviceSupport"
  | "enableAgentDeviceAccess"
  | "deviceOnboardingCompleted"
  | "deviceHosts"
  | "easDeviceHosts"
  | "simlockDeviceHosts"
  | "simlockDeviceHostsEnabled"
>;

export class DeviceEnvironment extends Context.Service<
  DeviceEnvironment,
  {
    readonly baseDir: string;
    readonly stateDir: string;
    readonly environmentIdPath: string;
    readonly getSettings: Effect.Effect<DeviceSettings, ServerSettingsError>;
    readonly subscribeChanges: Effect.Effect<Stream.Stream<DeviceSettings>, never, Scope.Scope>;
    readonly updateSettings: (
      patch: Partial<
        Pick<
          DeviceSettings,
          "enableDeviceSupport" | "enableAgentDeviceAccess" | "deviceOnboardingCompleted"
        >
      >,
    ) => Effect.Effect<unknown, ServerSettingsError>;
  }
>()("@t3tools/device/DeviceEnvironment") {}
