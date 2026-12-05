import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { SettingsSecretValue } from "./secretValue.ts";

export interface DeviceSecretError extends Error {
  readonly _tag: "SettingsSecretUnresolvedError";
}

export class DeviceSecrets extends Context.Service<
  DeviceSecrets,
  { readonly require: (value: SettingsSecretValue) => Effect.Effect<string, DeviceSecretError> }
>()("@t3tools/device/DeviceSecrets") {}
