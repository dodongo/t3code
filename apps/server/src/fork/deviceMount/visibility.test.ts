import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { hiddenOutsideDeviceMount } from "./visibility.ts";

const thread: McpInvocationContext.McpThreadCaller = {
  threadId: ThreadId.make("thread"),
  providerSessionId: "session",
  providerInstanceId: ProviderInstanceId.make("pi"),
};

const visible = (scope: Partial<McpInvocationContext.McpInvocationScope>) =>
  Effect.sync(hiddenOutsideDeviceMount).pipe(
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

it.effect("shows T3 Code's device tools only to the device mount of a thread", () =>
  Effect.gen(function* () {
    expect(yield* visible({ thread, deviceMount: true })).toBe(true);
    expect(yield* visible({ thread })).toBe(false);
    expect(yield* visible({ thread, deviceMount: false })).toBe(false);
    expect(yield* visible({ deviceMount: true })).toBe(false);
  }),
);
