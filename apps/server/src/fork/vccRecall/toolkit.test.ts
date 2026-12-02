import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { handlers, toolkit } from "./toolkit.ts";

it.effect("t3_vcc_recall: rejects callers without a thread", () =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const response = yield* tools.handle("t3_vcc_recall", { filter: "." });
    const results = yield* Stream.runCollect(response);
    assert.match(JSON.stringify(results), /invalid_request/);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        HandlersLayer.layer(handlers),
        Layer.mock(ThreadManagementService)({}),
        NodeSqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
      ),
    ),
    Effect.provideService(McpInvocationContext, {
      environmentId: EnvironmentId.make("recall-test"),
      requestNamespace: "recall-test",
      thread: undefined,
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"] as const),
    }),
  ),
);
