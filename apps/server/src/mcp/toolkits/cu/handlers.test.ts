import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as CuaDriver from "./cuaDriver.ts";
import * as CuHandlers from "./handlers.ts";
import { CuToolkit } from "./tools.ts";

const invocationScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-1"),
  requestNamespace: "session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "session-1",
  },
  client: undefined,
  capabilities: new Set(["preview", "device"] as const),
  issuedAt: 1,
};

const runTool = <Name extends "cu_request_fill">(
  name: Name,
  input: Record<string, unknown>,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly expiresInSeconds?: number;
    readonly onCall?: (
      tool: string,
      args: Readonly<Record<string, unknown>>,
      opts?: CuaDriver.CuaCallOptions,
    ) => Effect.Effect<CuaDriver.CuaCallResult, OrchestratorMcpFailure | CuaDriver.CuaCallTimedOut>;
    readonly secretAnswer?:
      | { readonly status: "saved"; readonly value: Redacted.Redacted<string> }
      | { readonly status: "declined" | "cancelled" | "timed_out"; readonly note: string };
  } = {},
) => {
  const calls: Array<{
    tool: string;
    args: Readonly<Record<string, unknown>>;
    opts?: CuaDriver.CuaCallOptions;
  }> = [];
  const asked: Array<unknown> = [];
  return Effect.gen(function* () {
    const toolkit = yield* CuToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(CuHandlers.layer)),
    );
    const results = yield* toolkit
      .handle(name as never, input as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    return { result: results.at(-1)?.result, calls, asked };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, invocationScope),
        Layer.succeed(
          CuaDriver.CuaDriver,
          CuaDriver.CuaDriver.of({
            platform: options.platform ?? "darwin",
            call: (tool, args, opts) => {
              if (tool === "get_session") {
                expect(args).toEqual({ session: input.session });
                return Effect.succeed({
                  result: { state: "active", expires_in_seconds: options.expiresInSeconds ?? 299 },
                });
              }
              calls.push({ tool, args, ...(opts === undefined ? {} : { opts }) });
              if (options.onCall) return options.onCall(tool, args, opts);
              return Effect.succeed({ result: { ok: true } });
            },
          }),
        ),
        Layer.succeed(
          OrchestratorMcpService.OrchestratorMcpService,
          OrchestratorMcpService.OrchestratorMcpService.of({
            requestBrowserValue: (_scope: unknown, req: unknown) =>
              Effect.sync(() => {
                asked.push(req);
                return (
                  options.secretAnswer ?? {
                    status: "saved",
                    value: Redacted.make("super-secret-value"),
                  }
                );
              }),
          } as unknown as OrchestratorMcpService.OrchestratorMcpServiceShape),
        ),
      ),
    ),
  );
};

it.effect("cu_request_fill rejects non-macOS hosts", () =>
  Effect.gen(function* () {
    const failure = yield* runTool(
      "cu_request_fill",
      { label: "Password", reason: "Sign in", pid: 123, session: "login" },
      { platform: "linux" },
    ).pipe(Effect.flip);
    expect(failure).toBeInstanceOf(OrchestratorMcpFailure);
    expect(failure.message).toContain("only on macOS");
  }),
);

it("isBlockedBrowserTool blocks Chrome browser_* and get_browser_state tools", () => {
  expect(CuaDriver.isBlockedBrowserTool("browser_click")).toBe(true);
  expect(CuaDriver.isBlockedBrowserTool("get_browser_state")).toBe(true);
  expect(CuaDriver.isBlockedBrowserTool("get_window_state")).toBe(false);
  expect(CuaDriver.isBlockedBrowserTool("type_text")).toBe(false);
});

it.effect("cu_request_fill validates target before opening a secret card", () =>
  Effect.gen(function* () {
    const unnamed = yield* runTool("cu_request_fill", {
      label: "App password",
      reason: "Sign in",
      pid: 123,
      element_token: "s00000001:5",
    }).pipe(Effect.flip);
    expect(unnamed.message).toContain("session");

    const failure = yield* runTool("cu_request_fill", {
      session: "login",
      label: "App password",
      reason: "Sign in",
      pid: 123,
    }).pipe(Effect.flip);
    expect(failure).toBeInstanceOf(OrchestratorMcpFailure);
    expect(failure.message).toContain("element_token");
  }),
);

it.effect(
  "cu_request_fill asks via secret card and pipes value to type_text without returning it",
  () =>
    Effect.gen(function* () {
      const { result, calls, asked } = yield* runTool("cu_request_fill", {
        label: "Vault password",
        reason: "Unlock vault",
        appName: "Bitwarden",
        pid: 123,
        element_token: "s00000001:5",
        session: "bw-1",
      });
      expect(result).toEqual({ status: "filled" });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        label: "Vault password",
        reason: "Bitwarden: Unlock vault",
        toolName: "cu_request_fill",
      });
      expect(calls).toEqual([
        {
          tool: "type_text",
          args: {
            pid: 123,
            element_token: "s00000001:5",
            session: "bw-1",
            text: "super-secret-value",
          },
        },
      ]);
    }),
);

