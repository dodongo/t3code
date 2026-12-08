import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as ServerConfig from "../../config.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { readSettingsFileFromDisk } from "./settingsFileReader.ts";

const testLayers = Layer.mergeAll(
  ManagedPolicy.layerTest({
    schemaVersion: 1,
    organization: "Example Corp",
    settings: {
      enableAgentDeviceAccess: { value: false, locked: true },
      defaultAutoPull: { value: true, locked: false },
    },
  }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-reader-test-" }),
).pipe(Layer.provide(NodeServices.layer));

it.layer(testLayers)("readSettingsFileFromDisk", (it) => {
  it.effect.each([
    {
      name: "valid settings",
      contents: '{"enableAgentDeviceAccess":true,"defaultAutoPull":false}',
      valid: true,
      autoPull: false,
      runtimeMode: "full-access",
    },
    {
      name: "malformed JSON",
      contents: '{"enableAgentDeviceAccess":true,',
      valid: false,
      autoPull: true,
      runtimeMode: "approval-required",
    },
    {
      name: "invalid legacy provider settings",
      contents: '{"enableAgentDeviceAccess":true,"providers":false}',
      valid: false,
      autoPull: true,
      runtimeMode: "approval-required",
    },
    {
      name: "missing file",
      failure: "NotFound",
      valid: true,
      autoPull: true,
      runtimeMode: "full-access",
    },
    {
      name: "unreadable file",
      failure: "PermissionDenied",
      valid: false,
      autoPull: true,
      runtimeMode: "full-access",
    },
  ] as const)("marks $name valid=$valid while applying managed policy", (scenario) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = FileSystem.makeNoop({
        readFileString: (path) => {
          assert.equal(path, settingsPath);
          return "contents" in scenario
            ? Effect.succeed(scenario.contents)
            : Effect.fail(
                PlatformError.systemError({
                  _tag: scenario.failure,
                  module: "FileSystem",
                  method: "readFileString",
                }),
              );
        },
      });
      const result = yield* Effect.provideService(
        readSettingsFileFromDisk,
        FileSystem.FileSystem,
        fs,
      );
      assert.equal(result.valid, scenario.valid);
      assert.equal(result.settings.enableAgentDeviceAccess, false);
      assert.equal(result.settings.defaultAutoPull, scenario.autoPull);
      assert.equal(result.settings.defaultRuntimeMode, scenario.runtimeMode);
      const settings = yield* Effect.provideService(
        ServerSettings.readServerSettingsFromDisk,
        FileSystem.FileSystem,
        fs,
      );
      assert.deepEqual(settings, result.settings);
    }),
  );
});
