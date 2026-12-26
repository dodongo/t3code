import {
  OrchestratorMcpFailure,
  OrchestratorMcpShowSecretInput,
  OrchestratorMcpShowSecretResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Effect from "effect/Effect";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

export const ShowSecretTool = Tool.make("show_secret", {
  description:
    "Show the user values your command produces, such as a Duo code, without you seeing them: the counterpart of request_secret. Returns a pipe; pass it to the command, which writes one value per line. Each line opens a display-only card. Keep the writer open while the value is needed. Closing it dismisses the cards. Call in the turn that runs the command.",
  parameters: OrchestratorMcpShowSecretInput,
  success: OrchestratorMcpShowSecretResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    OrchestratorMcpService.OrchestratorMcpService,
  ],
})
  .annotate(Tool.Title, "Show the user a secret")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const showSecretHandler = McpToolAccess.actsAsCaller(
  (input: OrchestratorMcpShowSecretInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.showSecret(scope, input);
    }),
);
