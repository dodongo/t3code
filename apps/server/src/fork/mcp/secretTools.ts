import {
  OrchestratorMcpFailure,
  type OrchestratorMcpRequestSecretInput,
  type OrchestratorMcpRequestSecretResult,
  type OrchestratorMcpShowSecretInput,
  type OrchestratorMcpShowSecretResult,
} from "@t3tools/contracts/orchestratorMcp";
import {
  SECRET_DISPLAY_PREFIX,
  SECRET_REQUEST_UNSAVED_NOTE,
} from "@t3tools/contracts/secretRequest";
import { TurnItemId, type CommandId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as Metrics from "../../observability/Metrics.ts";
import * as SecretPipe from "../../secrets/secretPipe.ts";
import { secretIsLive, taskSecretPrefix, taskDisplayPrefix } from "./secretOwner.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";

const DEFAULT_SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1_000;
const MAX_SECRET_REQUEST_TIMEOUT_MS = 60 * 60 * 1_000;
const SECRET_REQUEST_POLL_INTERVAL_MS = 500;
const SECRET_REQUEST_STEER_DELIVERY_WAIT_MS = 500;
const DEFAULT_SHOW_SECRET_MS = 60 * 1_000;

export interface SecretTools {
  readonly requestSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpRequestSecretInput,
  ) => Effect.Effect<OrchestratorMcpRequestSecretResult, OrchestratorMcpFailure>;

  readonly showSecret: (
    scope: McpInvocationScope,
    input: OrchestratorMcpShowSecretInput,
  ) => Effect.Effect<OrchestratorMcpShowSecretResult, OrchestratorMcpFailure>;
  readonly requestBrowserValue: (
    scope: McpInvocationScope,
    input: {
      readonly label: string;
      readonly reason: string;
      readonly url?: string | undefined;
      readonly toolName?: string | undefined;
      readonly timeoutMs?: number | undefined;
      readonly clientRequestId?: string | undefined;
    },
  ) => Effect.Effect<
    | { readonly status: "saved"; readonly value: Redacted.Redacted<string> }
    | { readonly status: "declined" | "cancelled" | "timed_out"; readonly note: string },
    OrchestratorMcpFailure
  >;
}

