import {
  McpAppRequestError,
  type McpAppCallToolInput,
  type McpAppCallToolResult,
  type McpAppToolInfoInput,
} from "@t3tools/contracts/mcpApps";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { SECRET_DISPLAY_PREFIX } from "@t3tools/contracts/secretRequest";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import type { SecretRequestExtensions } from "./SecretRequestDelivery.ts";
import { displayDocument } from "./displayDocument.ts";

const app = {
  attachmentId: "builtin:secret-display.html",
  server: "t3-display",
  tool: "read_display",
  resourceUri: "ui://t3-display/card",
};

function projectItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "secret_request" || !item.id.startsWith(SECRET_DISPLAY_PREFIX)) return item;
  return {
    ...item,
    type: "dynamic_tool",
    toolName: `${app.server}.${app.tool}`,
    input: {},
    output: item.secretStatus === "pending" ? { [MCP_APP_OUTPUT_KEY]: app } : {},
  };
}

function projectThread(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    turnItems: projection.turnItems.map(projectItem),
    visibleTurnItems: projection.visibleTurnItems.map((row) => {
      const item = projectItem(row.item);
      return item === row.item ? row : { ...row, item };
    }),
  };
}

export const mobileDisplay = {
  attachmentId: app.attachmentId,
  html: displayDocument,
  projectItem,
  projectThread,
  projectStream(record: OrchestrationV2ThreadStreamItem): OrchestrationV2ThreadStreamItem {
    if (record.kind === "snapshot")
      return { ...record, projection: projectThread(record.projection) };
    if (record.kind !== "event" || record.event.type !== "turn-item.updated") return record;
    const payload = projectItem(record.event.payload);
    return payload === record.event.payload
      ? record
      : { ...record, event: { ...record.event, payload } };
  },
  toolInfo(input: McpAppToolInfoInput) {
    if (!input.itemId.startsWith(SECRET_DISPLAY_PREFIX)) return undefined;
    return Effect.succeed({ callable: input.name === app.tool, readOnly: true });
  },
  callTool(
    input: McpAppCallToolInput,
    threads: Pick<ThreadManagementServiceShape, "getTurnItem">,
    secrets: Pick<SecretRequestExtensions, "readDisplay">,
  ): Effect.Effect<McpAppCallToolResult, McpAppRequestError> | undefined {
    const { threadId, itemId } = input;
    if (!itemId.startsWith(SECRET_DISPLAY_PREFIX)) return undefined;
    return Effect.gen(function* () {
      if (input.name !== app.tool || Object.keys(input.arguments).length !== 0) {
        return yield* new McpAppRequestError({ threadId, reason: "tool-not-callable" });
      }
      const { item } = yield* threads
        .getTurnItem({ threadId, itemId })
        .pipe(
          Effect.mapError(
            (cause) => new McpAppRequestError({ threadId, reason: "request-failed", cause }),
          ),
        );
      if (
        item?.type !== "secret_request" ||
        item.secretStatus !== "pending" ||
        item.id !== itemId ||
        item.threadId !== threadId
      )
        return { content: [] };
      const display = yield* secrets.readDisplay({ threadId, turnItemId: itemId });
      if (display === null) return { content: [] };
      return {
        content: [],
        _meta: {
          value: Redacted.value(display.value),
          remainingMs: display.remainingMs,
          label: item.label,
          reason: item.reason,
        },
      };
    });
  },
};
