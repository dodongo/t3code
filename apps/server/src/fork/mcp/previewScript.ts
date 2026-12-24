import { PreviewAutomationScriptInput } from "@t3tools/contracts/previewAutomation";
import * as Effect from "effect/Effect";
import * as Tool from "effect/ai/Tool";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import type { invoke } from "../../mcp/toolkits/preview/handlers.ts";
import type {
  browserTool as BrowserTool,
  dependencies as Dependencies,
  PreviewEvaluateResult,
  PreviewToolFailure,
} from "../../mcp/toolkits/preview/tools.ts";

export const makePreviewScriptTool = (
  browserTool: typeof BrowserTool,
  success: typeof PreviewEvaluateResult,
  failure: typeof PreviewToolFailure,
  dependencies: typeof Dependencies,
) =>
  browserTool(
    Tool.make("preview_script", {
      description:
        "Run an async Playwright script body with `(page, context, cdp, open)` in scope for multi-step flows, `page.route`, `page.waitForResponse`, or parallel tabs via `open(url, { keep?: boolean })`. Routes and temporary `open()` tabs clean up when the script ends. Returns `{value}` up to 64 KB.",
      parameters: PreviewAutomationScriptInput,
      success,
      failure,
      dependencies,
    }).annotate(Tool.Title, "Run Playwright script in preview"),
  );

export const previewScriptHandler = (invokePreview: typeof invoke) =>
  McpToolAccess.actsAsCaller(({ tabId, ...input }: PreviewAutomationScriptInput) =>
    invokePreview<unknown>("script", input, input.timeoutMs ?? 30_000, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({
        value: result ?? null,
        ...(toolIcon ? { toolIcon } : {}),
      })),
    ),
  );
