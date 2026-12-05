import { describe, expect, it } from "@effect/vitest";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "./device.ts";
import {
  acceptsSecretReference,
  secretReferencesInSettings,
  withSettingsSecrets,
} from "./settingsSecretValue.ts";
import { SecretProviderId } from "./secretReference.ts";
import { DEFAULT_SERVER_SETTINGS, secretSettingsFields } from "./settings.ts";
import { DEFAULT_DEVICE_SETTINGS } from "@dotfiles/device/DeviceEnvironment";

describe("device settings", () => {
  it("marks the Expo access token as a secret setting", () => {
    expect(secretSettingsFields(EasDeviceHostConfig)).toEqual(["accessToken"]);
    expect(secretSettingsFields(SimlockDeviceHostConfig)).toEqual(["agentToken"]);
  });

  it("discovers and materializes references in device host credentials", () => {
    const reference = { provider: SecretProviderId.make("work"), reference: "token" };
    for (const [schema, field] of [
      [EasDeviceHostConfig, "accessToken"],
      [SimlockDeviceHostConfig, "agentToken"],
    ] as const) {
      const fields =
        schema === EasDeviceHostConfig
          ? EasDeviceHostConfig.fields.accessToken
          : SimlockDeviceHostConfig.fields.agentToken;
      expect(acceptsSecretReference(fields)).toBe(true);
      const settings = { [field]: reference };
      const slots = secretReferencesInSettings(schema, settings);
      expect(slots).toEqual([{ field, key: undefined, reference }]);
      expect(
        withSettingsSecrets(
          settings,
          slots.map((slot) => ({ ...slot, value: "value" })),
        ),
      ).toEqual({ [field]: "value" });
    }
  });

  it("uses the device defaults", () => {
    expect(DEFAULT_SERVER_SETTINGS).toMatchObject(DEFAULT_DEVICE_SETTINGS);
  });
});
