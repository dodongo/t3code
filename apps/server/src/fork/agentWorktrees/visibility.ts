import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";

/** `McpSchema.EnabledWhen` for T3 worktree tools: hidden while `delegation.agentWorktrees` is off. */
export const hiddenWhileAgentWorktreesOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.agentWorktrees !== false;
};

/** `hiddenFromOutsideClients`, and hidden while `delegation.agentWorktrees` is off. */
export const hiddenFromOutsideClientsWhileAgentWorktreesOff = (): boolean =>
  McpInvocationContext.hiddenFromOutsideClients() && hiddenWhileAgentWorktreesOff();
