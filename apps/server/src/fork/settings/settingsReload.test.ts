import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as ServerSettingsModule from "../../serverSettings.ts";
import { layerServerSettings } from "./serverSettings.testkit.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings reload", (it) => {
  it.effect("keeps live settings and suppresses changes until the file is valid again", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const settingsLayer = layerServerSettings().pipe(
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            watch: (_path, options) =>
              Stream.unwrap(
                Effect.sync(() => {
                  options?.onReady?.();
                  return Stream.fromQueue(events);
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(settingsPath, '{"responseStreamingMode":"turn"}');
        yield* service.start;
        const getProblem = service.getSettingsSnapshot.pipe(Effect.map(({ problem }) => problem));
        const initial = yield* service.getSettings;
        assert.equal(initial.responseStreamingMode, "turn");
        const changes = yield* service.subscribeChanges;
        const firstChange = yield* changes.pipe(Stream.runHead, Effect.forkChild);
        const edit = (contents: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(settingsPath, contents);
            yield* Queue.offer(events, { _tag: "Update", path: "settings.json" });
            yield* TestClock.adjust("1 second");
            yield* service.withSettingsSnapshot(() => Effect.void);
          });
        const broken = JSON.stringify({ delegation: { instructions: "x".repeat(3501) } });
        yield* edit(broken);
        assert.deepEqual(
          yield* getProblem,
          Option.some({
            path: settingsPath,
            issues: "delegation.instructions: Instructions exceed 3,500 UTF-8 bytes.",
            runningOn: "kept-settings",
          }),
        );
        assert.deepEqual(yield* service.getSettings, initial);
        const error = yield* Effect.flip(
          service.updateSettings({ responseStreamingMode: "paragraph" }),
        );
        assert.equal(error.operation, "read-file");
        assert.equal(yield* fs.readFileString(settingsPath), broken);
        assert.deepEqual(yield* service.getSettings, initial);
        yield* edit('{"responseStreamingMode":"paragraph"}');
        assert.deepEqual(yield* getProblem, Option.none());
        assert.equal((yield* service.getSettings).responseStreamingMode, "paragraph");
        assert.equal(
          Option.getOrThrow(yield* Fiber.join(firstChange)).responseStreamingMode,
          "paragraph",
        );
      }).pipe(Effect.provide(settingsLayer));
    }),
  );

  it.effect("emits defaults once while repeated edits stay invalid", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const settingsLayer = layerServerSettings().pipe(
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            watch: (_path, options) =>
              Stream.unwrap(
                Effect.sync(() => {
                  options?.onReady?.();
                  return Stream.fromQueue(events);
                }),
              ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const { settingsPath } = yield* ServerConfig.ServerConfig;
        const service = yield* ServerSettingsModule.ServerSettingsService;
        yield* fs.writeFileString(settingsPath, '{"defaultAutoPull": tru');
        yield* service.start;
        const changes = yield* service.subscribeChanges;
        const firstChange = yield* changes.pipe(Stream.runHead, Effect.forkChild);
        const edit = (contents: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(settingsPath, contents);
            yield* Queue.offer(events, { _tag: "Update", path: "settings.json" });
            yield* TestClock.adjust("1 second");
            yield* service.withSettingsSnapshot(() => Effect.void);
          });
        yield* edit('{"usageHistoryRetentionDays": 0}');
        assert.equal(
          Option.getOrThrow((yield* service.getSettingsSnapshot).problem).runningOn,
          "defaults",
        );
        yield* edit('{"responseStreamingMode":"paragraph"}');
        assert.equal(
          Option.getOrThrow(yield* Fiber.join(firstChange)).responseStreamingMode,
          "paragraph",
        );
      }).pipe(Effect.provide(settingsLayer));
    }),
  );

  it.effect.each([
    { label: "valid", invalidEdit: undefined },
    { label: "malformed", invalidEdit: '{"defaultAutoPull": tru' },
  ])(
    "retries settings.json after start cannot read it and handles a $label edit",
    ({ invalidEdit }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
        let unreadable = false;
        const readFailure = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "readFileString",
          description: "Forced settings read failure.",
        });
        const settingsLayer = layerServerSettings().pipe(
          Layer.provide(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              readFileString: (path, encoding) =>
                Effect.suspend(() =>
                  unreadable && path.endsWith("settings.json")
                    ? Effect.fail(readFailure)
                    : fs.readFileString(path, encoding),
                ),
              watch: (_path, options) =>
                Stream.unwrap(
                  Effect.sync(() => {
                    options?.onReady?.();
                    return Stream.fromQueue(events);
                  }),
                ),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const { settingsPath } = yield* ServerConfig.ServerConfig;
          const service = yield* ServerSettingsModule.ServerSettingsService;
          yield* fs.writeFileString(settingsPath, '{"defaultRuntimeMode":"full-access"}');
          assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
          const changes = yield* service.subscribeChanges;
          const firstChange = yield* changes.pipe(Stream.runHead, Effect.forkChild);
          unreadable = true;

          const startError = yield* Effect.flip(service.start);
          assert.equal(startError.operation, "read-file");
          assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");

          unreadable = false;
          if (invalidEdit !== undefined) {
            yield* fs.writeFileString(settingsPath, invalidEdit);
            yield* Queue.offer(events, { _tag: "Update", path: "settings.json" });
            yield* TestClock.adjust("1 second");
            const snapshot = yield* service.getSettingsSnapshot;
            assert.equal(Option.getOrThrow(snapshot.problem).runningOn, "kept-settings");
            assert.equal(snapshot.settings.defaultRuntimeMode, "full-access");
            assert.isUndefined(firstChange.pollUnsafe());
          }
          yield* fs.writeFileString(
            settingsPath,
            '{"defaultRuntimeMode":"approval-required","responseStreamingMode":"paragraph"}',
          );
          yield* Queue.offer(events, { _tag: "Update", path: "settings.json" });
          yield* TestClock.adjust("1 second");
          const changed = Option.getOrThrow(yield* Fiber.join(firstChange));
          assert.deepEqual(changed, yield* service.getSettings);
          assert.equal(changed.defaultRuntimeMode, "approval-required");
          assert.equal(changed.responseStreamingMode, "paragraph");
        }).pipe(Effect.provide(settingsLayer));
      }),
  );
});

it.effect.each([true, false])("start announces settings only if changed (changed: %s)", (changed) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    yield* fs.writeFileString(
      config.settingsPath,
      changed ? "invalid JSON" : `{ "responseStreamingMode": "turn" }`,
    );
    const before = yield* service.getSettings;
    const changes = yield* service.subscribeChanges;
    if (changed) {
      assert.notEqual(before.responseStreamingMode, "turn");
      yield* fs.writeFileString(config.settingsPath, `{ "responseStreamingMode": "turn" }`);
    }

    yield* service.start;
    const after = yield* service.getSettings;
    assert.equal(after.responseStreamingMode, "turn");

    const updated = yield* service.updateSettings({ responseStreamingMode: "paragraph" });
    const firstChange = yield* Stream.runHead(changes);
    assert.deepEqual(firstChange, Option.some(changed ? after : updated));
  }).pipe(
    Effect.provide(
      layerServerSettings().pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  if (directory !== active) {
                    options?.onReady?.();
                    return Stream.never;
                  }
                  if (yield* Deferred.isDone(replaced)) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);

      yield* Deferred.succeed(replaced, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      const published = yield* changes.pipe(Stream.runHead);
      assert.equal(Option.getOrThrow(published).responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
