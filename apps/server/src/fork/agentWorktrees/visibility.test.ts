import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  hiddenFromOutsideClientsWhileAgentWorktreesOff,
  hiddenWhileAgentWorktreesOff,
} from "./visibility.ts";

const thread: McpInvocationContext.McpThreadCaller = {
  threadId: ThreadId.make("thread"),
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("codex"),
};

const visibility = (scope: Partial<McpInvocationContext.McpInvocationScope>) =>
  Effect.sync(() => [
    hiddenWhileAgentWorktreesOff(),
    hiddenFromOutsideClientsWhileAgentWorktreesOff(),
  ]).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "thread:visibility",
      thread: undefined,
      client: undefined,
      capabilities: new Set(),
      issuedAt: 0,
      ...scope,
    }),
  );

it.effect("hides T3 worktree tools only while agent worktrees are off", () =>
  Effect.gen(function* () {
    expect(yield* visibility({ thread })).toEqual([true, true]);
    expect(yield* visibility({ thread, agentWorktrees: true })).toEqual([true, true]);
    expect(yield* visibility({ thread, agentWorktrees: false })).toEqual([false, false]);
    expect(yield* visibility({})).toEqual([true, false]);
    expect(yield* visibility({ agentWorktrees: false })).toEqual([false, false]);
  }),
);
