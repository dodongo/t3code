import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ServerConfig } from "../config.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import {
  fileInstallingMarker,
  makeProviderMaintenanceCommandCoordinator,
} from "../provider/providerMaintenanceCommandCoordinator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { makeProviderPins } from "./providerPinCommand.ts";
import { sweepPinnedProviders } from "./pinnedProviderUpdates.ts";
import { makeAutoUpdatePending } from "./pinnedReleases.ts";

const provider = (instance: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instance),
  driver: ProviderDriverKind.make(instance.replace(/_.*/, "")),
  enabled: false,
  installed: true,
  version: null,
  status: "disabled",
  auth: { status: "unknown" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const makeHarness = Effect.fn("makeHarness")(function* (instances: ReadonlyArray<string>) {
  const calls: Array<ReadonlyArray<string>> = [];
  const state = {
    busy: Effect.succeed(false),
    install: Effect.void as Effect.Effect<void>,
    latest: "v1.6.2" as string | null,
    cachedChannel: undefined as string | undefined,
    managed: undefined as string | undefined,
    npmPackage: null as string | null,
    onLookup: Effect.void as Effect.Effect<void>,
    releases: new Map<string, string>(),
    exitCode: 0,
    pinExitCode: 0,
    spawnFails: false,
    refreshSource: undefined as Effect.Effect<void, Error> | undefined,
    failing: new Set<string>(),
    timingOut: new Set<string>(),
    installerReleases: new Map<string, { version: string; installable: boolean } | null>(),
    updatable: new Map<string, string | null>(),
    prepare: Effect.void as Effect.Effect<void>,
  };
  const registry = {
    getProviders: Effect.succeed(instances.map(provider)),
    prepareUpdate: () => Effect.suspend(() => state.prepare),
    getProviderMaintenanceCapabilitiesForInstance: (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      options?: { readonly fresh?: boolean },
    ) => {
      if (options?.fresh) state.cachedChannel = undefined;
      const cached = state.cachedChannel;
      return state.failing.has(driver)
        ? Effect.die(new Error("lookup failed"))
        : Effect.succeed({
            ...makeManualOnlyProviderMaintenanceCapabilities({
              provider: driver,
              packageName: state.npmPackage,
            }),
            ...(state.managed === undefined ? {} : { latestVersion: state.managed }),
            ...(state.refreshSource === undefined
              ? {}
              : {
                  refreshLatestVersionSource: {
                    key: "source",
                    lockKey: "source",
                    run: state.refreshSource,
                  },
                }),
            ...(state.installerReleases.has(instanceId)
              ? {
                  managedUpdate: {
                    lockKey: `${driver}-managed`,
                    run: () => Effect.die("unexpected managed install"),
                  },
                  latestRelease: Effect.sync(() => state.installerReleases.get(instanceId) ?? null),
                }
              : {}),
            ...(state.npmPackage === null
              ? {
                  latestVersionCacheKey: cached === undefined ? driver : `${driver}-cached`,
                  lookupLatestVersion: Effect.suspend(() => state.onLookup).pipe(
                    Effect.map(() => cached ?? state.latest),
                  ),
                }
              : {}),
            ...(state.updatable.has(instanceId)
              ? {
                  update: {
                    command: "codex update",
                    executable: "codex",
                    args: ["update"],
                    lockKey: "codex-native",
                  },
                  latestVersionCacheKey: "codex-native",
                  lookupLatestVersion: Effect.sync(() => state.updatable.get(instanceId) ?? null),
                }
              : {}),
          } satisfies ProviderMaintenanceCapabilities);
    },
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];
  const runner = ProcessRunner.ProcessRunner.of({
    run: ({ command, args, onSpawn }) =>
      Effect.gen(function* () {
        if (state.spawnFails) {
          return yield* new ProcessRunner.ProcessSpawnError({
            command,
            argumentCount: args.length,
            cause: new Error("spawn failed"),
          });
        }
        onSpawn?.();
        calls.push([command, ...args]);
        if (state.timingOut.has(args.at(-2) ?? "")) {
          return yield* new ProcessRunner.ProcessTimeoutError({
            command,
            argumentCount: args.length,
            timeoutMs: 1,
          });
        }
        yield* state.install;
        return {
          stdout: state.releases.get(args[1] ?? "") ?? "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(
            args[0] === "ls-remote" ? state.exitCode : state.exitCode || state.pinExitCode,
          ),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  const sweep = sweepPinnedProviders(
    Effect.suspend(() => state.busy),
    new Map(),
  ).pipe(
    Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
    Effect.provideService(ProcessRunner.ProcessRunner, runner),
  );
  const settings = yield* Settings.ServerSettingsService;
  yield* settings.updateSettings({
    providerPinCommand: ["pin", "--land"],
    autoUpdateProviders: true,
  });
  return {
    calls,
    runner,
    state,
    settings,
    sweep,
    nextDay: TestClock.adjust("1 day").pipe(Effect.andThen(sweep)),
  };
});

const isolatedMachineLocks = Layer.effectDiscard(
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("TMPDIR", directory)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
  }),
);

const layer = Layer.mergeAll(
  Settings.ServerSettingsService.layerTest(),
  ModelManifest.layerTest,
  ProviderInstallationGate.layer,
  ProviderLatestVersions.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unexpected request")),
  ),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-pins-" }),
).pipe(Layer.provide(isolatedMachineLocks), Layer.provideMerge(NodeServices.layer));

it.effect("offers and pins supported harness releases for all four stacks", () =>
  Effect.gen(function* () {
    const stacks = [
      ["claudeAgent", "claude", "2.1.301", "2.1.302"],
      ["antigravity", "agy", "1.5.1", "1.6.0"],
      ["pi", "npm:@earendil-works/pi-coding-agent", "1.9.0", "1.10.0"],
      ["codex", "codex", "0.159.0", "0.160.0"],
    ] as const;
    const { runner, state, settings, sweep, nextDay, calls } = yield* makeHarness(
      stacks.map(([driver]) => driver),
    );
    const pins = yield* makeProviderPins(runner);
    const command = ["/bin/custom-tools", "ship", "--provider"];
    yield* settings.updateSettings({ providerPinCommand: command });
    for (const [driver, tool, version, latest] of stacks) {
      state.releases.set(
        tool,
        `99.0.0-beta.1\n${latest}\n${version}\n${driver === "antigravity" ? "2.0.0" : ""}\n`,
      );
      const snapshot = { ...provider(driver), enabled: true, installed: true, version };
      yield* pins.refresh(snapshot, command, () => Effect.succeed(false));
      const offered = pins.offer(snapshot, command);
      assert.strictEqual(
        offered.versionAdvisory?.updateCommand,
        `${command.join(" ")} ${driver} ${latest}`,
      );
    }
    assert.deepStrictEqual(
      yield* pins.stackReleases("/bin"),
      Object.fromEntries(stacks.map(([driver, , , latest]) => [driver, latest])),
    );
    yield* sweep;
    assert.isFalse(calls.some(([program]) => program === command[0]));
    yield* nextDay;
    assert.deepStrictEqual(
      calls.filter(([program]) => program === command[0]),
      stacks.map(([driver, , , latest]) => [...command, driver, latest]),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the last supported offer when a lookup fails but never installs from it", () =>
  Effect.gen(function* () {
    const { runner, state } = yield* makeHarness(["codex"]);
    const pins = yield* makeProviderPins(runner);
    const command = ["/bin/custom-tools", "ship", "--provider"];
    const snapshot = { ...provider("codex"), enabled: true, installed: true, version: "0.159.0" };
    state.releases.set("codex", "0.160.0");
    yield* pins.refresh(snapshot, command, () => Effect.succeed(false));
    const initial = pins.offer(snapshot, command);
    assert.strictEqual(initial.versionAdvisory?.latestVersion, "0.160.0");
    yield* (yield* ProviderLatestVersions.ProviderLatestVersions).invalidateAll;
    state.exitCode = 1;
    yield* pins.refresh(snapshot, command, () => Effect.succeed(false));
    const stale = pins.offer(snapshot, command);
    assert.deepStrictEqual(stale.versionAdvisory, initial.versionAdvisory);
    assert.isNull(yield* pins.stackLookup(snapshot.driver, command)!);
    const error = yield* Effect.flip(pins.stackReleases("/bin"));
    assert.include(error.message, "mise exit 1");
  }).pipe(Effect.provide(layer)),
);

it.effect("marks an offer pending until its automatic update fails or is overdue", () =>
  Effect.gen(function* () {
    const { runner, state, settings, sweep, nextDay } = yield* makeHarness(["codex"]);
    const pins = yield* makeProviderPins(runner);
    const command = ["/bin/custom-tools", "ship", "--provider"];
    yield* settings.updateSettings({ providerPinCommand: command });
    const autoUpdatePending = yield* makeAutoUpdatePending;
    const snapshot = { ...provider("codex"), enabled: true, installed: true, version: "0.159.0" };
    const isPending = Effect.fn(function* (enabled: boolean) {
      yield* pins.refresh(snapshot, command, autoUpdatePending(enabled));
      const advisory = pins.offer(snapshot, command).versionAdvisory;
      assert.strictEqual(advisory?.latestVersion, "0.160.0");
      assert.isTrue(advisory?.canUpdate);
      return advisory?.autoUpdatePending === true;
    });
    state.releases.set("codex", "0.160.0");
    assert.isFalse(yield* isPending(false));
    assert.isTrue(yield* isPending(true));
    yield* sweep;
    yield* TestClock.adjust("2 days");
    assert.isTrue(yield* isPending(true));
    yield* TestClock.adjust("1 milli");
    assert.isFalse(yield* isPending(true));

    state.pinExitCode = 1;
    yield* sweep;
    assert.isFalse(yield* isPending(true));
    state.pinExitCode = 0;
    yield* nextDay;
    assert.isTrue(yield* isPending(true));
  }).pipe(Effect.provide(layer)),
);

it.effect("owns updates only while a command is set, and runs only while they are on", () =>
  Effect.gen(function* () {
    const { calls, settings, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* settings.updateSettings({ providerPinCommand: [] });
    assert.isFalse(yield* sweep);
    yield* settings.updateSettings({ providerPinCommand: ["pin"], autoUpdateProviders: false });
    assert.isTrue(yield* sweep);
    assert.isTrue(yield* nextDay);
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("hands over a release once it has been the latest for a day", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    yield* sweep;
    assert.deepStrictEqual(calls, []);
    state.latest = "1.6.3";
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    yield* nextDay;
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.3"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("retries a failed command once, a day later", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    state.exitCode = 1;
    yield* sweep;
    yield* nextDay;
    yield* sweep;
    assert.strictEqual(calls.length, 1);
    yield* nextDay;
    yield* nextDay;
    assert.strictEqual(calls.length, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a due release while agents work, including work that starts at the lock", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    state.busy = Effect.succeed(true);
    yield* nextDay;
    let checks = 0;
    state.busy = Effect.sync(() => ++checks > 1);
    yield* sweep;
    assert.strictEqual(checks, 2);
    assert.deepStrictEqual(calls, []);
    state.busy = Effect.succeed(false);
    yield* sweep;
    assert.strictEqual(calls.length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a due release when the command is cleared while it waits", () =>
  Effect.gen(function* () {
    const { calls, state, settings, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    state.busy = settings
      .updateSettings({ providerPinCommand: [] })
      .pipe(Effect.orDie, Effect.as(false));
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a due release when the command is cleared during the last channel lookup", () =>
  Effect.gen(function* () {
    const { calls, state, settings, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    let lookups = 0;
    state.onLookup = Effect.suspend(() =>
      ++lookups === 2
        ? settings.updateSettings({ providerPinCommand: [] }).pipe(Effect.orDie, Effect.asVoid)
        : Effect.void,
    );
    yield* nextDay;
    assert.strictEqual(lookups, 2);
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the attempt when the command is cleared during the last work check", () =>
  Effect.gen(function* () {
    const { calls, state, settings, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    let checks = 0;
    state.busy = Effect.suspend(() =>
      ++checks === 3
        ? settings.updateSettings({ providerPinCommand: [] }).pipe(Effect.orDie, Effect.as(false))
        : Effect.succeed(false),
    );
    yield* nextDay;
    assert.strictEqual(checks, 3);
    assert.deepStrictEqual(calls, []);
    yield* settings.updateSettings({ providerPinCommand: ["pin", "--land"] });
    yield* sweep;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("holds another server's updater for the provider until its install ends", () =>
  Effect.gen(function* () {
    const { state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    const otherServer = yield* makeProviderMaintenanceCommandCoordinator({
      makeAlreadyRunningError: (targetKey) => new Error(targetKey),
    });
    const installing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const events: string[] = [];
    state.install = Deferred.succeed(installing, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
      Effect.andThen(Effect.sync(() => events.push("installed"))),
    );
    yield* sweep;
    const install = yield* Effect.forkChild(nextDay);
    yield* Deferred.await(installing);
    const pendingSleeps = TestClock.testClockWith((clock) =>
      Effect.sync(() => clock.stateUnsafe().sleeps.length),
    );
    const sleepsBeforeUpdate = yield* pendingSleeps;
    const update = yield* otherServer
      .withCommandLock({
        provider: ProviderDriverKind.make("antigravity"),
        targetKey: "agy",
        lockKey: "agy-built-in",
        run: Effect.sync(() => events.push("updated")),
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.withLive(Effect.sleep("1 millis")).pipe(
      Effect.andThen(pendingSleeps),
      Effect.repeat({ until: (sleeps) => sleeps > sleepsBeforeUpdate }),
    );
    assert.deepStrictEqual(events, []);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(install);
    yield* TestClock.adjust("1 second").pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep("5 millis"))),
      Effect.repeat({ until: () => events.length === 2 }),
    );
    yield* Fiber.join(update);
    assert.deepStrictEqual(events, ["installed", "updated"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts the day again when the channel moves while it waits and then moves back", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    state.busy = Effect.sync(() => {
      state.latest = "1.6.3";
      return false;
    });
    yield* nextDay;
    state.busy = Effect.succeed(false);
    state.latest = "1.6.2";
    yield* sweep;
    assert.deepStrictEqual(calls, []);
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves a managed install without an installer lookup alone instead of asking npm", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["codex"]);
    state.npmPackage = "@openai/codex";
    state.managed = "98.0.0";
    const npm = HttpClient.make((request) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json({ version: "99.0.0" }))),
    );
    yield* sweep.pipe(Effect.provideService(HttpClient.HttpClient, npm));
    yield* nextDay.pipe(Effect.provideService(HttpClient.HttpClient, npm));
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { instances: ["codex", "codex_managed"] },
  { instances: ["codex_managed", "codex"] },
])(
  "lets the installer of a managed instance decide for its provider: $instances",
  ({ instances }) =>
    Effect.gen(function* () {
      const { calls, state, sweep, nextDay } = yield* makeHarness(instances);
      state.latest = "99.0.0";
      state.installerReleases.set("codex_managed", null);
      yield* sweep;
      yield* nextDay;
      assert.deepStrictEqual(calls, []);
      state.installerReleases.set("codex_managed", { version: "98.0.0", installable: true });
      yield* sweep;
      yield* nextDay;
      assert.deepStrictEqual(calls, [["pin", "--land", "codex", "98.0.0"]]);
    }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { instances: ["codex", "codex_reused"] },
  { instances: ["codex_reused", "codex"] },
])(
  "follows the instance T3 Code can update over one it only reports on: $instances",
  ({ instances }) =>
    Effect.gen(function* () {
      const { calls, state, sweep, nextDay } = yield* makeHarness(instances);
      state.latest = "99.0.0";
      state.updatable.set("codex", null);
      yield* sweep;
      yield* nextDay;
      assert.deepStrictEqual(calls, []);
      state.updatable.set("codex", "98.0.0");
      yield* sweep;
      yield* nextDay;
      assert.deepStrictEqual(calls, [["pin", "--land", "codex", "98.0.0"]]);
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps the attempt when work starts while the provider is prepared", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    state.prepare = Effect.sync(() => {
      state.busy = Effect.succeed(true);
    });
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    state.prepare = Effect.void;
    state.busy = Effect.succeed(false);
    yield* sweep;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["fails", "is interrupted"] as const)(
  "keeps the attempt when the last work check %s",
  (ending) =>
    Effect.gen(function* () {
      const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
      yield* sweep;
      const reached = yield* Deferred.make<void>();
      let checks = 0;
      state.busy = Effect.suspend(() => {
        if (++checks < 3) return Effect.succeed(false);
        return Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(ending === "fails" ? Effect.die(new Error("lost")) : Effect.never),
        );
      });
      const sweeping = yield* nextDay.pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      yield* ending === "fails" ? Fiber.join(sweeping) : Fiber.interrupt(sweeping);
      assert.deepStrictEqual(calls, []);
      state.busy = Effect.succeed(false);
      yield* sweep;
      assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps the attempt but stops pending when the command cannot start", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    const autoUpdatePending = (yield* makeAutoUpdatePending)(true);
    const isPending = autoUpdatePending(ProviderDriverKind.make("antigravity"), "1.6.2");
    assert.isTrue(yield* isPending);
    state.spawnFails = true;
    yield* nextDay;
    assert.isFalse(yield* isPending);
    yield* nextDay;
    yield* nextDay;
    state.spawnFails = false;
    yield* sweep;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the last attempt when the store cannot take it back", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    const fileSystem = yield* FileSystem.FileSystem;
    const store = (yield* Path.Path).join(
      (yield* ServerConfig).stateDir,
      "provider-pin-releases.json",
    );
    yield* sweep;
    state.exitCode = 1;
    yield* nextDay;
    let checks = 0;
    let charged = "";
    state.busy = Effect.suspend(() =>
      ++checks < 3
        ? Effect.succeed(false)
        : Effect.gen(function* () {
            charged = yield* fileSystem.readFileString(store);
            yield* fileSystem.remove(store);
            yield* fileSystem.makeDirectory(store);
            return true;
          }).pipe(Effect.orDie),
    );
    yield* nextDay;
    assert.strictEqual(calls.length, 1);
    yield* fileSystem.remove(store, { recursive: true });
    yield* fileSystem.writeFileString(store, charged);
    state.busy = Effect.succeed(false);
    yield* sweep;
    assert.strictEqual(calls.length, 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("refreshes the installer's source before it reads the latest release", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    let published = "1.6.2";
    state.refreshSource = Effect.sync(() => {
      state.latest = published;
    });
    yield* sweep;
    published = "1.6.3";
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.3"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a due release until the installer's source can be refreshed", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    state.refreshSource = Effect.void;
    yield* sweep;
    // The unrefreshed source still names the release that was seen.
    state.refreshSource = Effect.fail(
      new ProcessRunner.ProcessTimeoutError({ command: "brew", argumentCount: 2, timeoutMs: 1 }),
    );
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    state.refreshSource = Effect.void;
    yield* sweep;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.2"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts the day again after a release the installer cannot install", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["codex_managed"]);
    const offer = (version: string, installable: boolean) =>
      state.installerReleases.set("codex_managed", { version, installable });
    offer("98.0.0", true);
    yield* sweep;
    offer("99.0.0", false);
    yield* nextDay;
    offer("98.0.0", true);
    yield* sweep;
    assert.deepStrictEqual(calls, []);
    offer("98.0.0", false);
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    offer("98.0.0", true);
    yield* sweep;
    assert.deepStrictEqual(calls, [["pin", "--land", "codex", "98.0.0"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a due release when the channel moves while it waits", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    state.busy = Effect.sync(() => {
      state.latest = "1.6.3";
      return false;
    });
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.3"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads the installer again before handing over, in case it was replaced", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["codex"]);
    state.cachedChannel = "98.0.0";
    state.latest = "97.0.0";
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "codex", "97.0.0"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("ignores the installed version when the channel is unavailable", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    state.latest = null;
    state.managed = "1.6.2";
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
    state.latest = "1.6.3";
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, [["pin", "--land", "antigravity", "1.6.3"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a due release while the machine lock is unavailable", () =>
  Effect.gen(function* () {
    const { calls, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    yield* sweep;
    const directory = yield* Config.String("TMPDIR").parse(ConfigProvider.fromEnv());
    yield* Effect.acquireUseRelease(
      Effect.sync(() => vi.stubEnv("TMPDIR", process.execPath)),
      () => nextDay,
      () => Effect.sync(() => vi.stubEnv("TMPDIR", directory)),
    );
    assert.deepStrictEqual(calls, []);
    yield* sweep;
    assert.strictEqual(calls.length, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("holds new sessions of the provider until its install ends", () =>
  Effect.gen(function* () {
    const { state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const installing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const events: string[] = [];
    state.install = Deferred.succeed(installing, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
      Effect.andThen(Effect.sync(() => events.push("installed"))),
    );
    yield* sweep;
    const install = yield* Effect.forkChild(nextDay);
    yield* Deferred.await(installing);
    const session = yield* gate
      .execute(
        ProviderInstanceId.make("antigravity"),
        Effect.sync(() => events.push("session")),
      )
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.yieldNow;
    assert.deepStrictEqual(events, []);
    const homebrewInstall = ProviderInstallationGate.launchedInstallation({
      ...makeManualOnlyProviderMaintenanceCapabilities({
        provider: ProviderDriverKind.make("antigravity"),
        packageName: null,
      }),
      installPath: "/opt/homebrew/bin/agy",
    });
    const otherServerWaits = Effect.suspend(() =>
      homebrewInstall === null
        ? Effect.succeed(false)
        : fileInstallingMarker().isInstalling(homebrewInstall),
    );
    assert.isTrue(yield* otherServerWaits);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(install);
    yield* Fiber.join(session);
    assert.isFalse(yield* otherServerWaits);
    assert.deepStrictEqual(events, ["installed", "session"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("updates the other providers when one cannot be checked or its command hangs", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["codex", "cursor", "antigravity"]);
    state.latest = "99.0.0";
    state.failing.add("codex");
    state.timingOut.add("cursor");
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, [
      ["pin", "--land", "cursor", "99.0.0"],
      ["pin", "--land", "antigravity", "99.0.0"],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a release rated incompatible", () =>
  Effect.gen(function* () {
    const { calls, state, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    state.latest = "1.0.0";
    yield* sweep;
    yield* nextDay;
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layer)),
);

it.effect("starts the day again when the saved releases are unreadable", () =>
  Effect.gen(function* () {
    const { calls, sweep, nextDay } = yield* makeHarness(["antigravity"]);
    const filePath = (yield* Path.Path).join(
      (yield* ServerConfig).stateDir,
      "provider-pin-releases.json",
    );
    yield* (yield* FileSystem.FileSystem).writeFileString(filePath, "{");
    yield* sweep;
    assert.deepStrictEqual(calls, []);
    yield* nextDay;
    assert.strictEqual(calls.length, 1);
  }).pipe(Effect.provide(layer)),
);
