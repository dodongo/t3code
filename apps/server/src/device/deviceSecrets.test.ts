import { expect, it } from "@effect/vitest";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DeviceSecrets } from "@dotfiles/device/DeviceSecrets";
import { SecretResolver } from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { layerDeviceSecrets } from "./deviceSecrets.ts";

const decodeExpo = Schema.decodeUnknownSync(EasDeviceHostConfig);
const decodeSimlock = Schema.decodeUnknownSync(SimlockDeviceHostConfig);

it.effect("resolves Expo and Simlock credentials through the host resolver", () =>
  Effect.gen(function* () {
    const expo = decodeExpo({
      kind: "eas",
      id: "expo",
      label: "Expo",
      accessToken: { provider: "work", reference: "expo" },
    });
    const simlock = decodeSimlock({
      kind: "simlock",
      id: "simlock",
      label: "Simlock",
      gatewayUrl: "https://simlock.test:4700",
      agentToken: { provider: "work", reference: "simlock" },
    });
    const secrets = yield* DeviceSecrets;
    expect(yield* secrets.require(expo.accessToken)).toBe("expo-token");
    expect(yield* secrets.require(simlock.agentToken)).toBe("simlock-token");
    expect(yield* secrets.require("literal-token")).toBe("literal-token");
    expect(
      yield* Effect.flip(
        secrets.require({ provider: SecretProviderId.make("work"), reference: "missing" }),
      ),
    ).toMatchObject({ _tag: "SettingsSecretUnresolvedError", provider: "Work" });
  }).pipe(
    Effect.provide(
      layerDeviceSecrets.pipe(
        Layer.provide(
          Layer.succeed(SecretResolver, {
            read: (references) =>
              Effect.succeed(
                references.map(({ reference }) =>
                  reference === "missing" ? undefined : reference + "-token",
                ),
              ),
            label: () => Effect.succeed("Work"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
  ),
);
