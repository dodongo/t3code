import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

/** Request header of the owned `device` MCP server that mounts T3 Code's device tools. */
export const DEVICE_MOUNT_HEADER = "t3-device-mount";

/** `hiddenFromOutsideClients`, and hidden from every request except the owned `device` mount. */
export const hiddenOutsideDeviceMount = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return McpInvocationContext.hiddenFromOutsideClients() && scope?.deviceMount === true;
};
