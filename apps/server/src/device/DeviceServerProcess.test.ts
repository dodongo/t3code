import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import { realTest } from "../../testkit/realTest.ts";
import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { DeviceServerProcess, layerDeviceServerProcess } from "./DeviceClientRemote.ts";

const hooks = vi.hoisted(() => ({
  spawned: [] as Array<ReadonlyArray<string>>,
  served: [] as Array<string>,
}));

vi.mock("../os-jank.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../os-jank.ts")>()),
  fixPath: () => Effect.void,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const NodeEvents = await import("node:events");
  return {
    ...(await importOriginal<typeof import("node:child_process")>()),
    spawn: (_command: string, args: ReadonlyArray<string>) => {
      hooks.spawned.push(args);
      const child = Object.assign(new NodeEvents.EventEmitter(), { unref: () => {} });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  };
});
vi.mock("@dotfiles/device/DeviceServer", async () => {
  const Effect = await import("effect/Effect");

  return {
    serveDevice: (_layer: unknown, options: { stateDir: string }) =>
      Effect.sync(() => {
        hooks.served.push(options.stateDir);
      }),
  };
});
vi.mock("./t3DeviceConfiguration.ts", async () => ({
  t3DeviceConfigurationLayer: (await import("effect/Layer")).empty,
}));
vi.mock("./standaloneMcp.ts", async () => ({ t3Devices: (await import("effect/Layer")).empty }));

const spawn = (executable: boolean, stateDirName: "dev" | "userdata") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* Effect.provide(
      Effect.service(ServerConfig.ServerConfig),
      ServerConfig.layerTest(baseDir, baseDir),
    );
    const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined, { stateDirName });
    hooks.spawned.length = 0;
    yield* Effect.gen(function* () {
      yield* (yield* DeviceServerProcess).spawn;
    }).pipe(
      Effect.provide(layerDeviceServerProcess),
      Effect.provideService(ServerConfig.ServerConfig, { ...config, ...paths }),
      Effect.provideService(HostProcess.IsExecutable, executable),
    );
    assert.lengthOf(hooks.spawned, 1);
    return { args: hooks.spawned[0]!, stateDir: paths.stateDir };
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("DeviceServerProcess", (it) => {
  realTest(it.effect.each(["dev", "userdata"] as const))(
    "starts a device server in the %s state directory of a single-executable T3 Code",
    (stateDirName) =>
      Effect.gen(function* () {
        const { args, stateDir } = yield* spawn(true, stateDirName);
        assert.deepEqual(args.slice(0, 2), ["device", "serve"]);
        hooks.served.length = 0;
        yield* runCliWith(args, { version: "0.0.0" });
        assert.deepEqual(hooks.served, [stateDir]);
      }),
  );

  it.effect("runs the T3 Code script under Node when T3 Code is not a single executable", () =>
    Effect.gen(function* () {
      const { args } = yield* spawn(false, "userdata");
      assert.deepEqual(args.slice(0, process.execArgv.length + 3), [
        ...process.execArgv,
        process.argv[1],
        "device",
        "serve",
      ]);
    }),
  );
});
