import { PreviewTabId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import type { invoke } from "../../mcp/toolkits/preview/handlers.ts";
import type {
  browserTool,
  dependencies,
  PreviewEvaluateResult,
  PreviewToolFailure,
} from "../../mcp/toolkits/preview/tools.ts";
import { BrowserAction } from "./BrowserAutomation.ts";

const input = Schema.Struct({ ...BrowserAction.fields, tabId: Schema.optional(PreviewTabId) });
export const makePreviewBrowserTool = (
  wrap: typeof browserTool,
  success: typeof PreviewEvaluateResult,
  failure: typeof PreviewToolFailure,
  requires: typeof dependencies,
) =>
  wrap(
    Tool.make("preview_browser", {
      description:
        "Use the replaceable semantic browser provider on a local macOS desktop tab. Start with action snapshot. To click or type, pass the returned snapshotId and ref, plus text for type. Omit trailing newlines. Take a new snapshot after each action or after two minutes. Each snapshot reconnects to the installed provider without reloading the tab. For other hosts use preview_snapshot and preview_act. Write only on user request.",
      parameters: input,
      success,
      failure,
      dependencies: requires,
    }).annotate(Tool.Title, "Use external browser provider"),
  );
export const previewBrowserHandler = (run: typeof invoke) =>
  McpToolAccess.actsAsCaller(({ tabId, ...action }: typeof input.Type) =>
    run<unknown>("browserAction", action, 30_000, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({ value: result, ...(toolIcon ? { toolIcon } : {}) })),
    ),
  );
