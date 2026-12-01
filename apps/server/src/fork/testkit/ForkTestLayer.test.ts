import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { forkTestLayer, makeRun, makeSettings, makeThread } from "./ForkTestLayer.ts";

it.effect("forkTestLayer supplies a deterministic clock and an isolated file system", () => {
  const run = makeRun(makeThread("thread:fork-test"), 1);
  const settings = makeSettings();
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join("/fork", run.id, "settings.json");
    assert.isFalse(yield* fs.exists(file));
    yield* fs.writeFileString(file, JSON.stringify(settings));
    assert.strictEqual(yield* fs.readFileString(file), JSON.stringify(settings));
    const start = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust("1 second");
    assert.strictEqual(yield* Clock.currentTimeMillis, start + 1000);
  }).pipe(Effect.provide(forkTestLayer()));
});
