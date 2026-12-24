import * as Effect from "effect/Effect";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { invoke } from "../../mcp/toolkits/preview/handlers.ts";
import {
  browserTool,
  dependencies,
  PreviewEvaluateResult,
  PreviewToolFailure,
} from "../../mcp/toolkits/preview/tools.ts";
import { previewBrowser } from "./previewBrowser.ts";

const PreviewBrowserTool = browserTool(
  Tool.make("preview_browser", {
    ...previewBrowser,
    success: PreviewEvaluateResult,
    failure: PreviewToolFailure,
    dependencies,
  }).annotate(Tool.Title, "Use external browser provider"),
);

export const toolkit = Toolkit.make(PreviewBrowserTool);
export const handlers = McpToolAccess.toLayer(toolkit, {
  preview_browser: McpToolAccess.actsAsCaller(({ tabId, ...action }) =>
    invoke<unknown>("browserAction", action, 30_000, tabId).pipe(
      Effect.map(({ result, toolIcon }) => ({ value: result, ...(toolIcon ? { toolIcon } : {}) })),
    ),
  ),
});
