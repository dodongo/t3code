import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SshDeviceHostConfigs, EasDeviceHostConfigs, SimlockDeviceHostConfigs } from "./schemas.ts";
import { SecretProviderId, SecretProviderSlug } from "./secretValue.ts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

const SecretProviderKind = SecretProviderSlug.pipe(Schema.brand("SecretProviderKind"));

/** Kinds decode their own config; unknown-kind envelopes round-trip verbatim across versions. */
const SecretProviderConfig = Schema.Struct({
  kind: SecretProviderKind,
  label: TrimmedNonEmptyString,
  config: Schema.optionalKey(Schema.Unknown),
});

export type DeviceSettings = typeof DeviceSettingsSchema.Type;
const DeviceSettingsSchema = Schema.Struct({
  enableDeviceSupport: Schema.Boolean,
  enableAgentDeviceAccess: Schema.Boolean,
  deviceOnboardingCompleted: Schema.Boolean,
  deviceHosts: SshDeviceHostConfigs,
  easDeviceHosts: EasDeviceHostConfigs,
  simlockDeviceHosts: SimlockDeviceHostConfigs,
  simlockDeviceHostsEnabled: Schema.Boolean,
});
export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  enableDeviceSupport: false,
  enableAgentDeviceAccess: false,
  deviceOnboardingCompleted: false,
  deviceHosts: [],
  easDeviceHosts: [],
  simlockDeviceHosts: [],
  simlockDeviceHostsEnabled: false,
};
type ServerSettingsError = Error & { readonly _tag: "ServerSettingsError" };

export const DeviceConfiguration = Schema.Struct({
  ...DeviceSettingsSchema.fields,
  deviceHosts: Schema.toType(SshDeviceHostConfigs),
  easDeviceHosts: Schema.toType(EasDeviceHostConfigs),
  simlockDeviceHosts: Schema.toType(SimlockDeviceHostConfigs),
  secretProviders: Schema.toType(Schema.Record(SecretProviderId, SecretProviderConfig)),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    Schema.Struct({
      enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type DeviceConfiguration = typeof DeviceConfiguration.Type;

export const deviceConfigurationFromSettings = (
  settings: DeviceSettings &
    Pick<DeviceConfiguration, "secretProviders" | "projectSettingsOverrides">,
): DeviceConfiguration => ({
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
