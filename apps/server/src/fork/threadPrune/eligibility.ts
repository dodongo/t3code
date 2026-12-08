import type { OrchestrationV2RunStatus } from "@t3tools/contracts";

export interface PruneFacts {
  readonly updatedAt: number;
  readonly pinned: boolean;
  readonly runStatuses: ReadonlyArray<OrchestrationV2RunStatus>;
  readonly queuedInput: boolean;
  readonly pendingBackground: boolean;
  readonly pendingRequest: boolean;
  readonly scheduled: boolean;
}

export function pruneBlocker(facts: PruneFacts | null, cutoff: number) {
  if (facts === null) return "deleted";
  if (!(facts.updatedAt < cutoff)) return "recent";
  if (facts.pinned) return "pinned";
  if (facts.queuedInput) return "queued-input";
  if (
    facts.runStatuses.some(
      (status) =>
        !["completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(status),
    )
  )
    return "active-run";
  if (facts.pendingBackground) return "background-work";
  if (facts.pendingRequest) return "runtime-request";
  if (facts.scheduled) return "scheduled-task";
  return null;
}

export type PruneBlocker = NonNullable<ReturnType<typeof pruneBlocker>>;
