import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import {
  layerOrchestratorService,
  parentThreadId,
  childThreadId,
  parentRunId,
  scope,
  providerRegistryLayer,
  adapterRegistryLayer,
  parentProjection,
} from "../../mcp/OrchestratorMcpService.test-support.ts";
import { makeSecretDisplays } from "../secrets/SecretRequestDelivery.ts";
import { layerServerConfig } from "./server-config.test-support.ts";

describe("OrchestratorMcpService secret cards", () => {
  it.effect("rejects MCP file delivery before creating a card on Windows", () => {
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
      }),
      ServerSettings.layerTest(),
      providerRegistryLayer([]),
      adapterRegistryLayer([]),
      Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      for (const input of [
        { delivery: "file" },
        { fields: [{ name: "token", label: "Token" }] },
        { value: "example" },
      ] as const) {
        const rejected = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
            ...input,
          })
          .pipe(Effect.flip);
        assert.equal(rejected.code, "invalid_request");
        assert.equal(
          rejected.message,
          'Shell delivery needs a named pipe, which this server\'s OS does not have. Ask without delivery: "file".',
        );
      }
    }).pipe(
      Effect.provide(
        layerOrchestratorService.pipe(Layer.provide(Layer.merge(dependencies, layerServerConfig))),
      ),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
  });

  it.effect.each([
    { name: "ten-minute default", timeoutMs: undefined, budgetMs: 600_000 },
    { name: "one-hour maximum", timeoutMs: 3_600_000, budgetMs: 3_600_000 },
  ])("keeps a secret request pending for its $name", (scenario) =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed({ ...parentProjection([]), turnItems: [] }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
              Effect.andThen(Deferred.succeed(pending, undefined)),
              Effect.as({} as never),
            );
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
            ...(scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs }),
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(Layer.merge(dependencies, layerServerConfig)),
          ),
        ),
      );
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Ref.get(runId).pipe(
              Effect.map((id) => {
                const projection = parentProjection([]);
                return {
                  ...projection,
                  runs: projection.runs.map((run) => ({ ...run, id })),
                  turnItems: [],
                };
              }),
            ),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return (
              command.secretStatus === "pending"
                ? Queue.offer(pending, {
                    commandId: command.commandId,
                    turnItemId: command.turnItemId,
                  })
                : Effect.void
            ).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(Layer.merge(dependencies, layerServerConfig)),
          ),
        ),
      );
    }),
  );

  it.effect("a delayed task can ask after its turn finishes and closes its own card on stop", () =>
    Effect.gen(function* () {
      const projection = parentProjection([]);
      const run = { ...projection.runs[0]!, status: "completed" as const };
      const cards = new Map<string, string>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (_, fields, filter) =>
            Effect.succeed({
              ...projection,
              runs: filter?.runIds?.includes(run.id) ? [run] : [],
              turnItems: Array.from(
                cards,
                ([id, secretStatus]) => ({ id, type: "secret_request", secretStatus }) as never,
              ),
            }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            cards.set(command.turnItemId, command.secretStatus);
            return Effect.succeed({} as never);
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({ trackTaskCard: () => Effect.void }),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = { label: "Synthetic", reason: "Test", clientRequestId: "same" };
        const live = new Set(["one", "two"]);
        const ask = (namespace: string) =>
          service.requestSecret(
            {
              ...scope,
              codemodeOwner: {
                namespace,
                runId: run.id,
                nodeId: run.rootNodeId!,
                state: () => (live.has(namespace) ? "running" : "closed"),
              },
            },
            input,
          );
        yield* TestClock.adjust("31 seconds");
        assert.equal(
          (yield* Effect.flip(service.requestSecret(scope, input))).code,
          "parent_not_active",
        );
        const first = yield* Effect.forkChild(ask("one"));
        yield* TestClock.adjust("1 second");
        const second = yield* Effect.forkChild(ask("two"));
        yield* TestClock.adjust("1 second");
        assert.deepEqual([...cards.values()], ["pending", "pending"]);
        live.delete("one");
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(first)).status, "cancelled");
        assert.deepEqual([...cards.values()], ["cancelled", "pending"]);
        cards.set([...cards.keys()][1]!, "declined");
        yield* TestClock.adjust("1 second");
        assert.equal((yield* Fiber.join(second)).status, "declined");
        assert.equal((yield* Effect.flip(ask("one"))).code, "parent_not_active");
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(Layer.merge(dependencies, layerServerConfig)),
          ),
        ),
      );
    }),
  );

  it.effect("shows each value a command writes in its own card, which closes after showMs", () =>
    Effect.gen(function* () {
      const dispatched = yield* Queue.unbounded<{
        readonly turnItemId: string;
        readonly label: string;
        readonly reason: string;
        readonly secretStatus: string;
      }>();
      const answered = new Set<string>();
      const displays = makeSecretDisplays();
      let close: (() => void) | undefined;
      let onValue: ((value: Redacted.Redacted<string>) => Effect.Effect<void>) | undefined;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              ...parentProjection([]),
              turnItems: [...answered].map(
                (id) => ({ id, type: "secret_request", secretStatus: "declined" }) as never,
              ),
            }),
          dispatch: (command) => {
            if (command.type !== "secret_request.record") return Effect.die("Unexpected command");
            return Queue.offer(dispatched, {
              turnItemId: command.turnItemId,
              label: command.label,
              reason: command.reason,
              secretStatus: command.secretStatus,
            }).pipe(Effect.as({} as never));
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({
          ...displays,
          openShowPipe: (input) => {
            close = input.onClose;
            onValue = input.onValue;
            return Effect.succeed("/tmp/show-pipe");
          },
        }),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.showSecret(scope, {
          label: "AWS Duo code",
          reason: "Approve the push only if it matches.",
          showMs: 60_000,
        });
        assert.deepEqual(result, { file: "/tmp/show-pipe" });
        const show = onValue;
        if (show === undefined) return assert.fail("show_secret opened no pipe");

        yield* show(Redacted.make("608"));
        const first = yield* Queue.take(dispatched);
        assert.include(first, { label: "AWS Duo code", secretStatus: "pending" });
        assert.notInclude(first.reason, "608");
        const read = (id: string, threadId = parentThreadId) =>
          displays.readDisplay({ threadId, turnItemId: TurnItemId.make(id) });
        assert.equal(Redacted.value((yield* read(first.turnItemId))!.value), "608");
        assert.isNull(yield* read(first.turnItemId, childThreadId));
        assert.include(first.reason, "Approve the push only if it matches.");
        yield* TestClock.adjust(Duration.seconds(30));
        yield* show(Redacted.make("111"));
        const second = yield* Queue.take(dispatched);
        assert.include(second, { label: "AWS Duo code", secretStatus: "pending" });
        assert.equal(Redacted.value((yield* read(second.turnItemId))!.value), "111");
        assert.notEqual(second.turnItemId, first.turnItemId);

        yield* TestClock.adjust(Duration.seconds(30));
        assert.include(yield* Queue.take(dispatched), {
          turnItemId: first.turnItemId,
          secretStatus: "cancelled",
        });
        answered.add(second.turnItemId);
        yield* TestClock.adjust(Duration.seconds(1));
        assert.isNull(yield* read(first.turnItemId));
        assert.isNull(yield* read(second.turnItemId));
        yield* show(Redacted.make("412"));
        const third = yield* Queue.take(dispatched);
        if (!close) return assert.fail("missing pipe cleanup");
        close();
        yield* TestClock.adjust(Duration.seconds(1));
        assert.include(yield* Queue.take(dispatched), {
          turnItemId: third.turnItemId,
          secretStatus: "cancelled",
        });
        assert.isNull(yield* read(third.turnItemId));
        yield* TestClock.adjust(Duration.seconds(60));
        assert.isTrue(Option.isNone(yield* Queue.poll(dispatched)));
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(Layer.merge(dependencies, layerServerConfig)),
          ),
        ),
      );
    }),
  );
});
