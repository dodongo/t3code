import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";

export const threadId = ThreadId.make("thread-orchestrator");
export const turnItemId = TurnItemId.make("turn-item:secret-request:1");
export const projectId = ProjectId.make("project-1");

const FAKE_KIND = SecretProviderKind.make("fake");
export const vault = SecretProviderId.make("vault");
export const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const driver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [driver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

export const withService = Effect.fn("SecretRequestDeliveryTest.withService")(function* <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly stored: Map<string, Uint8Array>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly turnItemId?: TurnItemId;
    readonly delivery?: "file" | "browser";
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly label: string }>;
    readonly directory?: string;
    readonly runStatus?: string;
    readonly closedFirst?: boolean;
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
    readonly preStored?: Readonly<Record<string, string>>;
  } = {},
) {
  const stored = new Map<string, Uint8Array>(
    Object.entries(options.preStored ?? {}).map(([name, value]) => [
      name,
      new TextEncoder().encode(value),
    ]),
  );
  const dispatched: Array<OrchestrationV2ServerCommand> = [];
  let secretStatus = "pending";
  let failedRecords = options.failedRecords ?? 0;
  const requestThreadId = options.threadId ?? threadId;
  const layerDependencies = Layer.mergeAll(
    NodeCrypto.layer,
    NodeServices.layer,
    options.resolver ?? fakeVault().layer,
    Layer.succeed(
      ServerSecretStore.ServerSecretStore,
      ServerSecretStore.ServerSecretStore.of({
        ...(options.directory === undefined ? {} : { directory: options.directory }),
        get: Effect.fn("SecretRequestDeliveryTest.get")((name) =>
          Effect.yieldNow.pipe(Effect.as(Option.fromNullishOr(stored.get(name)))),
        ),
        set: Effect.fn("SecretRequestDeliveryTest.set")((name, value) =>
          Effect.sync(() => void stored.set(name, value)),
        ),
        create: Effect.fn("SecretRequestDeliveryTest.create")(function* (name, value) {
          if (stored.has(name)) {
            return yield* new ServerSecretStore.SecretStorePersistError({
              resource: name,
              cause: new PlatformError.PlatformError(
                new PlatformError.SystemError({
                  _tag: "AlreadyExists",
                  module: "FileSystem",
                  method: "open",
                }),
              ),
            });
          }
          stored.set(name, value);
        }),
        getOrCreateRandom: Effect.fn("SecretRequestDeliveryTest.getOrCreateRandom")((name, bytes) =>
          Effect.sync(() => {
            const existing = stored.get(name);
            if (existing) return existing;
            const value = new Uint8Array(bytes).fill(7);
            stored.set(name, value);
            return value;
          }),
        ),
        remove: Effect.fn("SecretRequestDeliveryTest.remove")((name) =>
          Effect.sync(() => void stored.delete(name)),
        ),
      }),
    ),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.yieldNow.pipe(
          Effect.as({
            thread: { projectId },
            runs: [
              { id: "run-1", rootNodeId: "node-root", status: options.runStatus ?? "running" },
            ],
            turnItems: [
              {
                id: options.turnItemId ?? turnItemId,
                threadId: requestThreadId,
                runId: "run-1",
                nodeId: "node-root",
                type: "secret_request",
                label: "GitHub token",
                reason: "Used as GH_TOKEN.",
                url: "https://github.com/settings/tokens",
                ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
                ...(options.fields === undefined ? {} : { fields: options.fields }),
                secretStatus,
              },
            ],
          } as never),
        ),
      dispatch: (command) => {
        if (command.type === "secret_request.record" && failedRecords > 0) {
          failedRecords -= 1;
          return Effect.fail(new Error("orchestrator unavailable") as never);
        }
        return Effect.sync(() => {
          dispatched.push(command);
          if (options.closedFirst && command.type === "secret_request.record") {
            secretStatus = "cancelled";
          } else if (command.type === "secret_request.record" && secretStatus === "pending") {
            secretStatus = command.secretStatus;
          }
          return {} as never;
        });
      },
    }),
  );
  return yield* Effect.gen(function* () {
    const service = yield* SecretRequests.SecretRequests;
    return yield* body({ service, stored, dispatched });
  }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(layerDependencies))));
});

export const valuesOf = (stored: Map<string, Uint8Array>) =>
  Array.from(stored.entries())
    .filter(([name]) => name !== "secret-request-salt")
    .map(([, bytes]) => new TextDecoder().decode(bytes));
