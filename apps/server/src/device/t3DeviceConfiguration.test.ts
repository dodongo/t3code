import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { realTest } from "../../testkit/realTest.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { DeviceConfigurationSource } from "@dotfiles/device/DeviceServer";
import { t3DeviceConfigurationLayer } from "./t3DeviceConfiguration.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3DeviceConfigurationLayer",
  (it) => {
    realTest(it.effect)(
      "read: reports no settings when the file becomes invalid after a valid read",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped();
          const config = yield* resolveCliAuthConfig(
            { baseDir: Option.some(baseDir) },
            Option.none(),
          );
          yield* fs.makeDirectory(config.stateDir, { recursive: true });
          yield* fs.writeFileString(
            config.settingsPath,
            '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}',
          );
          const source = yield* Effect.provide(
            Effect.service(DeviceConfigurationSource),
            t3DeviceConfigurationLayer.pipe(
              Layer.provide(ManagedPolicy.layerTest(undefined)),
              Layer.provide(Layer.succeed(ServerConfig, config)),
            ),
          );
          const valid = yield* source.read;
          expect([valid?.enableDeviceSupport, valid?.enableAgentDeviceAccess]).toEqual([
            true,
            true,
          ]);
          yield* fs.writeFileString(config.settingsPath, "{invalid");
          expect(yield* source.read).toBeUndefined();
        }),
    );
  },
);
