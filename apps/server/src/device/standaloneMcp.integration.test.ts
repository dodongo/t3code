import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { deviceAccessOff } from "./deviceAccess.ts";
import fixture from "../mcp/testFixtures/t3-device-tools.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import { DeviceEnvironment } from "@t3tools/device/DeviceEnvironment";
import * as Scope from "effect/Scope";
import { deviceMcpLayer, standaloneEnvironment } from "./standaloneMcp.ts";

const tools = ["device_list", "device_open", "device_close", "device_screenshot"];

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "device MCP stdio",
  (it) => {
    it.effect.each([
      {
        name: "support off",
        settings: '{"enableAgentDeviceAccess":true,"enableDeviceSupport":false}',
        locked: false,
      },
      {
        name: "access off",
        settings: '{"enableAgentDeviceAccess":false,"enableDeviceSupport":true}',
        locked: false,
      },
      {
        name: "access locked off",
        settings: '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}',
        locked: true,
      },
      { name: "invalid settings", settings: "{invalid", locked: false },
      {
        name: "invalid settings over enabling defaults",
        settings: "{invalid",
        locked: false,
        defaultsOn: true,
      },
      {
        name: "a project override, with no project",
        settings:
          '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true,"projectSettingsOverrides":{"project-1":{"enableAgentDeviceAccess":true}}}',
        locked: false,
      },
    ] as ReadonlyArray<{
      readonly name: string;
      readonly settings: string;
      readonly locked: boolean;
      readonly defaultsOn?: boolean;
    }>)("$name", (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        yield* fs.writeFileString(config.settingsPath, scenario.settings);
        const messages = [
          {
            id: 0,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          },
          { method: "notifications/initialized" },
          { id: 1, method: "tools/list" },
          ...tools.map((name, index) => ({
            id: index + 2,
            method: "tools/call",
            params: { name, arguments: {} },
          })),
        ];
        const encode = (messages: ReadonlyArray<object>) =>
          new TextEncoder().encode(
            messages.map((message) => JSON.stringify({ jsonrpc: "2.0", ...message })).join("\n") +
              "\n",
          );
        const initialReplies = yield* Deferred.make<void>();
        const enabledSettings = '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}';
        const retry = Stream.fromEffect(
          Effect.gen(function* () {
            yield* Deferred.await(initialReplies);
            yield* fs.writeFileString(config.settingsPath, enabledSettings);
            return encode([
              { id: 6, method: "tools/call", params: { name: "device_screenshot", arguments: {} } },
            ]);
          }),
        );
        const output: string[] = [];
        const stdio = Stdio.layerTest({
          stdin: Stream.make(encode(messages)).pipe(Stream.concat(retry)),
          stdout: () =>
            Sink.forEach((chunk) =>
              Effect.sync(() => {
                output.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
                if (output.length === 6) Deferred.doneUnsafe(initialReplies, Exit.void);
              }),
            ),
        });
        const layer = deviceMcpLayer(ThreadId.make("device-mcp-test"), config.cwd).pipe(
          Layer.provide(stdio),
          Layer.provide(Layer.succeed(ServerConfig, config)),
          Layer.provide(
            ManagedPolicy.layerTest(
              scenario.locked
                ? {
                    schemaVersion: 1,
                    organization: "Example Corp",
                    settings: { enableAgentDeviceAccess: { value: false, locked: true } },
                  }
                : scenario.defaultsOn
                  ? {
                      schemaVersion: 1,
                      organization: "Example Corp",
                      settings: {
                        enableAgentDeviceAccess: { value: true, locked: false },
                        enableDeviceSupport: { value: true, locked: false },
                      },
                    }
                  : undefined,
            ),
          ),
        );
        const server = yield* Effect.scoped(
          Layer.build(layer).pipe(Effect.andThen(Effect.never)),
        ).pipe(Effect.forkScoped);
        const exit = yield* Fiber.await(server).pipe(Effect.timeout("2 seconds"));
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
        const responses = output
          .join("")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(responses.find((response) => response.id === 0)?.result.protocolVersion).toBe(
          "2025-06-18",
        );
        expect(JSON.stringify(responses.find((response) => response.id === 1)?.result)).toBe(
          JSON.stringify(fixture),
        );
        for (const [index, name] of tools.entries()) {
          const result = responses.find((response) => response.id === index + 2)?.result;
          expect(result?.isError, name).toBe(true);
          expect(result?.content, name).toEqual([
            { type: "text", text: deviceAccessOff().message },
          ]);
        }
        const retryResult = responses.find((response) => response.id === 6)?.result;
        expect(retryResult?.structuredContent.error).toEqual({
          _tag: "DeviceToolUnavailableError",
          operation: "screenshot",
          failureCount: 1,
          message: scenario.locked
            ? deviceAccessOff().message
            : "No device is open in this thread. Call device_open first.",
        });
        expect(yield* fs.readFileString(config.settingsPath)).toBe(enabledSettings);
        expect(yield* fs.exists(config.dbPath)).toBe(false);
        expect(yield* fs.readDirectory(`${config.stateDir}/device-mcp`)).toEqual([]);
      }),
    );
  },
);

