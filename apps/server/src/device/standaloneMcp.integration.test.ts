import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { deviceAccessOff } from "./deviceAccess.ts";
import fixture from "../mcp/testFixtures/t3-device-tools.json" with { type: "json" };
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import { deviceMcpLayer } from "./standaloneMcp.ts";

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
    ])("$name", (scenario) =>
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
      }),
    );
  },
);
