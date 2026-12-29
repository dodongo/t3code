import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as CuaDriver from "./cuaDriver.ts";
import { CuToolkit } from "./tools.ts";

const requireMacOs = Effect.gen(function* () {
  const driver = yield* CuaDriver.CuaDriver;
  if (driver.platform !== "darwin") {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Desktop computer use (cu_request_fill) is supported only on macOS.",
    });
  }
  return driver;
});

const isActiveSession = Schema.is(
  Schema.Struct({ state: Schema.Literal("active"), expires_in_seconds: Schema.Int }),
);
const fillReserveSeconds = 5;

const handlers = {
  cu_request_fill: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const driver = yield* requireMacOs;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const hasToken = input.element_token !== undefined;
      const hasCoords = input.x !== undefined && input.y !== undefined;
      if (!hasToken && !hasCoords) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Provide either element_token or both x and y coordinates to target the field before asking the user.",
        });
      }
      if (input.mode === "set_value" && !hasToken) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "mode='set_value' requires element_token from get_window_state.",
        });
      }
      const session = yield* driver.call("get_session", { session: input.session }).pipe(
        Effect.map(({ result }) => result),
        Effect.orElseSucceed(() => undefined),
      );
      if (!isActiveSession(session) || session.expires_in_seconds <= fillReserveSeconds) {
        return {
          status: "fill_failed" as const,
          note: "No usable Cua session. Read get_window_state with a new session label and reuse it here with a fresh target. No secret was requested.",
        };
      }
      const reason =
        input.appName !== undefined ? `${input.appName}: ${input.reason}` : input.reason;
      const answer = yield* service.requestBrowserValue(scope, {
        label: input.label,
        reason,
        toolName: "cu_request_fill",
        timeoutMs: Math.min(
          input.timeoutMs ?? 600_000,
          (session.expires_in_seconds - fillReserveSeconds) * 1_000,
        ),
        clientRequestId: input.clientRequestId,
      });
      if (answer.status !== "saved") {
        return { status: answer.status, note: answer.note };
      }

      const target = {
        pid: input.pid,
        ...(input.window_id === undefined ? {} : { window_id: input.window_id }),
        ...(input.element_token === undefined ? {} : { element_token: input.element_token }),
        session: input.session,
      };
      const setValue = Effect.suspend(() =>
        driver.call("set_value", { ...target, value: Redacted.value(answer.value) }),
      );
      const typeText = Effect.suspend(() =>
        driver.call("type_text", {
          ...target,
          ...(input.x === undefined ? {} : { x: input.x }),
          ...(input.y === undefined ? {} : { y: input.y }),
          ...(input.delivery_mode === undefined ? {} : { delivery_mode: input.delivery_mode }),
          text: Redacted.value(answer.value),
        }),
      );
      const fill =
        input.mode === "set_value"
          ? setValue
          : hasToken
            ? typeText.pipe(Effect.catchTags({ OrchestratorMcpFailure: () => setValue }))
            : typeText;

      // The secret flows only into cua-driver stdin; never echo it in failures.
      const filled = yield* fill.pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      return filled
        ? { status: "filled" as const }
        : {
            status: "fill_failed" as const,
            note: "Cua Driver could not fill the targeted field (it may have changed or rejected synthetic input), and the value was dropped. Read get_window_state again and reuse its session with a fresh target and new clientRequestId.",
          };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CuToolkit.tools>;

export const layer = McpToolAccess.toLayer(CuToolkit, handlers);
