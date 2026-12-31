import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { realTest } from "../../../testkit/realTest.ts";
import { makeAntigravityPromptSampler } from "./promptSuggestion.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const AGY = `#!/bin/sh
if grep -q block; then exec sleep 600; fi
echo '{"response":"{\\"suggestion\\":\\"Run the tests\\"}","conversation_id":"conversation-1"}'
`;

const makeHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const binaryPath = `${yield* fs.makeTempDirectoryScoped()}/agy`;
  yield* fs.writeFileString(binaryPath, AGY);
  yield* fs.chmod(binaryPath, 0o755);

  const launches: Array<{
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly handle: ChildProcessSpawner.ChildProcessHandle;
    directoryExistedAtStop?: boolean;
    stoppedAt?: number;
  }> = [];
  const blocked = yield* Deferred.make<void>();
  const session = yield* Scope.fork(yield* Effect.scope);
  const sampler = yield* makeAntigravityPromptSampler.pipe(Scope.provide(session));
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected pipeline.");
      const cwd = command.options.cwd!;
      const handle = yield* spawner.spawn(command);
      const launch: (typeof launches)[number] = {
        cwd,
        args: command.args.slice(3).map(String),
        handle,
      };
      launches.push(launch);
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          launch.stoppedAt = yield* Clock.currentTimeMillis;
          launch.directoryExistedAtStop = yield* fs.exists(cwd).pipe(Effect.orDie);
        }),
      );
      if (launches.length === 2) yield* Deferred.succeed(blocked, undefined);
      return handle;
    }),
  );
  const sample = (thread: string, ...history: ReadonlyArray<string>) =>
    sampler({
      threadId: ThreadId.make(thread),
      binaryPath,
      environment: {},
      model: "gemini-test",
      effort: "low",
      request: { history, instruction: "Predict" },
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));
  const assertRemoved = Effect.fnUntraced(function* (launch: (typeof launches)[number]) {
    expect(yield* launch.handle.isRunning).toBe(false);
    expect(launch.directoryExistedAtStop).toBe(true);
    expect(yield* fs.exists(launch.cwd)).toBe(false);
  });
  return { fs, launches, blocked, session, sample, assertRemoved };
});

it.layer(NodeServices.layer)("makeAntigravityPromptSampler", (it) => {
  realTest(it.effect.skipIf(windowsHost))(
    "stops a running prediction before deleting every conversation when the session closes",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.sample("idle", "a");
        yield* h.sample("running", "block").pipe(Effect.forkIn(h.session));
        yield* Deferred.await(h.blocked);
        expect(yield* h.fs.exists(h.launches[0]!.cwd)).toBe(true);

        yield* Scope.close(h.session, Exit.void);

        yield* h.assertRemoved(h.launches[0]!);
        yield* h.assertRemoved(h.launches[1]!);
      }),
  );

  realTest(it.effect.skipIf(windowsHost))(
    "starts over after a newer turn interrupts a prediction",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.sample("thread", "a");
        const running = yield* h.sample("thread", "a", "block").pipe(Effect.forkIn(h.session));
        yield* Deferred.await(h.blocked);
        expect(h.launches[1]).toMatchObject({ cwd: h.launches[0]!.cwd, args: ["conversation-1"] });

        yield* Fiber.interrupt(running);

        yield* h.assertRemoved(h.launches[1]!);
        expect(yield* h.sample("thread", "a", "b")).toBe("Run the tests");
        expect(h.launches[2]!.args).toEqual([]);
        expect(h.launches[2]!.cwd).not.toBe(h.launches[0]!.cwd);
      }),
  );

  realTest(it.effect.skipIf(windowsHost))(
    "gives a prediction two minutes before starting over",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* h.sample("thread", "a");
        const running = yield* h
          .sample("thread", "a", "block")
          .pipe(Effect.exit, Effect.forkIn(h.session));
        yield* Deferred.await(h.blocked);

        yield* TestClock.adjust("119 seconds");
        yield* TestClock.adjust("1 second");

        expect(Exit.isFailure(yield* Fiber.join(running))).toBe(true);
        expect(h.launches[1]!.stoppedAt).toBe(120_000);
        yield* h.assertRemoved(h.launches[1]!);
      }),
  );
});
