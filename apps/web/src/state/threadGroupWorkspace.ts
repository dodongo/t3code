import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2OlderSettledCursor,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export function isWorkspaceProject(
  project: Pick<EnvironmentProject, "environmentId" | "archivedAt" | "isScratch">,
  environmentId: EnvironmentId,
) {
  return project.environmentId === environmentId && !project.archivedAt && !project.isScratch;
}

type GroupThread = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "title"
  | "group"
  | "projectId"
  | "worktreePath"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "handoff"
>;

type SettledGroupThread = GroupThread & Pick<OrchestrationV2ThreadShell, "settledAt">;

export async function readThreadGroup<T extends SettledGroupThread>(input: {
  readonly environmentId: EnvironmentId;
  readonly groupId: ThreadGroup["id"];
  readonly readShell: (environmentId: EnvironmentId) => {
    readonly generation: number;
    readonly olderSettledBefore: string | undefined;
    readonly threads: ReadonlyArray<T>;
    readonly archivedThreads: ReadonlyArray<T>;
    readonly removedAt: ReadonlyMap<ThreadId, number>;
  } | null;
  readonly readPage: (
    environmentId: EnvironmentId,
    before: OrchestrationV2OlderSettledCursor,
    limit: number,
  ) => Promise<{ readonly threads: ReadonlyArray<T>; readonly snapshotSequence: number } | string>;
}) {
  const { environmentId, groupId } = input;
  const initial = input.readShell(environmentId);
  if (!initial) return { _tag: "Stale" } as const;
  const older = new Map<ThreadId, { readonly thread: T; readonly sequence: number }>();
  if (initial.olderSettledBefore !== undefined) {
    let before: OrchestrationV2OlderSettledCursor = { settledAt: initial.olderSettledBefore };
    const limit = 50;
    while (true) {
      const page = await input.readPage(environmentId, before, limit);
      if (typeof page === "string") return { _tag: "Error", message: page } as const;
      for (const thread of page.threads) {
        if (thread.group?.id === groupId) {
          older.set(thread.id, { thread, sequence: page.snapshotSequence });
        }
      }
      if (page.threads.length < limit) break;
      const last = page.threads.at(-1);
      if (!last?.settledAt) return { _tag: "Stale" } as const;
      const next = { settledAt: DateTime.formatIso(last.settledAt), threadId: last.id };
      if (next.settledAt === before.settledAt && next.threadId === before.threadId) {
        return { _tag: "Stale" } as const;
      }
      before = next;
    }
  }

  const live = input.readShell(environmentId);
  if (!live || live.generation !== initial.generation) return { _tag: "Stale" } as const;
  const members = new Map<ThreadId, T>();
  for (const [id, { thread, sequence }] of older) {
    if ((live.removedAt.get(id) ?? -1) <= sequence) members.set(id, thread);
  }
  for (const member of [...live.threads, ...live.archivedThreads]) {
    if (member.group?.id === groupId) members.set(member.id, member);
    else members.delete(member.id);
  }
  return { _tag: "Ready", threads: [...members.values()] } as const;
}

export async function moveThreadGroup<T extends GroupThread>(input: {
  readonly groupId: ThreadGroup["id"];
  readonly projectId: ProjectId;
  readonly threads: ReadonlyArray<T>;
  readonly move: (thread: T) => Promise<string | null>;
}) {
  const movers = input.threads.filter(
    (thread) =>
      thread.group?.id === input.groupId &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      (thread.projectId !== input.projectId || thread.worktreePath !== null),
  );
  const unavailable = movers.find(
    (thread) =>
      thread.lineage.relationshipToParent === "subagent" || !threadCanStartHandoff(thread.handoff),
  );
  if (unavailable) return { _tag: "Unavailable", thread: unavailable } as const;

  const failures: Array<{ readonly thread: T; readonly error: string }> = [];
  let moved = 0;
  const batchSize = 4;
  for (let start = 0; start < movers.length; start += batchSize) {
    const results = await Promise.all(
      movers.slice(start, start + batchSize).map(async (thread) => ({
        thread,
        error: await input.move(thread),
      })),
    );
    for (const { thread, error } of results) {
      if (error === null) moved++;
      else failures.push({ thread, error });
    }
  }
  return { _tag: "Complete", moved, failures } as const;
}