export const makeSecretTools = Effect.fnUntraced(function* (
  loadThreadCaller: (
    scope: McpInvocationScope,
    operation: string,
    ownerRunId?: RunId,
  ) => Effect.Effect<
    { scope: McpThreadInvocationScope; parent: Pick<OrchestrationV2ThreadProjection, "runs"> },
    OrchestratorMcpFailure
  >,
  requestKey: (clientRequestId: string | undefined) => Effect.Effect<string>,
  dependencies: {
    stableCommandId: (input: {
      scope: McpInvocationScope;
      requestKey: string;
      operation: string;
    }) => CommandId;
    failure: (code: OrchestratorMcpFailure["code"], message: string) => OrchestratorMcpFailure;
    errorMessage: (error: unknown) => string;
  },
) {
  const { stableCommandId, failure, errorMessage } = dependencies;
  const layerScope = yield* Scope.Scope;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const secretRequests = yield* SecretRequests.SecretRequests;

  const resolveSecret = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    toolName: string,
    clientRequestId: string | undefined,
  ) {
    const { scope: threadScope, parent } = yield* loadThreadCaller(
      scope,
      toolName,
      scope.codemodeOwner?.runId,
    );
    const threadId = threadScope.thread.threadId;
    const owner = scope.codemodeOwner;
    const run = owner
      ? parent.runs.find((candidate) => candidate.id === owner.runId)
      : ThreadManagementService.latestActiveRun(parent);
    if (
      !run?.rootNodeId ||
      run.providerInstanceId !== threadScope.thread.providerInstanceId ||
      !secretIsLive(owner, run, yield* Clock.currentTimeMillis)
    ) {
      return yield* failure(
        "parent_not_active",
        `${toolName === "show_secret" ? "Showing" : "Asking for"} a secret requires an active run owned by this MCP provider session.`,
      );
    }
    const key = `${run.id}:${owner ? `${owner.namespace}:` : ""}${yield* requestKey(clientRequestId)}`;
    return { threadId, runId: run.id, nodeId: run.rootNodeId, key };
  });

  const askSecretCard = Effect.fn("OrchestratorMcpService.askSecretCard")(function* (
    scope: McpInvocationScope,
    toolName: string,
    input: {
      readonly label: string;
      readonly reason: string;
      readonly url?: string | undefined;
      readonly placeholder?: string | undefined;
      readonly delivery?: "file" | "browser" | undefined;
      readonly fields?: OrchestratorMcpRequestSecretInput["fields"];
      readonly timeoutMs?: number | undefined;
      readonly clientRequestId?: string | undefined;
    },
  ) {
    const { threadId, runId, nodeId, key } = yield* resolveSecret(
      scope,
      toolName,
      input.clientRequestId,
    );
    const owner = scope.codemodeOwner;
    const turnItemId = TurnItemId.make(
      `${owner ? taskSecretPrefix : "turn-item:secret-request:"}${encodeURIComponent(threadId)}:${encodeURIComponent(key)}`,
    );
    const record = (secretStatus: "pending" | "cancelled") =>
      threadManagement
        .dispatch({
          type: "secret_request.record",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: `secret-${secretStatus}`,
          }),
          threadId: threadId,
          runId,
          nodeId,
          turnItemId,
          label: input.label,
          reason: input.reason,
          ...(input.url === undefined ? {} : { url: input.url }),
          ...(input.placeholder === undefined ? {} : { placeholder: input.placeholder }),
          ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
          ...(input.fields === undefined ? {} : { fields: input.fields }),
          secretStatus,
        })
        .pipe(
          Effect.mapError((error) =>
            failure(
              "orchestration_error",
              `Could not record the secret request: ${errorMessage(error)}`,
            ),
          ),
        );
    const closeCard = record("cancelled").pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not close a secret request card", { error: error.message }),
      ),
    );

    const answered = yield* Effect.gen(function* () {
      if (owner)
        yield* secretRequests
          .trackTaskCard(turnItemId, owner)
          .pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
      return yield* Effect.acquireUseRelease(
        record("pending"),
        () =>
          Effect.gen(function* () {
            while (true) {
              const projection = yield* threadManagement
                .getThreadRecords(threadId, ["runs", "turnItems"], {
                  runIds: [runId],
                  turnItemTypes: ["secret_request"],
                  messageRoles: [],
                })
                .pipe(
                  Effect.mapError((error) =>
                    failure(
                      "orchestration_error",
                      `Unable to read the secret request: ${errorMessage(error)}`,
                    ),
                  ),
                );
              const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
              const current = projection.runs.find((candidate) => candidate.id === runId);
              if (item?.type === "secret_request" && item.secretStatus !== "pending") {
                if (
                  item.secretStatus === "cancelled" &&
                  current !== undefined &&
                  !ThreadManagementService.isTerminalRunStatus(current.status) &&
                  current.rootNodeId === nodeId
                ) {
                  return "cancelled_in_run" as const;
                }
                return item.secretStatus;
              }
              if (
                !current ||
                current.rootNodeId !== nodeId ||
                !secretIsLive(owner, current, yield* Clock.currentTimeMillis)
              ) {
                yield* record("cancelled");
                return "cancelled" as const;
              }
              yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
            }
          }).pipe(
            Effect.timeoutOption(
              Duration.millis(
                Math.min(
                  input.timeoutMs ?? DEFAULT_SECRET_REQUEST_TIMEOUT_MS,
                  MAX_SECRET_REQUEST_TIMEOUT_MS,
                ),
              ),
            ),
          ),
        (_, exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Effect.void : closeCard),
      );
    }).pipe(Effect.scoped);
    if (Option.isSome(answered) && answered.value === "cancelled_in_run") {
      yield* threadManagement
        .awaitActiveSteerDelivery(threadId)
        .pipe(Effect.timeoutOption(Duration.millis(SECRET_REQUEST_STEER_DELIVERY_WAIT_MS)));
    }
    const status = Option.isSome(answered)
      ? answered.value === "cancelled_in_run"
        ? ("cancelled" as const)
        : answered.value
      : yield* threadManagement
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["secret_request"],
            messageRoles: [],
          })
          .pipe(
            Effect.map((records) => {
              const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
              return item?.type === "secret_request" &&
                (item.secretStatus === "saved" || item.secretStatus === "declined")
                ? item.secretStatus
                : ("timed_out" as const);
            }),
            Effect.orElseSucceed(() => "timed_out" as const),
          );
    yield* Effect.annotateCurrentSpan({ "secret_request.status": status });
    yield* Metrics.increment(Metrics.secretRequestsTotal, { status });
    return { status, threadId, turnItemId };
  });

  return {
    requestSecret: Effect.fn("OrchestratorMcpService.requestSecret")(function* (scope, input) {
      if (
        input.fields !== undefined &&
        (input.value !== undefined || input.delivery === "secretRef")
      ) {
        return yield* failure(
          "invalid_request",
          '`fields` values are saved as files. Leave out `value` and `delivery: "secretRef"`.',
        );
      }
      const delivery = input.fields === undefined ? input.delivery : "file";
      if (
        (delivery === "file" || (input.value !== undefined && delivery !== "secretRef")) &&
        !SecretPipe.pipesSupportedOn(yield* HostProcess.Platform)
      ) {
        return yield* failure(
          "invalid_request",
          'Shell delivery needs a named pipe, which this server\'s OS does not have. Ask without delivery: "file".',
        );
      }

      if (input.value !== undefined) {
        if (input.delivery === "secretRef") {
          return yield* failure(
            "invalid_request",
            'A pasted `value` is saved as a file. Leave out `delivery: "secretRef"`.',
          );
        }
        const { threadId, key } = yield* resolveSecret(
          scope,
          "request_secret",
          input.clientRequestId,
        );
        const file = yield* secretRequests
          .savePasted({
            threadId,
            requestNamespace: scope.requestNamespace,
            requestKey: key,
            value: input.value,
          })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        yield* Effect.annotateCurrentSpan({ "secret_request.status": "saved_pasted" });
        yield* Metrics.increment(Metrics.secretRequestsTotal, { status: "saved_pasted" });
        return { status: "saved" as const, file };
      }
      const { status, threadId, turnItemId } = yield* askSecretCard(scope, "request_secret", {
        label: input.label,
        reason: input.reason,
        url: input.url,
        placeholder: input.placeholder,
        ...(delivery === "file" ? { delivery: "file" as const } : {}),
        fields: input.fields,
        timeoutMs: input.timeoutMs,
        clientRequestId: input.clientRequestId,
      });
      if (status !== "saved") return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] };
      if (delivery === "file") {
        const saved = yield* secretRequests
          .saveToFile({ threadId, turnItemId })
          .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
        return { status, ...saved };
      }
      const secretRef = yield* secretRequests.savedRef({ threadId: threadId, turnItemId });
      if (Option.isNone(secretRef)) {
        return yield* failure(
          "orchestration_error",
          "The user saved the secret, but it could not be read. Ask again with a new clientRequestId.",
        );
      }
      return { status, secretRef: secretRef.value };
    }),

    showSecret: Effect.fn("OrchestratorMcpService.showSecret")(function* (scope, input) {
      const { threadId, runId, nodeId, key } = yield* resolveSecret(
        scope,
        "show_secret",
        input.clientRequestId,
      );
      const source = scope.codemodeOwner;
      const owner = source && { ...source, state: (now: number) => source.state(now, true) };
      const showMs = input.showMs ?? DEFAULT_SHOW_SECRET_MS;
      const runIsLive = threadManagement
        .getThreadRecords(threadId, ["runs"], {
          runIds: [runId],
          turnItemTypes: [],
          messageRoles: [],
        })
        .pipe(
          Effect.flatMap((records) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => {
                const current = records.runs.find((candidate) => candidate.id === runId);
                return (
                  current !== undefined &&
                  secretIsLive(owner, current, now) &&
                  current.rootNodeId === nodeId
                );
              }),
            ),
          ),
          Effect.orElseSucceed(() => false),
        );
      let closed = false;
      const showCard = Effect.fn("OrchestratorMcpService.showSecretCard")(function* (
        value: Redacted.Redacted<string>,
      ) {
        const cardKey = yield* requestKey(undefined);
        if (!(yield* runIsLive)) return;
        const turnItemId = TurnItemId.make(
          `${owner ? taskDisplayPrefix : SECRET_DISPLAY_PREFIX}${cardKey}`,
        );
        if (owner) yield* secretRequests.trackTaskCard(turnItemId, owner);
        const until = (yield* Clock.currentTimeMillis) + showMs;
        yield* secretRequests.showDisplay(
          { threadId, turnItemId },
          { value, expiresAt: until, ...(owner ? { owner } : {}) },
        );
        const record = (secretStatus: "pending" | "cancelled") =>
          threadManagement.dispatch({
            type: "secret_request.record",
            commandId: stableCommandId({
              scope,
              requestKey: cardKey,
              operation: `secret-show-${secretStatus}`,
            }),
            threadId,
            runId,
            nodeId,
            turnItemId,
            label: input.label,
            reason: input.reason,
            secretStatus,
          });
        yield* record("pending");
        while (!closed && (yield* Clock.currentTimeMillis) < until && (yield* runIsLive)) {
          const records = yield* threadManagement.getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["secret_request"],
            messageRoles: [],
          });
          const item = records.turnItems.find((candidate) => candidate.id === turnItemId);
          if (item?.type === "secret_request" && item.secretStatus !== "pending") {
            return;
          }
          yield* Effect.sleep(Duration.millis(SECRET_REQUEST_POLL_INTERVAL_MS));
        }
        yield* record("cancelled");
      });
      const file = yield* secretRequests
        .openShowPipe({
          threadId,
          requestNamespace: scope.requestNamespace,
          requestKey: key,
          isOpen: runIsLive,
          onClose: () => {
            closed = true;
          },
          onValue: (value) => {
            return showCard(value).pipe(
              Effect.scoped,
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not show a secret card", { cause }),
              ),
              Effect.forkIn(layerScope),
              Effect.asVoid,
            );
          },
        })
        .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
      return { file };
    }),

    requestBrowserValue: Effect.fn("OrchestratorMcpService.requestBrowserValue")(
      function* (scope, input) {
        const { toolName = "preview_request_fill", ...cardInput } = input;
        const { status, threadId, turnItemId } = yield* askSecretCard(scope, toolName, {
          ...cardInput,
          delivery: "browser",
        });
        if (status !== "saved") {
          return { status, note: SECRET_REQUEST_UNSAVED_NOTE[status] } as const;
        }
        const value = yield* secretRequests.takeBrowserValue({ threadId, turnItemId });
        if (Option.isNone(value)) {
          return yield* failure(
            "orchestration_error",
            "The user answered, but the value was no longer held. Ask again with a new clientRequestId.",
          );
        }
        return { status: "saved", value: value.value } as const;
      },
    ),
  } satisfies SecretTools;
});
