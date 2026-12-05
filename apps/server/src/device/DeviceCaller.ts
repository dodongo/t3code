import { DeviceToolUnavailableError } from "@t3tools/contracts";
import { DeviceCaller } from "@t3tools/device/DeviceCaller";
import { handlers } from "@t3tools/device/handlers";
import * as Tools from "@t3tools/device/tools";
import { McpSchema, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ServerConfig } from "../config.ts";
import { hiddenOutsideDeviceMount } from "../fork/deviceMount/visibility.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";

const requireDeviceAccess = McpInvocationContext.requireThreadMcpCapability("device").pipe(
  Effect.map((scope) => scope.thread.threadId),
  Effect.mapError(
    () =>
      new DeviceToolUnavailableError({
        reason:
          "Agent device access is turned off for this environment. Ask the user to turn on the Device hub and Agent device access in Settings > Integrations > Devices; it applies when the agent session next starts, such as in a new thread.",
      }),
  ),
);

const layerCaller = Layer.effect(
  DeviceCaller,
  Effect.map(Effect.context<McpInvocationContext.McpInvocationContext>(), (context) => ({
    requireDeviceAccess: Effect.provideContext(requireDeviceAccess, context),
    workspaceRoot: () => Effect.die("This tool does not open a device"),
  })),
);

const layerOpenCaller = Layer.effect(
  DeviceCaller,
  Effect.map(
    Effect.context<
      McpInvocationContext.McpInvocationContext | ProjectService | ThreadManagementService
    >(),
    (context) => ({
      requireDeviceAccess: Effect.provideContext(requireDeviceAccess, context),
      workspaceRoot: (threadId) => Effect.provideContext(threadWorkspaceRoot(threadId), context),
    }),
  ),
);

const DeviceListTool = Tools.DeviceListTool.addDependency(McpInvocationContext.McpInvocationContext)
  .addDependency(ThreadManagementService)
  .annotate(McpSchema.EnabledWhen, hiddenOutsideDeviceMount);
const DeviceCloseTool = Tools.DeviceCloseTool.addDependency(
  McpInvocationContext.McpInvocationContext,
)
  .addDependency(ThreadManagementService)
  .annotate(McpSchema.EnabledWhen, hiddenOutsideDeviceMount);
const DeviceOpenTool = Tools.DeviceOpenTool.addDependency(McpInvocationContext.McpInvocationContext)
  .addDependency(ThreadManagementService)
  .addDependency(FileSystem.FileSystem)
  .addDependency(Path.Path)
  .addDependency(ServerConfig)
  .addDependency(ProjectService)
  .annotate(McpSchema.EnabledWhen, hiddenOutsideDeviceMount);
export const DeviceScreenshotTool = Tools.DeviceScreenshotTool.addDependency(
  McpInvocationContext.McpInvocationContext,
)
  .addDependency(ThreadManagementService)
  .annotate(McpSchema.EnabledWhen, hiddenOutsideDeviceMount);

export const DeviceStandardToolkit = Toolkit.make(DeviceListTool, DeviceOpenTool, DeviceCloseTool);
export const DeviceScreenshotToolkit = Toolkit.make(DeviceScreenshotTool);

export const layerStandard = McpToolAccess.toLayer(DeviceStandardToolkit, {
  device_list: McpToolAccess.readsAsCaller((input) =>
    handlers.device_list(input).pipe(Effect.provide(layerCaller)),
  ),
  device_open: McpToolAccess.actsAsCaller((input) =>
    handlers.device_open(input).pipe(Effect.provide(layerOpenCaller)),
  ),
  device_close: McpToolAccess.actsAsCaller((input) =>
    handlers.device_close(input).pipe(Effect.provide(layerCaller)),
  ),
});

export const layerScreenshot = McpToolAccess.toLayer(DeviceScreenshotToolkit, {
  device_screenshot: McpToolAccess.readsAsCaller((input) =>
    handlers.device_screenshot(input).pipe(Effect.provide(layerCaller)),
  ),
});
