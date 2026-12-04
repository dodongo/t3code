import { expect, it } from "@effect/vitest";
import {
  DeviceNotFoundError,
  DeviceOperationError,
  EnvironmentId,
  LOCAL_DEVICE_HOST_ID,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";

import { DeviceService } from "../device/DeviceService.ts";
import { layerDevicePanel } from "../mcp/McpHttpServer.ts";
import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { path } from "./DevicePanelRoute.ts";

const threadId = ThreadId.make("device-panel-thread");
const scope: McpThreadInvocationScope = {
  environmentId: EnvironmentId.make("device-panel-env"),
  thread: {
    threadId,
    providerSessionId: "panel",
    providerInstanceId: ProviderInstanceId.make("pi"),
  },
  client: undefined,
  requestNamespace: "panel",
  capabilities: new Set(["device"]),
  issuedAt: 1,
};

const fixture = Effect.acquireRelease(
  Effect.sync(() => {
    const calls: unknown[] = [];
    const routes = layerDevicePanel.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mock(McpSessionRegistry)({
          resolve: (token) =>
            Effect.succeed(
              token === "enabled"
                ? scope
                : token === "disabled"
                  ? { ...scope, capabilities: new Set() }
                  : undefined,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.sync(() => {
              expect(id).toBe(threadId);
              return { ...liveThreadShell(id), worktreePath: "/workspace/device-panel" };
            }),
        }),
      ),
      Layer.provide(Layer.mock(ProjectService)({})),
      Layer.provide(
        Layer.mock(DeviceService)({
          open: (target, context) =>
            Effect.sync(() => {
              calls.push(["show", target, context]);
              return { ...target, hostId: LOCAL_DEVICE_HOST_ID, openedAt: "2026-10-23T00:00:00Z" };
            }),
          close: (target) =>
            Effect.gen(function* () {
              calls.push(["hide", target]);
              if (target.deviceId === "missing")
                return yield* new DeviceNotFoundError({
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: target.deviceId,
                });
              if (target.deviceId === "failed")
                return yield* new DeviceOperationError({
                  operation: "close",
                  reason: "hub_rejected",
                  cause: "fixture",
                });
            }),
          agentTarget: () => Effect.die("Panel requests must not call agentTarget"),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    const post = (body: string, authorization = "Bearer enabled") =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost${path}`, {
            method: "POST",
            body,
            headers: { authorization, "content-type": "application/json" },
          }),
        );
        return [response.status, await response.json()];
      });
    return { calls, post, dispose };
  }),
  ({ dispose }) => Effect.promise(dispose),
);

it.effect("device panel handles check, show and hide with the authenticated thread", () =>
  Effect.gen(function* () {
    const { calls, post } = yield* fixture;
    expect(yield* post('{"action":"check"}')).toEqual([200, { ok: true }]);
    expect(calls).toEqual([]);
    expect(yield* post('{"action":"show","deviceId":"udid","platform":"ios"}')).toEqual([
      200,
      { ok: true },
    ]);
    expect(yield* post('{"action":"show","deviceId":"udid","platform":"android"}')).toEqual([
      200,
      { ok: true },
    ]);
    expect(yield* post('{"action":"hide","deviceId":"udid"}')).toEqual([200, { ok: true }]);
    const target = { threadId, hostId: LOCAL_DEVICE_HOST_ID, deviceId: "udid" };
    expect(calls).toEqual([
      ["show", { ...target, platform: "ios" }, { workspaceRoot: "/workspace/device-panel" }],
      ["show", { ...target, platform: "android" }, { workspaceRoot: "/workspace/device-panel" }],
      ["hide", target],
    ]);
  }),
);

it.effect(
  "device panel rejects missing capability, invalid credentials and bad JSON before touching devices",
  () =>
    Effect.gen(function* () {
      const { calls, post } = yield* fixture;
      for (const credential of ["", "Basic enabled", "Bearer wrong"]) {
        expect(yield* post('{"action":"check"}', credential)).toEqual([
          401,
          { error: { code: "unauthorized", message: expect.any(String) } },
        ]);
      }
      for (const body of [
        '{"action":"check"}',
        '{"action":"show","deviceId":"udid","platform":"ios"}',
        '{"action":"hide","deviceId":"udid"}',
      ]) {
        expect(yield* post(body, "Bearer disabled")).toEqual([
          403,
          {
            error: {
              code: "agent_access_off",
              message: expect.stringContaining('"Agents can use devices" in Settings > Devices'),
            },
          },
        ]);
      }
      for (const body of [
        "{",
        "{}",
        '{"action":"hide"}',
        '{"action":"show","deviceId":"udid","platform":"windows"}',
      ]) {
        expect(yield* post(body)).toEqual([
          400,
          { error: { code: "invalid_request", message: expect.any(String) } },
        ]);
      }
      expect(calls).toEqual([]);
    }),
);

it.effect("device panel maps device failures and preserves their messages", () =>
  Effect.gen(function* () {
    const { post } = yield* fixture;
    expect(yield* post('{"action":"hide","deviceId":"missing"}')).toEqual([
      404,
      { error: { code: "not_found", message: "Device missing was not found on host local." } },
    ]);
    expect(yield* post('{"action":"hide","deviceId":"failed"}')).toEqual([
      502,
      {
        error: {
          code: "device_failed",
          message: new DeviceOperationError({
            operation: "close",
            reason: "hub_rejected",
            cause: "fixture",
          }).message,
        },
      },
    ]);
  }),
);
