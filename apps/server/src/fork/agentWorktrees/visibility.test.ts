import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { client, scope } from "../../mcp/toolkits/core.test-support.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProjectSetupScriptRunner } from "../../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { TaskFolders } from "../../workspace/TaskFolders.ts";
import { rootOnly } from "../mcp/workspace.test-support.ts";

const server = McpHttpServer.layerWorktreeToolkitRegistration.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      ServerSettings.layerTest(),
      Layer.mock(ThreadManagementService)({}),
      Layer.mock(ProjectService)({}),
      Layer.mock(GitWorkflowService)({}),
      Layer.mock(ProjectSetupScriptRunner)({}),
      Layer.mock(VcsStatusBroadcaster)({}),
      Layer.mock(TaskFolders)({}),
    ),
  ),
);

it.effect("omits worktree tools from the registry and rejects calls by name only in the fork", () =>
  Effect.gen(function* () {
    const names = ["t3_worktree_handoff", "t3_worktree_list", "t3_worktree_status"];
    const upstream = yield* McpServer.McpServer.pipe(Effect.provide(server));
    expect(upstream.tools.map(({ tool }) => tool.name).sort()).toEqual(names);
    yield* Effect.gen(function* () {
      const fork = yield* McpServer.McpServer;
      expect(fork.tools).toEqual([]);
      for (const name of names) {
        const error = yield* fork
          .callTool({ name, arguments: {} })
          .pipe(
            Effect.provideService(McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, client),
            Effect.flip,
          );
        expect(error.message).toBe(`Tool '${name}' not found`);
      }
    }).pipe(Effect.provide(server.pipe(Layer.provide(rootOnly))));
  }),
);
