import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { resolveCliAuthConfig } from "./config.ts";
import { deviceEndpointPath } from "./deviceEndpoint.ts";
import { resolveDeviceShim } from "./deviceShim.ts";

const cliEndpoint = (
  home: string,
  flags: { readonly baseDir?: string; readonly devUrl?: string },
  env: Record<string, string>,
) =>
  resolveCliAuthConfig(
    {
      baseDir: Option.fromUndefinedOr(flags.baseDir),
      devUrl: Option.fromUndefinedOr(flags.devUrl).pipe(Option.map((url) => new URL(url))),
    },
    Option.none(),
  ).pipe(
    Effect.map((config) => deviceEndpointPath(config.stateDir)),
    Effect.provide(
      Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
    Effect.provideService(HostProcess.HomeDirectory, home),
  );

describe("resolveDeviceShim", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("finds the same endpoint as the full CLI", () =>
      Effect.gen(function* () {
        const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const cases = [
          { args: [], flags: {}, env: {} },
          { args: [], flags: {}, env: { VITE_DEV_SERVER_URL: "http://localhost:5733" } },
          { args: ["--base-dir", "~/custom"], flags: { baseDir: "~/custom" }, env: {} },
          {
            args: ["--base-dir=~/custom", "--dev-url", "http://localhost:5733"],
            flags: { baseDir: "~/custom", devUrl: "http://localhost:5733" },
            env: {},
          },
          {
            args: [],
            flags: {},
            env: { T3CODE_HOME: `${home}/env`, VITE_DEV_SERVER_URL: "http://localhost:5733" },
          },
          {
            args: ["--dev-url=http://localhost:5733"],
            flags: { devUrl: "http://localhost:5733" },
            env: { T3CODE_HOME: "  " },
          },
        ];
        for (const { args, flags, env } of cases) {
          expect(resolveDeviceShim(args, { env, home, cwd: home })?.endpointPath).toBe(
            yield* cliEndpoint(home, flags, env),
          );
        }
      }),
    );
  });

  it("passes the location flags to the server and binds the session to the working directory", () => {
    expect(
      resolveDeviceShim(["--base-dir", "/data", "--dev-url=http://localhost:5733"], {
        env: {},
        home: "/home",
        cwd: "/work/app",
      }),
    ).toMatchObject({
      serveArgs: ["--base-dir=/data", "--dev-url=http://localhost:5733/"],
      workspaceRoot: "/work/app",
    });
    expect(
      resolveDeviceShim(["--base-dir=-devices"], { env: {}, home: "/home", cwd: "/home" })
        ?.serveArgs,
    ).toEqual(["--base-dir=-devices"]);
  });

  it.each([
    [["--help"]],
    [["--log-level", "debug"]],
    [["--base-dir"]],
    [["--base-dir", "--help"]],
    [["--base-dir", "/a", "--base-dir", "/b"]],
    [["--dev-url", "not a url"]],
  ])("leaves %j to the full CLI", (args) => {
    expect(resolveDeviceShim(args, { env: {}, home: "/home", cwd: "/home" })).toBeUndefined();
  });

  it("leaves an invalid dev URL in the environment to the full CLI", () => {
    expect(
      resolveDeviceShim([], {
        env: { VITE_DEV_SERVER_URL: "not a url" },
        home: "/home",
        cwd: "/home",
      }),
    ).toBeUndefined();
  });
});
