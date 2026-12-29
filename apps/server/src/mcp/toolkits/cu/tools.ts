import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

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
        "Default: type_text. With an element_token it can retry as set_value. Use set_value for macOS password prompts. It requires a token and replaces the field.",
    }),
  ),
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  window_id: Schema.optional(Schema.Int),
  element_token: Schema.optional(TrimmedNonEmptyString),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  delivery_mode: Schema.optional(Schema.Literals(["background", "foreground"])),
  session: TrimmedNonEmptyString,
  timeoutMs: Schema.optional(
    Schema.Int.check(Schema.isGreaterThan(0))
      .check(Schema.isLessThanOrEqualTo(3_600_000))
      .annotate({
        description: "Wait up to 10 minutes by default, capped at 5 seconds before session expiry.",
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
    "Fill one macOS login or 2FA field via a secure card, off disk and out of chat. Run `cua-driver call get_window_state` with pid, window_id and a unique session label. Reuse that session here for element_token or screenshot x/y. Narrow by field with query when known. Verify before submitting separately.",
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
