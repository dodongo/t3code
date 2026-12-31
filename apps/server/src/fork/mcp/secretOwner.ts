import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { isTerminalRunStatus } from "../../orchestration-v2/runStatus.ts";

export interface SecretOwner {
  readonly namespace: string;
  readonly runId: OrchestrationV2Run["id"];
  readonly nodeId: NonNullable<OrchestrationV2Run["rootNodeId"]>;
  readonly state: (now: number, displayPipe?: boolean) => "inline" | "running" | "closed";
}

export const taskSecretPrefix = "turn-item:secret-task:";
export const secretIsLive = (
  owner: SecretOwner | undefined,
  run: OrchestrationV2Run,
  now: number,
) => {
  if (!owner) return !isTerminalRunStatus(run.status);
  if (run.id !== owner.runId || run.rootNodeId !== owner.nodeId) return false;
  const state = owner.state(now);
  return (
    state !== "closed" &&
    (!isTerminalRunStatus(run.status) || (run.status === "completed" && state === "running"))
  );
};
