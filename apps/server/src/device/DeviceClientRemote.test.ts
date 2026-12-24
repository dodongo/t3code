import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";
import { deviceConfigurationFromSettings } from "@dotfiles/device/DeviceEnvironment";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { DeviceClient, layerRemote } from "./DeviceClient.ts";
import { DeviceServerError, DeviceServerProcess } from "./DeviceClientRemote.ts";

import { checkParity, fixture, state } from "./DeviceClientRemote.test-support.ts";
import { deviceServerBuild } from "./deviceServerBuild.ts";

it.effect("layerRemote: maps unavailable transport for every device operation", () => {
  let spawnAttempts = 0;
  const endpointAbsent = new DeviceServerError({ message: "Endpoint absent" });
  return Effect.gen(function* () {
    const client = yield* DeviceClient;
    const threadId = ThreadId.make("thread");
    const target = { deviceId: "simulator", platform: "ios" } as const;
    const initial = yield* Stream.runHead(client.stateStream);
    expect(initial).toMatchObject({
      value: { hostStatus: "failed", hostStatusDetail: expect.any(String) },
    });
    const operations = [
      [
        "testHost",
        Effect.flip(client.testHost({ id: "ssh", kind: "ssh", label: "SSH", target: "user@host" })),
      ],
      ["configure", Effect.flip(client.configure({}))],
      ["list", Effect.flip(client.list)],
      ["updateTool", Effect.flip(client.updateTool("hub"))],
      ["retryHost", Effect.flip(client.retryHost("local"))],
      ["open", Effect.flip(client.open({ ...target, threadId }))],
      ["close", Effect.flip(client.close({ threadId }))],
      ["shutdown", Effect.flip(client.shutdown(target))],
      ["detail", Effect.flip(client.detail(target))],
      ["action", Effect.flip(client.action({ ...target, type: "setAppearance", value: "dark" }))],
      ["screenshot", Effect.flip(client.screenshot(target))],
    ] as const;
    const failures = yield* Effect.forEach(
      operations,
      ([operation, run]) => Effect.map(run, (error) => ({ operation, error })),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    const rest = yield* Effect.all(
      {
        eas: Effect.flip(client.easAccount({})),
        simlock: Effect.flip(client.simlockIdentity({})),
        list: Effect.flip(client.device_list(threadId, {})),
        open: Effect.flip(client.device_open(threadId, undefined, {})),
        screenshot: Effect.flip(client.device_screenshot(threadId, {})),
        close: Effect.flip(client.device_close(threadId, {})),
        inspect: client.inspect,
        route: client.hubRoute("/", ""),
        sessions: client.sessionsForThread(threadId),
        apply: client.applySettings({
          settings: deviceConfigurationFromSettings(DEFAULT_SERVER_SETTINGS),
          initial: false,
        }),
      },
      { concurrency: "unbounded" },
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("16 seconds");
    for (const { operation, error } of yield* Fiber.join(failures)) {
      expect(error).toMatchObject({
        _tag: "DeviceOperationError",
        operation,
        reason: "request_failed",
      });
    }
    const outcome = yield* Fiber.join(rest);
    expect(outcome.eas).toMatchObject({
      _tag: "DeviceEasAccountError",
      reason: "Could not reach the T3 device server.",
    });
    expect(outcome.simlock).toMatchObject({
      _tag: "DeviceSimlockIdentityError",
      reason: "Could not reach the T3 device server.",
    });
    for (const error of [outcome.list, outcome.open, outcome.screenshot, outcome.close]) {
      expect(error).toMatchObject({
        _tag: "DeviceToolUnavailableError",
        reason: "Could not reach the T3 device server.",
      });
    }
    expect(outcome.inspect).toMatchObject({
      hostStatus: "failed",
      hostStatusDetail: expect.stringContaining("Endpoint absent"),
    });
    expect(outcome.route).toEqual({ _tag: "NotRunning" });
    expect(outcome.sessions).toEqual([]);
    expect(outcome.apply).toBeUndefined();
  }).pipe(
    Effect.provide(
      layerRemote.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettingsService.layerTest(),
            ServerConfig.layerTest("/work", "/base").pipe(
              Layer.provide(FileSystem.layerNoop({ makeDirectory: () => Effect.void })),
            ),
            Layer.succeed(DeviceServerProcess, {
              probe: () => Effect.fail(endpointAbsent),
              spawn: Effect.suspend(() =>
                spawnAttempts++ === 0 ? Effect.fail(endpointAbsent) : Effect.never,
              ),
              terminate: () => Effect.void,
            }),
          ),
        ),
        Layer.provide(Path.layer),
      ),
    ),
  );
});

