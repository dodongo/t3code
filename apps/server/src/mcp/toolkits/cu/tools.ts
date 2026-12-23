import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { hiddenWithoutCuaDriver } from "../../../fork/mcp/cuaDriverVisibility.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as CuaDriver from "./cuaDriver.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CuaDriver.CuaDriver,
];

export const CuRequestFillInput = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What the user types, e.g. '1Password master password'.",
  }),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)).annotate({
    description: "Why it is needed, shown on the card.",
  }),
  appName: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  mode: Schema.optional(
    Schema.Literals(["type_text", "set_value"]).annotate({
      description:
        "Default 'type_text', which falls back to 'set_value' if typing fails and element_token is given. Use 'set_value' for macOS password prompts; it needs element_token and replaces the whole field.",
    }),
  ),
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  window_id: Schema.optional(Schema.Int),
  element_token: Schema.optional(TrimmedNonEmptyString),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  delivery_mode: Schema.optional(Schema.Literals(["background", "foreground"])),
  session: Schema.optional(TrimmedNonEmptyString),
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0))
      .check(Schema.isLessThanOrEqualTo(3_600_000))
      .annotate({
        description: "How long to wait for the user. Default 10 minutes.",
      }),
  ),
  clientRequestId: Schema.optional(TrimmedNonEmptyString),
});
export type CuRequestFillInput = typeof CuRequestFillInput.Type;

export const CuRequestFillResult = Schema.Struct({
  status: Schema.Literals(["filled", "declined", "cancelled", "timed_out", "fill_failed"]),
  note: Schema.optional(Schema.NullOr(Schema.String)),
});

const CuRequestFillTool = Tool.make("cu_request_fill", {
  description:
    "Ask the user to type one field value (password, username, or 2FA code) in a secure T3 card; T3 pipes it straight into the targeted macOS app field via Cua Driver stdin without the agent seeing it or writing it to disk. Find the target field with Cua Driver's `get_window_state`, among your other MCP tools (pid + element_token, or pid + window_id + x/y). Fill one field per call; submit afterwards.",
  parameters: CuRequestFillInput,
  success: CuRequestFillResult,
  failure: OrchestratorMcpFailure,
  dependencies: [...dependencies, OrchestratorMcpService.OrchestratorMcpService],
})
  .annotate(Tool.Title, "Ask the user to fill a desktop app field")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutCuaDriver);

export const CuToolkit = Toolkit.make(CuRequestFillTool);
