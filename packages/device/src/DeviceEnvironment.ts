import {
  ProjectId,
  ProjectSettingsOverrides,
  ServerSettings,
  type ServerSettingsError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

const fields = ServerSettings.fields;

export const DeviceConfiguration = Schema.Struct({
  enableDeviceSupport: Schema.toType(fields.enableDeviceSupport),
  enableAgentDeviceAccess: Schema.toType(fields.enableAgentDeviceAccess),
  deviceOnboardingCompleted: Schema.toType(fields.deviceOnboardingCompleted),
  deviceHosts: Schema.toType(fields.deviceHosts),
  easDeviceHosts: Schema.toType(fields.easDeviceHosts),
  simlockDeviceHosts: Schema.toType(fields.simlockDeviceHosts),
  simlockDeviceHostsEnabled: Schema.toType(fields.simlockDeviceHostsEnabled),
  secretProviders: Schema.toType(fields.secretProviders),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    Schema.Struct({
      enableAgentDeviceAccess: ProjectSettingsOverrides.fields.enableAgentDeviceAccess,
    }),
  ),
});
export type DeviceConfiguration = typeof DeviceConfiguration.Type;

export const deviceConfigurationFromSettings = (settings: ServerSettings): DeviceConfiguration => ({
  enableDeviceSupport: settings.enableDeviceSupport,
  enableAgentDeviceAccess: settings.enableAgentDeviceAccess,
  deviceOnboardingCompleted: settings.deviceOnboardingCompleted,
  deviceHosts: settings.deviceHosts,
  easDeviceHosts: settings.easDeviceHosts,
  simlockDeviceHosts: settings.simlockDeviceHosts,
  simlockDeviceHostsEnabled: settings.simlockDeviceHostsEnabled,
  secretProviders: settings.secretProviders,
  projectSettingsOverrides: Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(([id, override]) => [
      id,
      override.enableAgentDeviceAccess === undefined
        ? {}
        : { enableAgentDeviceAccess: override.enableAgentDeviceAccess },
    ]),
  ),
});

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
