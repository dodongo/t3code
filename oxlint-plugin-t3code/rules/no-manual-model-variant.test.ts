import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-manual-model-variant", {
  filename: "apps/server/src/mcp/OrchestratorMcpService.ts",
});

const owner = createOxlintRuleHarness("t3code/no-manual-model-variant", {
  filename: "apps/server/src/mcp/delegationProfiles.ts",
});

describe("t3code/no-manual-model-variant", () => {
  rule.valid(
    "allows other dash-joined names",
    `
      const key = \`\${platform}-\${arch}\`;
      const branch = \`\${branchName}-\${attempt}\`;
      const index = path.lastIndexOf("-");
    `,
  );

  rule.valid(
    "allows model text with other separators",
    "const label = `${model} (${instanceId})`;",
  );

  rule.invalid(
    "reports a hand-built model variant",
    "const same = route.model === `${modelSelection.model}-${value}`;",
  );

  rule.invalid("reports a hand-built family variant", "const variant = `${family}-${desired}`;");

  rule.invalid(
    "reports splitting a model name at its last dash",
    'const separator = selection?.model.lastIndexOf("-");',
  );

  owner.valid(
    "allows the Antigravity model helpers",
    `
      const separator = model.lastIndexOf("-");
      const variant = \`\${family}-\${value}\`;
    `,
  );
});
