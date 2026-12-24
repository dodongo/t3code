import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { claudeMcpQueryOverrides } from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { claudeMcpEnvironment } from "./mcpEnvironment.ts";

it("gives the agent's commands the t3-code endpoint and bearer token", () => {
  const threadId = ThreadId.make("thread-claude-mcp-env");
  const { mcpServers } = claudeMcpQueryOverrides({
    mcpSession: {
      environmentId: EnvironmentId.make(`environment-${threadId}`),
      threadId,
      providerSessionId: `mcp-session-${threadId}`,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-claude-token",
      browserToolsAvailable: true,
    },
    readOnlySandbox: false,
  });
  assert.deepEqual(claudeMcpEnvironment(mcpServers), {
    T3_CODEMODE_BACKGROUND: "automatic",
    T3_MCP_URL: "http://127.0.0.1:43123/mcp",
    T3_MCP_BEARER_TOKEN: "secret-claude-token",
  });
  assert.deepEqual(claudeMcpEnvironment(undefined), {});
  assert.deepEqual(
    claudeMcpEnvironment({
      "t3-code": { type: "stdio", command: "t3" },
    }),
    {},
  );
  assert.deepEqual(
    claudeMcpEnvironment({
      "t3-code": { type: "http", url: "http://127.0.0.1:1/mcp" },
    }),
    {},
  );
});
