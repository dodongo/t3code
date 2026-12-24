// oxlint-disable effecttsgo/node-builtin-import -- The lookup under test reads real files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { hiddenWithoutCuaDriver } from "./cuaDriverVisibility.ts";

const threadScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "session-1",
  },
  client: undefined,
  capabilities: new Set([]),
  issuedAt: 1,
};

const offered = (options: {
  readonly mode?: number;
  readonly platform?: NodeJS.Platform;
  readonly scope?: McpInvocationContext.McpInvocationScope;
}) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cua-driver-"))),
    (directory) => {
      if (options.mode !== undefined)
        NodeFS.writeFileSync(NodePath.join(directory, "cua-driver"), "", { mode: options.mode });
      return Effect.sync(hiddenWithoutCuaDriver).pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          options.scope ?? threadScope,
        ),
        Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: directory }),
      );
    },
    (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true })),
  );

it.effect("offers the desktop fill only to threads on a Mac with an executable cua-driver", () =>
  Effect.gen(function* () {
    expect(yield* offered({ mode: 0o755 })).toBe(true);
    expect(yield* offered({})).toBe(false);
    expect(yield* offered({ mode: 0o644 })).toBe(false);
    expect(yield* offered({ mode: 0o755, platform: "linux" })).toBe(false);
    expect(yield* offered({ mode: 0o755, scope: { ...threadScope, thread: undefined } })).toBe(
      false,
    );
  }),
);
