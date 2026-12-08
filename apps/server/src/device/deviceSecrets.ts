import { DeviceSecrets } from "@dotfiles/device/DeviceSecrets";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import { requireSettingsSecret } from "@t3tools/secret-provider-core/server/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const layerDeviceSecrets = Layer.effect(
  DeviceSecrets,
  Effect.map(SecretResolver, (resolver) => ({
    require: Effect.fn("DeviceSecrets.require")((value) => requireSettingsSecret(resolver, value)),
  })),
);
