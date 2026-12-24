import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  PreviewRequestFillInput,
  PreviewRequestFillResult,
  type PreviewAutomationFillResult,
} from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { invoke } from "../../mcp/toolkits/preview/handlers.ts";
import {
  browserTool,
  dependencies,
  presentationFields,
  PreviewToolFailure,
} from "../../mcp/toolkits/preview/tools.ts";

const PreviewRequestFillTool = browserTool(
  Tool.make("preview_request_fill", {
    description:
      "Ask the user to type one field's value, such as a password, a username or a 2FA code, into a card; T3 types it straight into that field of the chosen tab. You never see the value and it is never stored. Use it instead of request_secret for any browser login field. Target the field with `locator='aria-ref=<ref>'` from `preview_snapshot`. `kind` 'password' (default) fills only a password input; use 'text' for a username, email or code. Returns `filled`, or why not: `field_changed` means the page moved on, so snapshot and ask again. Fill one field per call; submit the form yourself afterwards.",
    parameters: PreviewRequestFillInput,
    success: Schema.Struct({ ...PreviewRequestFillResult.fields, ...presentationFields }),
    failure: PreviewToolFailure,
    dependencies: [...dependencies, OrchestratorMcpService.OrchestratorMcpService],
  }).annotate(Tool.Title, "Ask the user to fill a browser field"),
);

export const PreviewFillToolkit = Toolkit.make(PreviewRequestFillTool);

export const layerFill = McpToolAccess.toLayer(PreviewFillToolkit, {
  preview_request_fill: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const kind = input.kind ?? "password";
      const target =
        input.locator !== undefined ? { locator: input.locator } : { selector: input.selector };
      const checked = yield* invoke<PreviewAutomationFillResult>(
        "fill",
        { ...target, kind },
        undefined,
        input.tabId,
      );
      const { tabId, origin } = checked.result;
      if (!/^https?:\/\//.test(origin)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The field is not on a web page. Open the site's login page first.",
        });
      }
      const answer = yield* service.requestBrowserValue(scope, {
        label: input.label,
        reason: input.reason,
        url: origin,
        timeoutMs: input.timeoutMs,
        clientRequestId: input.clientRequestId,
      });
      const toolIcon = checked.toolIcon ? { toolIcon: checked.toolIcon } : {};
      if (answer.status !== "saved")
        return { status: answer.status, note: answer.note, ...toolIcon };
      const filled = yield* invoke<PreviewAutomationFillResult>(
        "fill",
        { ...target, kind, value: Redacted.value(answer.value), expectedOrigin: origin },
        undefined,
        tabId,
      ).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      return filled
        ? { status: "filled" as const, ...toolIcon }
        : {
            status: "field_changed" as const,
            note: "The page changed before the value could be filled, and the value was dropped. Take a new snapshot and ask again with a new clientRequestId.",
            ...toolIcon,
          };
    }),
  ),
});
