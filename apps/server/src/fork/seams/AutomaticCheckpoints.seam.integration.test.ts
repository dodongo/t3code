import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { realTest } from "../../../testkit/realTest.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { layerSingle } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import { layerWithRegistry } from "../../../testkit/ProviderReplayHarness.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { layerWithReadModel } from "../live.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";

const live = layerWithReadModel.pipe(
  Layer.provide(
    Layer.merge(
      Layer.succeed(ForkReadModel, mockReadModel({ runs: [] })),
      ServerSettings.layerTest(),
    ),
  ),
);

realTest(it.live.each(["live", "noop"] as const))(
  "settles queued turns with %s checkpoint policy",
  (mode) =>
    Effect.gen(function* () {
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const threadId = ThreadId.make("thread:automatic-checkpoints");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const adapter = makeCapturingCodexAdapter(turns, { response: "Done", modelSelection });
      const operations: string[] = [];
      const vcsProcessLayer = Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.VcsProcess, (vcs) => ({
          run: (input) => {
            operations.push(input.operation);
            return vcs.run(input);
          },
        })),
      ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer));
      const runtime = layerWithRegistry({ name: "automatic-checkpoints" }, layerSingle(adapter), {
        vcsProcessLayer,
        runEffectWorker: false,
      }).pipe(Layer.provide(mode === "live" ? live : ForkHooks.noop));
      yield* Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:automatic-checkpoints"),
          createdBy: "user",
          creationSource: "web",
          title: "Automatic checkpoints",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        for (const type of ["start_immediately", "queue_after_active"] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(type),
            threadId,
            messageId: MessageId.make(type),
            createdBy: "user",
            creationSource: "web",
            text: type,
            attachments: [],
            dispatchMode: { type },
          });
        }
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        const markers = yield* orchestrator.streamDomainEventsFrom(0).pipe(
          Stream.takeWhile(
            (event) =>
              event.type !== "run.updated" ||
              event.payload.ordinal !== 2 ||
              event.payload.checkpointId === null,
          ),
          Stream.filter((event) => event.type === "checkpoint.captured"),
          Stream.map((event) => event.payload.ordinalWithinScope),
          Stream.runCollect,
        );
        assert.deepEqual(markers, [0, 1, 2]);
        const { runs, checkpoints } = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          runs.map((run) => run.status),
          ["completed", "completed"],
        );
        assert.strictEqual((yield* Ref.get(turns)).length, 2);
        if (mode === "live") assert.deepEqual(operations, []);
        else assert.include(operations, VcsProcess.CHECKPOINT_CAPTURE_OPERATION);
        const status = mode === "live" ? "missing" : "ready";
        assert.deepEqual(
          checkpoints.map((checkpoint) => checkpoint.status),
          [status, status, status],
        );
      }).pipe(Effect.provide(runtime));
    }),
);
