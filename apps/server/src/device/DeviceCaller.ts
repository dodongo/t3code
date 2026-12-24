import { deviceAccessOff } from "./deviceAccess.ts";
import { DeviceClient } from "./DeviceClient.ts";
import * as Tools from "@dotfiles/device/tools";
import * as McpSchema from "effect/ai/McpSchema";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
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

export const layerStandard = McpToolAccess.toLayer(
  DeviceStandardToolkit,
  Effect.map(DeviceClient, (devices) => ({
    device_list: McpToolAccess.readsAsCaller((input) =>
      Effect.flatMap(requireDeviceAccess, (threadId) => devices.device_list(threadId, input)),
    ),
    device_open: McpToolAccess.actsAsCaller((input) =>
      Effect.flatMap(requireDeviceAccess, (threadId) =>
        Effect.flatMap(threadWorkspaceRoot(threadId), (workspaceRoot) =>
          devices.device_open(threadId, workspaceRoot, input),
        ),
      ),
    ),
    device_close: McpToolAccess.actsAsCaller((input) =>
      Effect.flatMap(requireDeviceAccess, (threadId) => devices.device_close(threadId, input)),
    ),
  })),
);

export const layerScreenshot = McpToolAccess.toLayer(
  DeviceScreenshotToolkit,
  Effect.map(DeviceClient, (devices) => ({
    device_screenshot: McpToolAccess.readsAsCaller((input) =>
      Effect.flatMap(requireDeviceAccess, (threadId) => devices.device_screenshot(threadId, input)),
    ),
  })),
);
