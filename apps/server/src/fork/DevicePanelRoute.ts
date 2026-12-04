import { DeviceId, DevicePlatform, LOCAL_DEVICE_HOST_ID, type ThreadId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { DeviceService } from "../device/DeviceService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import { ServerSettingsService } from "../serverSettings.ts";

export const path = "/mcp/device-panel";

const Body = Schema.Union([
  Schema.Struct({ action: Schema.Literal("check") }),
  Schema.Struct({
    action: Schema.Literal("show"),
    deviceId: DeviceId,
    platform: DevicePlatform,
  }),
  Schema.Struct({ action: Schema.Literal("hide"), deviceId: DeviceId }),
]);

const failure = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error: { code, message } }, { status });

export const unauthorized = failure(401, "unauthorized", "A thread-scoped MCP token is required.");

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const devices = yield* DeviceService;
    const workspaceServices = yield* Effect.context<ThreadManagementService | ProjectService>();
    const settingsService = yield* ServerSettingsService;
    const threads = yield* ThreadManagementService;
    const agentAccess = Effect.fn("DevicePanelRoute.agentAccess")(
      function* (threadId: ThreadId) {
        const settings = yield* settingsService.getSettings;
        const shell = yield* threads.getThreadShell(threadId);
        return (
          shell !== null &&
          settings.enableDeviceSupport &&
          resolveProjectSettings(settings, shell.projectId).settings.enableAgentDeviceAccess
        );
      },
      Effect.orElseSucceed(() => false),
    );
    return HttpRouter.add(
      "POST",
      path,
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.thread === undefined || scope.client !== undefined) return unauthorized;
        const allowed = yield* McpInvocationContext.requireThreadMcpCapability("device").pipe(
          Effect.result,
        );
        if (allowed._tag === "Failure" || !(yield* agentAccess(allowed.success.thread.threadId))) {
          return failure(
            403,
            "agent_access_off",
            'Turn on "Agents can use devices" in Settings > Devices.',
          );
        }
        const body = yield* HttpServerRequest.schemaBodyJson(Body).pipe(Effect.result);
        if (body._tag === "Failure")
          return failure(400, "invalid_request", "Invalid device panel request.");
        const input = body.success;
        const ok = HttpServerResponse.jsonUnsafe({ ok: true });
        if (input.action === "check") return ok;
        const threadId = allowed.success.thread.threadId;
        const target = { threadId, hostId: LOCAL_DEVICE_HOST_ID, deviceId: input.deviceId };
        const operation =
          input.action === "show"
            ? threadWorkspaceRoot(threadId).pipe(
                Effect.provideContext(workspaceServices),
                Effect.flatMap((workspaceRoot) =>
                  devices.open({ ...target, platform: input.platform }, { workspaceRoot }),
                ),
                Effect.map((session) =>
                  HttpServerResponse.jsonUnsafe({ ok: true, deviceId: session.deviceId }),
                ),
              )
            : devices.close(target).pipe(Effect.as(ok));
        return yield* operation.pipe(
          Effect.catch((error) =>
            Effect.succeed(
              error._tag === "DeviceNotFoundError"
                ? failure(404, "not_found", error.message)
                : failure(502, "device_failed", error.message),
            ),
          ),
        );
      }),
    );
  }),
);
