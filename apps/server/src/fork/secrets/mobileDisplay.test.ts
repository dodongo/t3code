import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import { SECRET_DISPLAY_PREFIX } from "@t3tools/contracts/secretRequest";
import { mcpAppFromToolItem } from "@t3tools/shared/toolOutput";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import {
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { applyToProjection, emptyProjection } from "../../orchestration-v2/ProjectionStore.ts";
import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import { makeSecretDisplays } from "./SecretRequestDelivery.ts";
import { mobileDisplay } from "./mobileDisplay.ts";

const encodeItem = Schema.encodeSync(OrchestrationV2TurnItem);
const threadId = ThreadId.make("test");
const itemId = TurnItemId.make(`${SECRET_DISPLAY_PREFIX}dummy`);
const item = {
  type: "secret_request",
  id: itemId,
  threadId,
  nodeId: null,
  runId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "waiting",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
  label: "Test",
  reason: "Dummy",
  secretStatus: "pending",
} as const;

it("projects only active display requests as app references, never their values", () => {
  const projected = mobileDisplay.projectItem(item);
  const wire = encodeItem(projected);
  if (wire.type !== "dynamic_tool") throw new Error("Expected mobile tool");
  expect(mcpAppFromToolItem(wire)).toMatchObject({
    attachmentId: mobileDisplay.attachmentId,
    tool: "read_display",
  });
  expect(wire.input).toEqual({});
  expect(JSON.stringify(wire)).not.toContain("004207");
  const normal = { ...item, id: TurnItemId.make("turn-item:secret-request:test") };
  expect(mobileDisplay.projectItem(normal)).toBe(normal);
  expect(mobileDisplay.projectItem({ ...item, secretStatus: "cancelled" })).toMatchObject({
    output: {},
  });
});

it("projects both live updates and reconnect snapshots without changing desktop items", () => {
  const event = turnItemUpdatedEvent("show", item);
  const projection = applyToProjection(
    emptyProjection(threadCreatedEvent("create", makeThread(threadId, item.updatedAt))),
    event,
  );
  const expected = mobileDisplay.projectItem(item);
  expect(mobileDisplay.projectStream({ kind: "event", sequence: 1, event })).toMatchObject({
    event: { payload: expected },
  });
  expect(
    mobileDisplay.projectStream({ kind: "snapshot", snapshotSequence: 1, projection }),
  ).toMatchObject({
    projection: { turnItems: [expected], visibleTurnItems: [{ item: expected }] },
  });
  expect(projection.turnItems[0]?.type).toBe("secret_request");
  expect(projection.visibleTurnItems[0]?.item.type).toBe("secret_request");
});

it.effect("limits the mobile read to the pending item, both scopes and display lifetime", () =>
  Effect.gen(function* () {
    const displays = makeSecretDisplays();
    const key = { threadId, turnItemId: itemId };
    yield* displays.showDisplay(key, {
      value: Redacted.make("004207"),
      expiresAt: (yield* Clock.currentTimeMillis) + 5000,
    });
    const method = WS_METHODS.mcpAppsCallTool;
    const group = WsRpcGroup.omit(
      ...[...WsRpcGroup.requests.keys()].filter(
        (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, typeof method> =>
          tag !== method,
      ),
    );
    let closed = false;
    const handler = group.toLayerHandler(
      method,
      (input) =>
        mobileDisplay.callTool(
          input,
          {
            getTurnItem: () =>
              Effect.succeed({ item: closed ? { ...item, secretStatus: "cancelled" } : item }),
          },
          displays,
        ) ?? Effect.succeed({ content: ["regular"] }),
    );
    const target = { threadId, itemId, name: "read_display", arguments: {} };
    const read = (input: typeof target, ...scopes: Parameters<typeof RpcAuthorization.layer>[0]) =>
      RpcTest.makeClient(group).pipe(
        Effect.flatMap((client) => client[method](input)),
        Effect.provide(Layer.merge(handler, RpcAuthorization.layer(scopes))),
      );
    const both = [AuthOrchestrationOperateScope, AuthProvidersManageScope] as const;
    expect(yield* Effect.flip(read(target, ...mcpClientScopes("full-access")))).toMatchObject({
      requiredPermission: AuthProvidersManageScope,
    });
    expect(yield* Effect.flip(read(target, AuthProvidersManageScope))).toMatchObject({
      requiredPermission: AuthOrchestrationOperateScope,
    });
    expect(
      yield* read({ ...target, itemId: TurnItemId.make("regular") }, AuthOrchestrationOperateScope),
    ).toEqual({ content: ["regular"] });
    expect(yield* Effect.flip(read({ ...target, name: "other" }, ...both))).toMatchObject({
      reason: "tool-not-callable",
    });
    expect(yield* read({ ...target, threadId: ThreadId.make("wrong") }, ...both)).toEqual({
      content: [],
    });
    expect(yield* read(target, ...both)).toEqual({
      content: [],
      _meta: { value: "004207", remainingMs: 5000, label: "Test", reason: "Dummy" },
    });
    closed = true;
    expect(yield* read(target, ...both)).toEqual({ content: [] });
    closed = false;
    yield* TestClock.adjust(5000);
    expect(yield* read(target, ...both)).toEqual({ content: [] });
  }),
);
