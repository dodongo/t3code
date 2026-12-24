import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import type { ProviderSessionManagerV2Shape } from "../../orchestration-v2/ProviderSessionManager.ts";

export const makeProviderSessionSelection = (
  idAllocator: IdAllocatorV2["Service"],
  fileSystem: FileSystem.FileSystem,
  projectionStore: ProjectionStoreV2Shape,
  providerSessions: ProviderSessionManagerV2Shape,
) =>
  Effect.fn("Orchestrator.providerSessionIdFor")(function* (input: {
    readonly adapter: ProviderAdapter["Service"];
    readonly providerInstanceId: ProviderInstanceId;
    readonly thread: OrchestrationV2AppThread;
  }) {
    const { adapter, providerInstanceId, thread } = input;
    const capabilities = yield* adapter.getCapabilities();
    if (
      capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      !thread.deniedSkills?.length
    ) {
      const sharedId = idAllocator.derive.providerSession({ providerInstanceId });
      if (thread.matchProviderSessionCwd !== true || thread.worktreePath === null) return sharedId;
      const cwd = thread.worktreePath;
      const matchesCwd = (sessionCwd: string) =>
        sessionCwd === cwd
          ? Effect.succeed(true)
          : Effect.all([fileSystem.realPath(sessionCwd), fileSystem.realPath(cwd)]).pipe(
              Effect.map(([sessionPath, requestedPath]) => sessionPath === requestedPath),
              Effect.orElseSucceed(() => false),
            );
      const shared = yield* providerSessions.get(sharedId);
      if (Option.isSome(shared) && (yield* matchesCwd(shared.value.providerSession.cwd)))
        return sharedId;
      if (thread.lineage.parentThreadId !== null) {
        const parent = yield* projectionStore.getThreadRecords(thread.lineage.parentThreadId, [
          "providerSessions",
        ]);
        for (const session of parent.providerSessions) {
          if (session.id === sharedId || session.providerInstanceId !== providerInstanceId)
            continue;
          const live = yield* providerSessions.get(session.id);
          if (Option.isSome(live) && (yield* matchesCwd(live.value.providerSession.cwd)))
            return session.id;
        }
      }
    }
    return yield* idAllocator.allocate.providerSession({ providerInstanceId, threadId: thread.id });
  });