const simlockHost = {
  kind: "simlock",
  id: "pool",
  label: "Device pool",
  gatewayUrl: "https://simlock.test:4700",
  agentToken: "agent-token-fixture",
  maxLeases: 2,
  maxLeaseMinutes: 60,
} as const;

const buildEnvironment = (config: ServerConfig["Service"]) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const services = yield* Layer.buildWithScope(
      standaloneEnvironment.pipe(
        Layer.provide(ManagedPolicy.layerTest(undefined)),
        Layer.provide(Layer.succeed(ServerConfig, config)),
      ),
      scope,
    );
    return { scope, environment: Context.get(services, DeviceEnvironment) };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "device MCP state",
  (it) => {
    it.effect("reads the tokens T3 Code saved in its secret store", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          yield* service.updateSettings({ simlockDeviceHosts: [simlockHost] });
        }).pipe(
          Effect.provide(
            ServerSettings.layer.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(ManagedPolicy.layerTest(undefined)),
              Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
              Layer.provide(Layer.succeed(ServerConfig, config)),
            ),
          ),
        );
        expect(yield* fs.readFileString(config.settingsPath)).not.toContain(simlockHost.agentToken);
        const { scope, environment } = yield* buildEnvironment(config);
        const settings = yield* environment.getSettings;
        expect(settings.simlockDeviceHosts[0]?.agentToken).toBe(simlockHost.agentToken);
        yield* Scope.close(scope, Exit.void);
      }),
    );

    it.effect("gives each process its own state directory and removes it on exit", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        const build = Effect.map(buildEnvironment(config), ({ scope, environment }) => ({
          scope,
          stateDir: environment.stateDir,
        }));
        const first = yield* build;
        const second = yield* build;
        expect(first.stateDir).not.toBe(second.stateDir);
        for (const { stateDir } of [first, second]) {
          expect(stateDir.startsWith(`${config.stateDir}/device-mcp/`)).toBe(true);
          expect(yield* fs.exists(stateDir)).toBe(true);
        }
        yield* Scope.close(first.scope, Exit.void);
        expect(yield* fs.exists(first.stateDir)).toBe(false);
        expect(yield* fs.exists(second.stateDir)).toBe(true);
        yield* Scope.close(second.scope, Exit.void);
        expect(yield* fs.readDirectory(`${config.stateDir}/device-mcp`)).toEqual([]);
      }),
    );
  },
);

it.live("follows a symlinked settings file when its target is replaced", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const targetDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const target = `${targetDir}/settings.json`;
    yield* fs.writeFileString(target, JSON.stringify({ simlockDeviceHosts: [simlockHost] }));
    yield* fs.makeDirectory((yield* Path.Path).dirname(config.settingsPath), {
      recursive: true,
    });
    yield* fs.symlink(target, config.settingsPath);
    const { scope, environment } = yield* buildEnvironment(config);
    const changes = yield* environment.subscribeChanges.pipe(Scope.provide(scope));
    const next = yield* Stream.runHead(changes).pipe(Effect.forkScoped);
    yield* fs.writeFileString(`${targetDir}/settings.json.tmp`, "{}");
    yield* fs.rename(`${targetDir}/settings.json.tmp`, target);
    const settings = yield* Fiber.join(next).pipe(Effect.timeout("5 seconds"));
    expect(Option.map(settings, (value) => value.simlockDeviceHosts)).toEqual(Option.some([]));
    yield* Scope.close(scope, Exit.void);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);
