import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import { DeviceConfiguration } from "./DeviceEnvironment.ts";

export const DeviceConfigureTool = Tool.make("device_configure", {
  description: "Set the device server configuration.",
  parameters: DeviceConfiguration,
  success: Schema.Void,
});