it.effect("layerRemote: starts the shared server and streams ordered state", () =>
  Effect.gen(function* () {
    const { remote, events, changes } = yield* fixture();
    expect(yield* remote.list).toEqual(state);
    expect(events).toEqual(["spawn"]);
    const ready = yield* Deferred.make<void>();
    const revisions = yield* Deferred.make<ReadonlyArray<number>>();
    yield* remote.stateStream.pipe(
      Stream.filter((value) => value.hostStatus === "ready"),
      Stream.tap((value) =>
        value.revision === 1 ? Deferred.succeed(ready, undefined) : Effect.void,
      ),
      Stream.map((value) => value.revision),
      Stream.take(3),
      Stream.runCollect,
      Effect.flatMap((values) => Deferred.succeed(revisions, values)),
      Effect.forkScoped,
    );
    yield* Deferred.await(ready);
    yield* PubSub.publish(changes, { ...state, revision: 2 });
    yield* PubSub.publish(changes, { ...state, revision: 3 });
    expect(yield* Deferred.await(revisions)).toEqual([1, 2, 3]);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("stateStream: starts with the server's state, not a placeholder", () =>
  Effect.gen(function* () {
    const { remote } = yield* fixture();
    expect(yield* Stream.runHead(remote.stateStream)).toEqual(Option.some(state));
  }).pipe(Effect.provide(Path.layer)),
);

it.effect.each(["version", "hostToken"] as const)(
  "layerRemote: terminates a device server with a stale %s before spawning",
  (stale) =>
    Effect.gen(function* () {
      const { remote, events } = yield* fixture({ stale });
      yield* remote.list;
      expect(events).toEqual(["terminate 42", "spawn"]);
    }).pipe(Effect.provide(Path.layer)),
);

it("deviceServerBuild: identifies a source run by its device sources", () => {
  expect(deviceServerBuild).toMatch(/\+source-[0-9a-f]{16}$/);
});

it.effect("layerRemote: never connects to a device server from another build after spawning", () =>
  Effect.gen(function* () {
    const { remote, events, applied } = yield* fixture({ stale: "version", spawnKeepsStale: true });
    yield* Effect.forkChild(remote.list);
    yield* TestClock.adjust("16 seconds");
    yield* Effect.sleep("200 millis").pipe(TestClock.withLive);
    expect(events.slice(0, 2)).toEqual(["terminate 42", "spawn"]);
    expect(yield* Queue.size(applied)).toBe(0);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("configure: failed T3 settings update prevents remote configuration", () =>
  Effect.gen(function* () {
    const { remote, configureCalled } = yield* fixture({ failSettings: true });
    yield* remote.list;
    expect(yield* Effect.flip(remote.configure({ enabled: true }))).toMatchObject({
      operation: "configure",
      reason: "settings_failed",
    });
    expect(yield* Ref.get(configureCalled)).toBe(false);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("configure: pushes the settings change only after the server applied configure", () =>
  Effect.gen(function* () {
    const { remote, applied, configureEntered, configureRelease } = yield* fixture({
      holdConfigure: true,
    });
    yield* remote.list;
    yield* Queue.take(applied);
    const configure = yield* remote.configure({ enabled: false }).pipe(Effect.forkScoped);
    yield* Deferred.await(configureEntered);
    yield* Effect.sleep("200 millis").pipe(TestClock.withLive);
    expect(yield* Queue.size(applied)).toBe(0);
    yield* Deferred.succeed(configureRelease, undefined);
    yield* Fiber.join(configure);
    expect((yield* Queue.take(applied)).settings.enableDeviceSupport).toBe(false);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("layerRemote: pushes T3 settings on connect and on each change", () =>
  Effect.gen(function* () {
    const { remote, settings, settingsChanges, applied } = yield* fixture();
    yield* remote.list;
    expect(yield* Queue.take(applied)).toEqual({
      settings: deviceConfigurationFromSettings(yield* settings.getSettings),
      initial: true,
    });
    const changed = yield* settings.updateSettings({ enableDeviceSupport: false });
    yield* PubSub.publish(settingsChanges, changed);
    expect(yield* Queue.take(applied)).toEqual({
      settings: deviceConfigurationFromSettings(changed),
      initial: false,
    });
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("layerRemote: remaps a dropped request and reconnects without closing subscribers", () =>
  Effect.gen(function* () {
    const fixtureState = yield* fixture();
    const { remote, events, disconnect, listStarted, listPaused } = fixtureState;
    yield* remote.list;
    const failed = yield* Deferred.make<void>();
    const reconnected = yield* Deferred.make<void>();
    yield* remote.stateStream.pipe(
      Stream.runForEach((value) =>
        Effect.gen(function* () {
          if (value.hostStatus === "failed") yield* Deferred.succeed(failed, undefined);
          if (value.hostStatus === "ready" && (yield* Deferred.isDone(failed)))
            yield* Deferred.succeed(reconnected, undefined);
        }),
      ),
      Effect.forkScoped,
    );
    yield* Ref.set(listPaused, true);
    const request = yield* Effect.flip(remote.list).pipe(Effect.forkScoped);
    yield* Deferred.await(listStarted);
    yield* disconnect;
    expect(yield* Fiber.join(request)).toMatchObject({
      operation: "list",
      reason: "request_failed",
    });
    yield* Deferred.await(failed);
    expect(yield* Effect.flip(remote.list)).toMatchObject({
      operation: "list",
      reason: "request_failed",
    });
    yield* Ref.set(listPaused, false);
    yield* TestClock.adjust("500 millis");
    yield* Deferred.await(reconnected);
    expect(yield* remote.list).toEqual(state);
    expect(events).toEqual(["spawn", "spawn"]);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("layerRemote: resends every thread's activity after reconnecting", () =>
  Effect.gen(function* () {
    const { remote, activity, disconnect } = yield* fixture();
    yield* remote.list;
    expect(yield* Queue.take(activity)).toEqual([]);
    const busy = { threadId: ThreadId.make("busy"), holder: { title: "Busy" } };
    const idle = { threadId: ThreadId.make("idle"), holder: null };
    yield* remote.threadActivity([busy]);
    expect(yield* Queue.take(activity)).toEqual([busy]);
    yield* disconnect;
    yield* remote.threadActivity([idle]).pipe(Effect.forkScoped);
    yield* TestClock.adjust("500 millis");
    expect(yield* Queue.take(activity)).toEqual([busy, idle]);
  }).pipe(Effect.provide(Path.layer)),
);

it.effect("layerRemote: preserves all encoded local client results", () =>
  checkParity(false).pipe(Effect.provide(Path.layer)),
);
