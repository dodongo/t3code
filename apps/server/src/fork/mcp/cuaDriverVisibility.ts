// oxlint-disable effecttsgo/node-builtin-import -- `McpSchema.EnabledWhen` is synchronous, so the PATH lookup is too.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

const isExecutable = (path: string): boolean => {
  try {
    NodeFS.accessSync(path, NodeFS.constants.X_OK);
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/** `hiddenFromOutsideClients`, and hidden unless this is a Mac with `cua-driver` on PATH. */
export const hiddenWithoutCuaDriver = (): boolean => {
  if (!McpInvocationContext.hiddenFromOutsideClients()) return false;
  const context = Fiber.getCurrent()?.context ?? Context.empty();
  if (Context.get(context, HostProcess.Platform) !== "darwin") return false;
  return (Context.get(context, HostProcess.Environment).PATH ?? "")
    .split(NodePath.delimiter)
    .some((directory) => directory !== "" && isExecutable(NodePath.join(directory, "cua-driver")));
};
