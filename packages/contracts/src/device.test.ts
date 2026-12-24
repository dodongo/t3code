import { describe, expect, it } from "@effect/vitest";

import * as Schema from "effect/Schema";
import { DeviceServiceState, EasDeviceHostConfig, SimlockDeviceHostConfig } from "./device.ts";

import { secretSettingsFields, DEFAULT_SERVER_SETTINGS } from "./settings.ts";
import { DEFAULT_DEVICE_SETTINGS } from "@dotfiles/device/DeviceEnvironment";
import { SecretProviderId } from "./secretReference.ts";

import {
  acceptsSecretReference,
  secretReferencesInSettings,
  withSettingsSecrets,
} from "./settingsSecretValue.ts";

const encodeState = Schema.encodeSync(DeviceServiceState);
const decodeState = Schema.decodeUnknownSync(DeviceServiceState);
// The host summary as clients decoded it before Expo hosts existed.
const decodeOlderState = Schema.decodeUnknownSync(
  Schema.Struct({
    hosts: Schema.Array(
      Schema.Struct({ id: Schema.String, kind: Schema.Literals(["local", "ssh"]) }),
    ),
  }),
);

describe("configured device hosts", () => {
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

describe("device state for clients from before Expo hosts", () => {
  const summary = {
    label: "Host",
    platforms: [],
    hubInstalled: true,
    agentDeviceInstalled: true,
  };
  const state = {
    hosts: [
      { ...summary, id: "local", kind: "local" as const },
      { ...summary, id: "eas", kind: "eas" as const },
      { ...summary, id: "pool", kind: "simlock" as const },
    ],
    hostStatus: "ready" as const,
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 1,
  };

  it("sends Expo and Simlock hosts where an older client does not look, and reads them back", () => {
    const wire = encodeState(state);
    expect(decodeOlderState(wire).hosts.map((host) => host.id)).toEqual(["local"]);
    expect(decodeState(wire).hosts).toEqual(state.hosts);
  });
});
