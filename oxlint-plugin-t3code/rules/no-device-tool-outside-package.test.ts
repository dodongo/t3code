import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-device-tool-outside-package");
const toolsFile = createOxlintRuleHarness("t3code/no-device-tool-outside-package", {
  filename: "packages/device/src/tools.ts",
});

describe("t3code/no-device-tool-outside-package", () => {
  rule.valid(
    "allows other tools and device tool lookups",
    `
      import { Tool } from "effect/ai";
      export const Other = Tool.make("preview_open", {});
      export const name = ["device_list"].map((tool) => tool);
    `,
  );

  toolsFile.valid(
    "allows device tools in the device package's tools file",
    `
      import { Tool } from "effect/ai";
      export const DeviceListTool = Tool.make("device_list", {});
    `,
  );

  rule.invalid(
    "reports a device tool defined across lines",
    `
      import { Tool } from "effect/ai";
      export const Extra = Tool.make(
        "device_extra",
        {},
      );
    `,
    (output) => {
      assert.match(output, /Define device MCP tools only in packages\/device\/src\/tools\.ts/);
    },
  );

  rule.invalid(
    "reports a renamed Tool import and a template name",
    `
      import { Tool as AiTool } from "effect/ai";
      export const Extra = AiTool.make(\`device_extra\`, {});
    `,
  );

  rule.invalid(
    "reports a dynamic device tool",
    `
      import { Tool } from "effect/ai";
      export const Extra = Tool.dynamic("device_extra", {});
    `,
  );
});
