import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { PushedBranches } from "../pushedBranches.ts";

const RemoteName = TrimmedNonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/u));
const BranchName = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(?!-)(?!.*\.\.)(?!.*\/\/)[^\s~^:?*[\\\x00-\x1f\x7f]+(?<![./])$/u),
);

export const toolkit = Toolkit.make(
  Tool.make("t3_record_pushed_branch", {
    description:
      "Record a branch this thread pushed. Its one open pull request links here once found (checked each minute for 24 hours).",
    parameters: Schema.Struct({
      cwd: TrimmedNonEmptyString.check(Schema.isPattern(/^\//u)),
      remote: RemoteName,
      branch: BranchName,
    }),
    success: Schema.Union([
      Schema.Struct({
        host: Schema.String,
        repository: Schema.String,
        branch: Schema.String,
        expiresAt: Schema.String,
      }),
      Schema.Struct({ skipped: Schema.String }),
    ]),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext, ThreadManagementService, PushedBranches],
  })
    .annotate(Tool.Title, "Record a pushed branch")
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_record_pushed_branch: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(
        yield* McpInvocationContext,
        "t3_record_pushed_branch",
      );
      const branches = yield* PushedBranches;
      return yield* branches.record({ threadId: scope.thread.threadId, ...input });
    }).pipe(
      Effect.catchTags({
        PushedBranchError: ({ message }) =>
          Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message })),
      }),
    ),
  ),
});
