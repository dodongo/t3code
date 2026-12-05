import { expect, it } from "@effect/vitest";
import { advertisedJsonSchema } from "@t3tools/shared/advertisedJsonSchema";
import * as Context from "effect/Context";
import { McpSchema, Tool } from "effect/ai";
import * as Schema from "effect/Schema";
import fixture from "../test-fixtures/t3-device-tools.json" with { type: "json" };
import { DeviceToolkit } from "./tools.ts";

const encodeTool = Schema.encodeSync(McpSchema.Tool);
const decodeOutputSchema = Schema.decodeUnknownSync(McpSchema.ToolOutputJson);

it("DeviceToolkit: preserves the mounted MCP tool definitions", () => {
  const { device_list, device_open, device_close, device_screenshot } = DeviceToolkit.tools;
  const tools = [device_list, device_open, device_close, device_screenshot].map((tool) => {
    const title = Context.getOrUndefined(tool.annotations, Tool.Title);
    return encodeTool(
      new McpSchema.Tool({
        name: tool.name,
        title,
        description: Tool.getDescription(tool),
        inputSchema: advertisedJsonSchema(tool),
        outputSchema:
          tool.name === "device_screenshot"
            ? undefined
            : decodeOutputSchema(
                Schema.toJsonSchemaDocument(tool.successSchema, { onExcessProperty: "ignore" })
                  .schema,
              ),
        annotations: {
          title,
          readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
          destructiveHint: Context.get(tool.annotations, Tool.Destructive),
          idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
          openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
        },
      }),
    );
  });
  expect(JSON.stringify({ tools })).toBe(JSON.stringify(fixture));
});
