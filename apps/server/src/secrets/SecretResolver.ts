import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import type { ServerSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";
import * as Settings from "../serverSettings.ts";

export const layerFromSettings = <E, R>(
  getSettings: Effect.Effect<Pick<ServerSettings, "secretProviders">, E, R>,
) =>
  Layer.unwrap(
    Effect.map(Effect.context<R>(), (services) =>
      SecretResolverCore.layer({
        drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
        secretProviders: getSettings.pipe(
          Effect.provideContext(services),
          Effect.map((settings) => settings.secretProviders),
          Effect.orElseSucceed((): ServerSettings["secretProviders"] => ({})),
        ),
      }),
    ),
  );

export const layer = Layer.unwrap(
  Effect.map(Settings.ServerSettingsService, (settings) => layerFromSettings(settings.getSettings)),
);
