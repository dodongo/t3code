import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { makeMainOrchestrator } from "./mainOrchestrator.ts";
import { makeRuntimeInstructions } from "./runtimeInstructions.ts";

const first = { threadId: ThreadId.make("initial"), parentThreadId: null, archived: false };
const second = { ...first, threadId: ThreadId.make("other-project") };
const lineage = { parentThreadId: null, relationshipToParent: null, rootThreadId: first.threadId };
const settings = Effect.succeed({
  ...DEFAULT_SERVER_SETTINGS,
  delegation: {
    ...DEFAULT_SERVER_SETTINGS.delegation,
    instructions: "Main",
    mainOrchestratorInstructions: "Coordinate",
  },
});

it.layer(NodeServices.layer)("main-orchestrator", (it) => {
  it.effect("replaces main from the next lookup, only on this machine and thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const machine = yield* makeMainOrchestrator(dir);
      const resolve = makeRuntimeInstructions(settings, machine.current);
      const target = resolve({ threadId: first.threadId, lineage });
      expect(yield* target).toEqual({ instructions: "Main" });
      expect(yield* fs.readDirectory(dir)).toEqual([]);
      yield* machine.designate(first);
      yield* machine.designate(first);
      expect(yield* target).toEqual({ instructions: "Coordinate", mainOrchestrator: true });
      const resumed = yield* makeMainOrchestrator(dir);
      expect(yield* resumed.current).toBe(first.threadId);
      expect(yield* Effect.flip(resumed.designate(second))).toMatchObject({
        message: expect.stringContaining("already main-orchestrator"),
      });
      expect(
        yield* resolve({
          threadId: second.threadId,
          lineage: { ...lineage, rootThreadId: second.threadId },
        }),
      ).toEqual({ instructions: "Main" });
      expect(
        yield* resolve({
          threadId: second.threadId,
          lineage: { ...lineage, parentThreadId: first.threadId, relationshipToParent: "fork" },
        }),
      ).toEqual({ instructions: "Main" });
      const another = yield* makeMainOrchestrator(yield* fs.makeTempDirectoryScoped());
      expect(
        yield* makeRuntimeInstructions(
          settings,
          another.current,
        )({ threadId: first.threadId, lineage }),
      ).toEqual({ instructions: "Main" });
      yield* another.designate(second);
      expect(yield* another.current).toBe(second.threadId);
      expect(yield* target).toEqual({ instructions: "Coordinate", mainOrchestrator: true });
    }),
  );

  it.effect("concurrent setup across projects publishes one complete designation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const machine = yield* makeMainOrchestrator(yield* fs.makeTempDirectoryScoped());
      const results = yield* Effect.forEach(
        [first, second],
        (thread) => machine.designate(thread).pipe(Effect.as(thread.threadId), Effect.result),
        { concurrency: "unbounded" },
      );
      const selected = yield* machine.current;
      expect([first.threadId, second.threadId]).toContain(selected);
      expect(
        results.flatMap((result) => (result._tag === "Success" ? [result.success] : [])),
      ).toEqual([selected]);
    }),
  );

  it.effect("rejects ineligible threads and never overwrites unreadable state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const machine = yield* makeMainOrchestrator(dir);
      for (const thread of [
        { ...second, parentThreadId: first.threadId },
        { ...first, workflowStep: true as const },
        { ...first, archived: true },
        { ...first, readOnly: true as const },
      ]) {
        expect((yield* Effect.flip(machine.designate(thread))).message).toContain("top-level");
      }
      expect(yield* machine.current).toBeUndefined();
      const file = path.join(dir, "main-orchestrator");
      yield* fs.writeFileString(file, "");
      yield* Effect.flip(machine.designate(first));
      expect(yield* machine.current).toBeUndefined();
      expect(yield* fs.readFileString(file)).toBe("");
    }),
  );
});