it.effect("cu_request_fill limits the card to the remaining session lifetime", () =>
  Effect.gen(function* () {
    const input = { label: "Code", reason: "Verify", pid: 123, session: "login", x: 5, y: 10 };
    const expiring = yield* runTool("cu_request_fill", input, { expiresInSeconds: 5 });
    expect(expiring.asked).toEqual([]);
    expect(expiring.calls).toEqual([]);
    expect(expiring.result).toMatchObject({ status: "fill_failed" });
    const active = yield* runTool("cu_request_fill", input, { expiresInSeconds: 45 });
    expect(active.asked).toMatchObject([{ timeoutMs: 40_000 }]);
    const shorter = yield* runTool("cu_request_fill", { ...input, timeoutMs: 10_000 });
    expect(shorter.asked).toMatchObject([{ timeoutMs: 10_000 }]);
  }),
);

const rejectWithSecret = Effect.fail(
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "failed with super-secret-value",
  }),
);

it.effect("cu_request_fill supports set_value and never leaks the secret on fill failure", () =>
  Effect.gen(function* () {
    const { result, calls } = yield* runTool(
      "cu_request_fill",
      {
        label: "Token",
        reason: "Enter token",
        mode: "set_value",
        pid: 123,
        session: "login",
        element_token: "s00000001:9",
      },
      {
        onCall: () => rejectWithSecret,
      },
    );
    expect(calls.map((call) => call.tool)).toEqual(["set_value"]);
    expect(calls[0]?.args).toMatchObject({ session: "login", value: "super-secret-value" });
    expect(result).toMatchObject({ status: "fill_failed" });
    expect(JSON.stringify(result)).not.toContain("super-secret-value");
  }),
);

it.effect("cu_request_fill skips filling when user declines the card", () =>
  Effect.gen(function* () {
    const { result, calls } = yield* runTool(
      "cu_request_fill",
      {
        label: "Password",
        reason: "Unlock",
        pid: 123,
        session: "login",
        element_token: "s00000001:5",
      },
      {
        secretAnswer: { status: "declined", note: "User declined." },
      },
    );
    expect(result).toEqual({ status: "declined", note: "User declined." });
    expect(calls).toHaveLength(0);
  }),
);

it.effect("cu_request_fill sets the value directly when typing fails, asking the user once", () =>
  Effect.gen(function* () {
    const { result, calls, asked } = yield* runTool(
      "cu_request_fill",
      {
        label: "Mac password",
        reason: "Allow the change",
        pid: 123,
        window_id: 456,
        element_token: "s00000001:5",
        x: 10,
        y: 20,
        delivery_mode: "background",
        session: "settings-1",
      },
      {
        onCall: (tool) =>
          tool === "type_text" ? rejectWithSecret : Effect.succeed({ result: { ok: true } }),
      },
    );
    expect(result).toEqual({ status: "filled" });
    expect(asked).toHaveLength(1);
    expect(calls.map((call) => call.tool)).toEqual(["type_text", "set_value"]);
    expect(calls[1]?.args).toEqual({
      pid: 123,
      window_id: 456,
      element_token: "s00000001:5",
      session: "settings-1",
      value: "super-secret-value",
    });
  }),
);

it.effect("cu_request_fill reports one failure without the secret when both methods fail", () =>
  Effect.gen(function* () {
    const { result, calls, asked } = yield* runTool(
      "cu_request_fill",
      {
        label: "Password",
        reason: "Unlock",
        pid: 123,
        session: "login",
        element_token: "s00000001:5",
      },
      { onCall: () => rejectWithSecret },
    );
    expect(result).toMatchObject({ status: "fill_failed" });
    expect(JSON.stringify(result)).not.toContain("super-secret-value");
    expect(asked).toHaveLength(1);
    expect(calls.map((call) => call.tool)).toEqual(["type_text", "set_value"]);
  }),
);

it.effect("cu_request_fill does not set a value without an element_token", () =>
  Effect.gen(function* () {
    const { result, calls } = yield* runTool(
      "cu_request_fill",
      {
        label: "Password",
        reason: "Unlock",
        pid: 123,
        session: "login",
        window_id: 456,
        x: 10,
        y: 20,
      },
      { onCall: () => rejectWithSecret },
    );
    expect(result).toMatchObject({ status: "fill_failed" });
    expect(calls.map((call) => call.tool)).toEqual(["type_text"]);
    expect(calls[0]?.args.session).toBe("login");
  }),
);

it.effect("cu_request_fill does not set a value after typing times out", () =>
  Effect.gen(function* () {
    const { result, calls } = yield* runTool(
      "cu_request_fill",
      {
        label: "Password",
        reason: "Unlock",
        pid: 123,
        session: "login",
        element_token: "s00000001:5",
      },
      { onCall: () => Effect.fail(new CuaDriver.CuaCallTimedOut({ message: "timed out" })) },
    );
    expect(result).toMatchObject({ status: "fill_failed" });
    expect(calls.map((call) => call.tool)).toEqual(["type_text"]);
  }),
);
