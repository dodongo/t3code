import { expect, it } from "@effect/vitest";
import { advertisedJsonSchema } from "@t3tools/shared/advertisedJsonSchema";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import { HtmlToolkit } from "../../mcp/toolkits/html/tools.ts";

it("advertises the active theme and auto-sized frame as optional HTML tool inputs", () => {
  const { html_preview: preview, html_render: render } = HtmlToolkit.tools;
  expect(Tool.getDescription(preview)).toContain("One preview in the active theme");
  expect(advertisedJsonSchema(preview)).toMatchObject({
    properties: { appearance: { description: "Default: active theme." } },
  });
  expect(Tool.getDescription(render)).toContain("Frame fits height to");
  expect(advertisedJsonSchema(render)).toMatchObject({
    properties: { height: { description: expect.stringContaining("Omit to auto-size") } },
  });
  const isPreviewInput = Schema.is(preview.parametersSchema);
  expect(isPreviewInput({ html: "<p>Preview</p>" })).toBe(true);
  expect(isPreviewInput({ html: "<p>Preview</p>", appearance: "dark" })).toBe(true);
  expect(isPreviewInput({ html: "<p>Preview</p>", appearance: "light" })).toBe(true);
  expect(isPreviewInput({ html: "<p>Preview</p>", appearance: "auto" })).toBe(false);
  const isRenderInput = Schema.is(render.parametersSchema);
  expect(isRenderInput({ html: "<p>Render</p>", title: "Render" })).toBe(true);
  expect(isRenderInput({ html: "<p>Render</p>", title: "Render", height: 240 })).toBe(true);
  expect(isRenderInput({ html: "<p>Render</p>", title: "Render", height: 240.5 })).toBe(false);
});
