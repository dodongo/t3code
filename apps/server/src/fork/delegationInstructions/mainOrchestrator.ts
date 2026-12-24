import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadDetail } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ForkRefusal } from "../ForkHooks.ts";

export const makeMainOrchestrator = Effect.fn("makeMainOrchestrator")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(stateDir, "main-orchestrator");
  const read = fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ThreadId)));
  const current = read.pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Could not read the main-orchestrator designation.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
  const designate = Effect.fn("mainOrchestrator.designate")(function* (
    thread: Pick<
      OrchestratorMcpThreadDetail,
      "threadId" | "parentThreadId" | "delegatedFrom" | "archived" | "readOnly" | "workflowStep"
    >,
  ) {
    if (
      thread.parentThreadId !== null ||
      thread.delegatedFrom ||
      thread.workflowStep ||
      thread.archived ||
      thread.readOnly
    ) {
      return yield* new ForkRefusal({ message: "Choose an unarchived local top-level thread." });
    }
    const staging = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: ".main-orchestrator-",
    });
    yield* fs.writeFileString(staging, thread.threadId);
    yield* fs
      .link(staging, file)
      .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void));
    const selected = yield* read;
    if (selected !== thread.threadId) {
      return yield* new ForkRefusal({
        message: `Thread ${selected} is already main-orchestrator on this machine (${file}).`,
      });
    }
  }, Effect.scoped);
  return { current, designate };
});
