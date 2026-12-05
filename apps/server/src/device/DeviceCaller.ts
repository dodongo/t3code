import { deviceAccessOff } from "./deviceAccess.ts";
import { DeviceCaller } from "@dotfiles/device/DeviceCaller";
import { handlers } from "@dotfiles/device/handlers";
import * as Tools from "@dotfiles/device/tools";
import { McpSchema, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { hiddenOutsideDeviceMount } from "../fork/deviceMount/visibility.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";

const requireDeviceAccess = McpInvocationContext.requireThreadMcpCapability("device").pipe(
  Effect.map((scope) => scope.thread.threadId),
  Effect.mapError(deviceAccessOff),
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
