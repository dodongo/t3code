import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { ForkReadModel } from "../ForkReadModel.ts";
import { forkTestLayer, makeRun, makeSettings, makeThread } from "./ForkTestLayer.ts";

it.effect("forkTestLayer supplies deterministic reply order and an isolated file system", () => {
  const thread = makeThread("thread:fork-test");
  const runs = [makeRun(thread, 1), makeRun(thread, 2)];
  const settings = makeSettings();
  return Effect.gen(function* () {
    const model = yield* ForkReadModel;
    const [reply] = yield* model.recentCompletedReplies(thread.id, 1);
    assert.strictEqual(reply?.runId, runs[1]?.id);
    assert.strictEqual(yield* model.latestChildRunStart(thread.id, "reviewer"), 11);
    assert.isUndefined(yield* model.latestChildRunStart(thread.id, "other"));
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join("/fork", "settings.json");
    assert.isFalse(yield* fs.exists(file));
    yield* fs.writeFileString(file, JSON.stringify(settings));
    assert.strictEqual(yield* fs.readFileString(file), JSON.stringify(settings));
    const start = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust("1 second");
    assert.strictEqual(yield* Clock.currentTimeMillis, start + 1000);
  }).pipe(
    Effect.provide(
      forkTestLayer({
        replies: runs.flatMap((run) =>
          run.completedAt === null
            ? []
            : [
                {
                  threadId: run.threadId,
                  ordinal: run.ordinal,
                  runId: run.id,
                  completedAt: run.completedAt,
                  startedAt: run.startedAt,
                  text: `Reply ${run.ordinal}`,
                },
              ],
        ),
        starts: [11, 10].map((sequence) => ({
          parentThreadId: thread.id,
          profile: "reviewer",
          sequence,
        })),
      }),
    ),
  );
});
