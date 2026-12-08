import { StandaloneConfiguration, devices } from "@dotfiles/device/DeviceServer";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../secrets/secretProviderDefinitions.ts";
import { layerDeviceSecrets } from "./deviceSecrets.ts";

export const t3Devices = devices(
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
);
