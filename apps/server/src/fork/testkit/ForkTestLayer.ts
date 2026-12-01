import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { systemError } from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

export const forkTestLayer = () =>
  Layer.mergeAll(
    Layer.effect(
      FileSystem.FileSystem,
      Effect.sync(() => {
        const files = new Map<string, string>();
        return FileSystem.makeNoop({
          exists: (path) => Effect.sync(() => files.has(path)),
          readFileString: Effect.fn("ForkTestFileSystem.readFileString")(function* (path) {
            const contents = files.get(path);
            if (contents !== undefined) return contents;
            return yield* systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
              pathOrDescriptor: path,
            });
          }),
          writeFileString: (path, contents) =>
            Effect.sync(() => {
              files.set(path, contents);
            }),
        });
      }),
    ),
    Path.layer,
    TestClock.layer(),
  );

const now = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");

export function makeThread(
  id: string,
  fields: Partial<Omit<OrchestrationV2AppThread, "id">> = {},
): OrchestrationV2AppThread {
  const threadId = ThreadId.make(id);
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("project:fork"),
    title: "Fork test thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.5" },
    createdBy: "user",
    creationSource: "web",
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...fields,
  };
}

export function makeRun(thread: OrchestrationV2AppThread, ordinal: number): OrchestrationV2Run {
  const id = RunId.make(`${thread.id}:run:${ordinal}`);
  return {
    id,
    ordinal,
    threadId: thread.id,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`${id}:message`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

export function makeSettings(fields: Partial<ServerSettings> = {}): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...fields };
}
